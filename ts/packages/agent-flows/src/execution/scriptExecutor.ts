// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import vm from "node:vm";
import { ScriptResult } from "../types.js";
import { BLOCKED_IDENTIFIERS } from "../validation/scriptValidator.js";

export interface ScriptExecutorConfig {
    apiParamName: string;
    defaultTimeout?: number;
    blockedIdentifiers?: Set<string>;
}

export interface ScriptExecutionOptions {
    timeout?: number;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// Upper bound for the synchronous part of a script (up to its first await).
const MAX_SYNC_MS = 5_000;

type HostCall = (
    method: string,
    argsJson: string,
    settle: (error: string | null, resultJson: string | undefined) => void,
) => void;
type HostSettle = (
    error: string | null,
    resultJson: string | undefined,
) => void;
type Bootstrap = (
    hostCall: HostCall,
    methods: string[],
    paramsJson: string,
    blocked: string[],
) => (value: unknown, done: HostSettle, threw: boolean) => void;

/**
 * Runs inside the script's realm. Scripts only ever see objects created here:
 * the API wrappers copy arguments out as JSON text and results back in with
 * this realm's JSON.parse, and host failures come back as messages that are
 * rethrown as this realm's Error. Only strings cross the boundary so that no
 * host object, including a host promise or function, enters the realm.
 */
const BOOTSTRAP_SOURCE = `"use strict";
(function (apiName) {
    return function (hostCall, methods, paramsJson, blocked) {
        const g = globalThis;
        const { stringify, parse } = JSON;
        const { create, defineProperty, freeze, getOwnPropertyDescriptor } = Object;
        const RealmPromise = Promise;
        const RealmError = Error;
        const RealmString = String;
        const map = Array.prototype.map;
        const call = Function.prototype.call.bind(map);
        const encodeArgs = (args) =>
            stringify(
                call(args, (value) => {
                    const text = stringify(value);
                    return text === undefined ? null : text;
                }),
            );
        const api = create(null);
        for (const name of methods) {
            api[name] = function () {
                const argsJson = encodeArgs(arguments);
                return new RealmPromise((resolve, reject) => {
                    hostCall(name, argsJson, (error, resultJson) => {
                        if (error !== null) {
                            reject(new RealmError(error));
                        } else {
                            resolve(
                                resultJson === undefined
                                    ? undefined
                                    : parse(resultJson),
                            );
                        }
                    });
                });
            };
        }
        const log = [];
        const console = freeze({
            log: (...args) => void log.push(args),
            warn: (...args) => void log.push(["WARN", ...args]),
            error: (...args) => void log.push(["ERROR", ...args]),
        });
        const describe = (error) => {
            try {
                if (error !== null && typeof error === "object" && "message" in error) {
                    return RealmString(error.message);
                }
                return RealmString(error);
            } catch {
                return "Script threw an unprintable value";
            }
        };
        defineProperty(RealmError, "prepareStackTrace", {
            value: undefined,
            writable: false,
            configurable: false,
        });
        const define = (name, value) =>
            defineProperty(g, name, {
                value,
                writable: false,
                configurable: false,
            });
        for (const name of blocked) {
            const existing = getOwnPropertyDescriptor(g, name);
            if (existing === undefined || existing.configurable) {
                define(name, undefined);
            }
        }
        define(apiName, freeze(api));
        define("params", freeze(parse(paramsJson)));
        define("console", console);
        const report = (done, result) => {
            let text;
            try {
                text = stringify(result);
            } catch (error) {
                done("Script result is not serializable: " + describe(error), undefined);
                return;
            }
            done(null, text === undefined ? undefined : RealmString(text));
        };
        return function (value, done, threw) {
            if (threw) {
                done(describe(value), undefined);
                return;
            }
            RealmPromise.resolve(value).then(
                (result) => report(done, result),
                (error) => done(describe(error), undefined),
            );
        };
    };
})`;

function createRealm(): vm.Context {
    // DONT_CONTEXTIFY gives the realm an ordinary global object. A
    // contextified sandbox object would itself be a host object.
    return vm.createContext(vm.constants.DONT_CONTEXTIFY, {
        codeGeneration: { strings: false, wasm: false },
    });
}

function listApiMethods(api: unknown): string[] {
    const names = new Set<string>();
    for (
        let target = api;
        target !== null && target !== undefined && target !== Object.prototype;
        target = Object.getPrototypeOf(target)
    ) {
        for (const name of Object.getOwnPropertyNames(target)) {
            if (
                name !== "constructor" &&
                IDENTIFIER.test(name) &&
                typeof (api as Record<string, unknown>)[name] === "function"
            ) {
                names.add(name);
            }
        }
    }
    return [...names];
}

function decodeArgs(argsJson: string): unknown[] {
    return (JSON.parse(argsJson) as (string | null)[]).map((text) =>
        text === null ? undefined : JSON.parse(text),
    );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Runs flow scripts in a separate V8 realm (`node:vm`) that holds no host
 * objects. The realm has no Node globals, string code generation is off, and
 * the caller's API and parameters reach it only as JSON copies.
 *
 * A script that blocks synchronously is stopped after a short limit; once it
 * has awaited, a busy loop still occupies the host thread, so the timeout
 * only bounds scripts that keep yielding.
 */
export function createScriptExecutor(config: ScriptExecutorConfig): {
    execute(
        scriptSource: string,
        api: unknown,
        params: Record<string, unknown>,
        options?: ScriptExecutionOptions,
    ): Promise<ScriptResult>;
} {
    const apiName = config.apiParamName;
    if (!IDENTIFIER.test(apiName) || apiName === "params") {
        throw new Error(`Invalid script API name '${apiName}'`);
    }
    const blocked = [
        ...(config.blockedIdentifiers ?? BLOCKED_IDENTIFIERS),
    ].filter(
        (name) =>
            IDENTIFIER.test(name) &&
            name !== apiName &&
            name !== "params" &&
            name !== "console",
    );
    const defaultTimeout = config.defaultTimeout ?? 180_000;

    return {
        async execute(
            scriptSource: string,
            api: unknown,
            params: Record<string, unknown>,
            options?: ScriptExecutionOptions,
        ): Promise<ScriptResult> {
            const timeout = options?.timeout ?? defaultTimeout;
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            try {
                const context = createRealm();
                const bootstrap = (
                    vm.runInContext(BOOTSTRAP_SOURCE, context) as (
                        name: string,
                    ) => Bootstrap
                )(apiName);

                const target = api as Record<
                    string,
                    (...a: unknown[]) => unknown
                >;
                const hostCall: HostCall = (method, argsJson, settle) => {
                    Promise.resolve()
                        .then(() => target[method](...decodeArgs(argsJson)))
                        .then(
                            (value) => settle(null, JSON.stringify(value)),
                            (error) => settle(errorMessage(error), undefined),
                        );
                };
                const finish = bootstrap(
                    hostCall,
                    listApiMethods(api),
                    JSON.stringify(params ?? {}),
                    blocked,
                );

                const outcome = new Promise<unknown>((resolve, reject) => {
                    const done: HostSettle = (error, resultJson) => {
                        if (error !== null) {
                            reject(new Error(error));
                        } else {
                            resolve(
                                resultJson === undefined
                                    ? undefined
                                    : JSON.parse(resultJson),
                            );
                        }
                    };
                    let started: unknown;
                    try {
                        started = new vm.Script(
                            `"use strict"; (${scriptSource})(${apiName}, params);`,
                            { filename: "flow-script.js" },
                        ).runInContext(context, {
                            timeout: Math.min(timeout, MAX_SYNC_MS),
                        });
                    } catch (error) {
                        finish(error, done, true);
                        return;
                    }
                    finish(started, done, false);
                });

                const timeoutPromise = new Promise<never>((_, reject) => {
                    timeoutId = setTimeout(
                        () => reject(new Error("Script execution timeout")),
                        timeout,
                    );
                });

                const result = await Promise.race([outcome, timeoutPromise]);

                if (
                    result &&
                    typeof result === "object" &&
                    "success" in result
                ) {
                    return result as ScriptResult;
                }

                return {
                    success: true,
                    message:
                        result !== undefined
                            ? String(result)
                            : "Script completed",
                    data: result,
                };
            } catch (error: unknown) {
                const message = errorMessage(error);
                return {
                    success: false,
                    error: message,
                    message: `Script execution failed: ${message}`,
                };
            } finally {
                if (timeoutId !== undefined) clearTimeout(timeoutId);
            }
        },
    };
}
