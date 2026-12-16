// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { jest } from "@jest/globals";
import { createScriptExecutor } from "../src/execution/scriptExecutor.js";

describe("script execution timers", () => {
    const executor = createScriptExecutor({
        apiParamName: "api",
        defaultTimeout: 100,
    });

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test.each([
        ["async () => 42", true],
        ['async () => { throw new Error("failed"); }', false],
        ['() => { throw new Error("failed"); }', false],
        ["not valid script", false],
    ])("clears timers after %s", async (source, success) => {
        const result = await executor.execute(source, {}, {});
        expect(result.success).toBe(success);
        expect(jest.getTimerCount()).toBe(0);
    });

    test("still times out a pending script and clears the timer", async () => {
        const result = executor.execute(
            "async (api) => api.pending()",
            { pending: () => new Promise<never>(() => {}) },
            {},
            { timeout: 20 },
        );
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(20);
        expect(await result).toMatchObject({
            success: false,
            error: "Script execution timeout",
        });
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe("script realm isolation", () => {
    const executor = createScriptExecutor({
        apiParamName: "api",
        defaultTimeout: 2_000,
    });
    const api = {
        echo: async (value: unknown, optional?: unknown) => ({
            value,
            optionalMissing: optional === undefined,
        }),
        fail: async () => {
            throw new Error("host failure");
        },
    };

    test.each([
        ["an API function", "api.echo.constructor.constructor"],
        ["an API promise", "api.echo(1).constructor.constructor"],
        ["the parameters", "params.constructor.constructor"],
        ["a computed property", 'api.echo["const" + "ructor"]["constructor"]'],
        [
            "destructuring",
            "(({ constructor }) => constructor.constructor)(api.echo)",
        ],
        ["the global object", "this.constructor.constructor"],
    ])("cannot reach host code through %s", async (_label, expression) => {
        const result = await executor.execute(
            `async (api, params) => {
                const F = ${expression};
                return typeof F("return process")();
            }`,
            api,
            { x: 1 },
        );
        expect(result.success).toBe(false);
        expect(result.data).toBeUndefined();
    });

    test("has no Node globals", async () => {
        const result = await executor.execute(
            "async () => [typeof process, typeof require, typeof setTimeout].join()",
            api,
            {},
        );
        expect(result).toMatchObject({
            success: true,
            data: "undefined,undefined,undefined",
        });
    });

    test("exposes prototype methods of a frozen API instance", async () => {
        class Api {
            #calls = { count: 0 };
            async next(): Promise<number> {
                return ++this.#calls.count;
            }
        }
        const result = await executor.execute(
            "async (api) => (await api.next()) + (await api.next())",
            Object.freeze(new Api()),
            {},
        );
        expect(result).toMatchObject({ success: true, data: 3 });
    });

    test("copies arguments, results and errors across the boundary", async () => {
        const result = await executor.execute(
            `async (api, params) => {
                const echoed = await api.echo({ n: params.n });
                let message;
                try {
                    await api.fail();
                } catch (e) {
                    message = e instanceof Error && e.message;
                }
                return { success: true, message, data: echoed };
            }`,
            api,
            { n: 7 },
        );
        expect(result).toEqual({
            success: true,
            message: "host failure",
            data: { value: { n: 7 }, optionalMissing: true },
        });
    });
});
