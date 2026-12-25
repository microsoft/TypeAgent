// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { toStringSchemaType } from "./toString.js";
import {
    SchemaTypeArray,
    SchemaTypeObject,
    SchemaType,
    ActionSchemaTypeDefinition,
} from "./type.js";

const plainDecimal = /^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/;

function errorName(name: string) {
    return name === "" ? "Input" : `Field '${name}'`;
}

function indentMessage(message: string) {
    return `${message.replace(/\n/g, "\n    ")}`;
}

// A result-reference placeholder: { "$result": "<id>" }. It stands in for a
// value produced by an earlier action in a MultipleAction and is replaced with
// that value (of any type) at execution time, so it satisfies any expected type.
export function isResultReference(
    actual: unknown,
): actual is { $result: string } {
    if (
        typeof actual !== "object" ||
        actual === null ||
        Array.isArray(actual)
    ) {
        return false;
    }
    const keys = Object.keys(actual);
    return (
        keys.length === 1 &&
        keys[0] === "$result" &&
        typeof (actual as Record<string, unknown>).$result === "string"
    );
}

export function validateSchema(
    name: string,
    expected: SchemaType,
    actual: unknown,
    coerce: boolean = false, // coerce string to the right primitive type
    allowResultReferences: boolean = true,
) {
    if (actual === null) {
        throw new Error(`${errorName(name)} should not be null`);
    }
    // A result-reference placeholder ({ "$result": "<id>" }) is resolved to its
    // real value at execution time, so accept it against any expected type.
    if (allowResultReferences && isResultReference(actual)) {
        return;
    }
    switch (expected.type) {
        case "any":
            break; // any type, no validation needed
        case "type-union": {
            const errors: [SchemaType, Error][] = [];
            for (const type of expected.types) {
                try {
                    return validateSchema(
                        name,
                        type,
                        actual,
                        coerce,
                        allowResultReferences,
                    );
                } catch (e: any) {
                    errors.push([type, e]);
                }
            }
            const messages = errors
                .map(
                    ([type, e], i) =>
                        `\n-- Type: ${toStringSchemaType(type)}\n-- Error: ${indentMessage(e.message)}`,
                )
                .join("\n");

            throw new Error(
                `${errorName(name)} does not match any union type\n${messages}`,
            );
        }
        case "type-reference":
            if (expected.definition !== undefined) {
                return validateSchema(
                    name,
                    expected.definition.type,
                    actual,
                    coerce,
                    allowResultReferences,
                );
            }
            break;
        case "object":
            if (typeof actual !== "object" || Array.isArray(actual)) {
                throw new Error(
                    `${errorName(name)} is not an object, got ${Array.isArray(actual) ? "array" : typeof actual} instead`,
                );
            }
            validateObject(
                name,
                expected,
                actual as Record<string, unknown>,
                coerce,
                undefined,
                allowResultReferences,
            );
            break;
        case "array":
            if (!Array.isArray(actual)) {
                throw new Error(
                    `${errorName(name)} is not an array, got ${typeof actual} instead`,
                );
            }
            validateArray(
                name,
                expected,
                actual,
                coerce,
                allowResultReferences,
            );
            break;
        case "string-union":
            if (typeof actual !== "string") {
                throw new Error(
                    `${errorName(name)} is not a string, got ${typeof actual} instead`,
                );
            }
            if (!expected.typeEnum.includes(actual)) {
                const expectedValues =
                    expected.typeEnum.length === 1
                        ? `${expected.typeEnum[0]}`
                        : `one of ${expected.typeEnum.map((s) => `'${s}'`).join(",")}`;
                throw new Error(
                    `${errorName(name)} is not ${expectedValues}, got ${actual} instead`,
                );
            }
            break;
        case "true":
        case "false":
            if (actual !== (expected.type === "true")) {
                if (coerce && actual === expected.type) {
                    return expected.type === "true";
                }
                throw new Error(
                    `${errorName(name)} is not ${expected.type}, got ${typeof actual} instead`,
                );
            }
            break;
        default:
            if (typeof actual !== expected.type) {
                if (coerce && typeof actual === "string") {
                    switch (expected.type) {
                        case "number": {
                            // Accept only plain decimals without leading or
                            // trailing zeros, so "0.5", "-3" and "0.0000001"
                            // coerce but "1e3", "1e-7", " 1", "1.50", "-0"
                            // and "NaN" do not, nor a number too large to be finite.
                            const num = Number(actual);
                            if (
                                plainDecimal.test(actual) &&
                                actual !== "-0" &&
                                Number.isFinite(num)
                            ) {
                                return num;
                            }
                            break;
                        }
                        case "boolean":
                            if (actual === "true") {
                                return true;
                            }
                            if (actual === "false") {
                                return false;
                            }
                            break;
                    }
                }
                throw new Error(
                    `${errorName(name)} is not a ${expected.type}, got ${typeof actual} instead`,
                );
            }
    }
}

function validateArray(
    name: string,
    expected: SchemaTypeArray,
    actual: unknown[],
    coerce: boolean = false,
    allowResultReferences: boolean = true,
) {
    for (let i = 0; i < actual.length; i++) {
        const element = actual[i];
        const v = validateSchema(
            `${name}.${i}`,
            expected.elementType,
            element,
            coerce,
            allowResultReferences,
        );
        if (coerce && v !== undefined) {
            actual[i] = v;
        }
    }
}

function validateObject(
    name: string,
    expected: SchemaTypeObject,
    actual: Record<string, unknown>,
    coerce: boolean,
    ignoreExtraneous?: string[],
    allowResultReferences: boolean = true,
) {
    for (const field of Object.entries(expected.fields)) {
        const [fieldName, fieldInfo] = field;
        const actualValue = actual[fieldName];
        const fullName = name ? `${name}.${fieldName}` : fieldName;
        if (actualValue === undefined) {
            if (!fieldInfo.optional) {
                throw new Error(`Missing required property '${fullName}'`);
            }
            continue;
        }
        const v = validateSchema(
            fullName,
            fieldInfo.type,
            actualValue,
            coerce,
            allowResultReferences,
        );
        if (coerce && v !== undefined) {
            actual[fieldName] = v;
        }
    }

    for (const actualField of Object.keys(actual)) {
        if (
            !expected.fields[actualField] &&
            ignoreExtraneous?.includes(actualField) !== true
        ) {
            const fullName = name ? `${name}.${actualField}` : actualField;
            throw new Error(`Extraneous property '${fullName}'`);
        }
    }
}

export function validateAction(
    actionSchema: ActionSchemaTypeDefinition,
    action: any,
    coerce: boolean = false,
) {
    validateObject("", actionSchema.type, action, coerce, ["schemaName"]);
}

export function validateType(
    type: SchemaType,
    value: unknown,
    allowResultReferences: boolean = true,
) {
    validateSchema("", type, value, false, allowResultReferences);
}
