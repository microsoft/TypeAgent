// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as sc from "../src/creator.js";
import { SchemaType } from "../src/type.js";
import { validateSchema, validateType } from "../src/validate.js";

const fields: sc.FieldSpec = { a: sc.string(), b: sc.optional(sc.number()) };
const obj = sc.obj(fields);

const invalidStrings = [1, true, undefined, null, {}, []];
const validObjects = [{ a: "a" }, { a: "a2", b: 1 }, { a: "a3", b: undefined }];
const invalidObjects = [
    1,
    true,
    undefined,
    null,
    {},
    [],
    { b: "b" }, // wrong type
    { c: "c" }, // extra field
    ...invalidStrings.map((a) => ({ a })),
];

const invalidArrayOfObjects = invalidObjects.map((a) => [...validObjects, a]);
const tests: {
    name: string;
    schema: SchemaType;
    valid: any[];
    invalid: any[];
}[] = [
    {
        name: "string",
        schema: sc.string(),
        valid: ["a", ""],
        invalid: invalidStrings,
    },
    {
        name: "number",
        schema: sc.number(),
        valid: [1, 0, 2.3, -0, -1, -2.3, Infinity, -Infinity, NaN],
        invalid: ["a", true, undefined, null, {}, []],
    },
    {
        name: "boolean",
        schema: sc.boolean(),
        valid: [true, false],
        invalid: [1, "a", undefined, null, {}, []],
    },
    {
        name: "object",
        schema: sc.obj(fields),
        valid: validObjects,
        invalid: invalidObjects,
    },
    {
        name: "string union",
        schema: sc.string("a", "b"),
        valid: ["a", "b"],
        invalid: [...invalidStrings, "c"],
    },
    {
        name: "object with type ref",
        schema: sc.obj({
            ...fields,
            ref: sc.ref(sc.intf("ref", obj)),
        }),
        valid: validObjects.map((a) => ({ ...a, ref: a })),
        invalid: validObjects.flatMap((a) =>
            invalidObjects.map((b) => ({ ...a, ref: b })),
        ),
    },
    {
        name: "array of strings",
        schema: sc.array(sc.string()),
        valid: [[], ["a"], ["a", "b"]],
        invalid: invalidStrings.map((a) => [a, a]),
    },
    {
        name: "array of objects",
        schema: sc.array(obj),
        valid: [[], validObjects],
        invalid: invalidArrayOfObjects,
    },
    {
        name: "primitive union type",
        schema: sc.union(sc.string(), sc.number()),
        valid: ["a", 1],
        invalid: [true, undefined, null, {}, []],
    },
    {
        name: "complex union type",
        schema: sc.union(obj, sc.array(obj)),
        valid: [[], validObjects, ...validObjects],
        invalid: [
            ...invalidObjects.filter((a) => !Array.isArray(a)),
            ...invalidArrayOfObjects,
        ],
    },
];

describe("Action Schema Creator", () => {
    describe.each(tests)("$name", ({ name, schema, valid, invalid }) => {
        it.each(valid.map((a) => [a]))("valid: %p", (value) => {
            validateSchema(name, schema, value);
        });
        it.each(invalid.map((a) => [a]))("invalid: %p", (value) => {
            expect(() => validateSchema(name, schema, value)).toThrow();
        });
    });
});

describe("primitive coercion", () => {
    const numberAlias = sc.type("NumberAlias", sc.number());

    it("returns a coerced value through a type union", () => {
        expect(
            validateSchema(
                "value",
                sc.union(sc.number(), sc.boolean()),
                "42",
                true,
            ),
        ).toBe(42);
    });

    it("returns a coerced value through a type reference", () => {
        expect(validateSchema("value", sc.ref(numberAlias), "42", true)).toBe(
            42,
        );
    });

    it.each([
        ["0.5", 0.5],
        ["-2.25", -2.25],
        ["42", 42],
        ["-7", -7],
        ["0", 0],
        ["0.000001", 0.000001],
        ["0.0000001", 0.0000001],
        ["1000000000000000000000", 1e21],
    ])("coerces the number string %p", (input, expected) => {
        expect(validateSchema("value", sc.number(), input, true)).toBe(
            expected,
        );
    });

    it.each([
        "",
        " 1",
        "1e3",
        "1e-6",
        "1e-7",
        "1e+21",
        "0x10",
        "1.50",
        "01",
        "-0",
        ".5",
        "5.",
        "NaN",
        "Infinity",
        "1" + "0".repeat(400),
        "abc",
    ])("does not coerce %p to a number", (input) => {
        expect(() => validateSchema("value", sc.number(), input, true)).toThrow(
            "is not a number",
        );
    });

    it("coerces object fields and array elements through type unions", () => {
        const value = {
            field: "42",
            array: ["1", "false"],
        };

        validateSchema(
            "value",
            sc.obj({
                field: sc.union(sc.number(), sc.boolean()),
                array: sc.array(sc.union(sc.number(), sc.boolean())),
            }),
            value,
            true,
        );

        expect(value).toEqual({
            field: 42,
            array: [1, false],
        });
    });

    it("coerces object fields and array elements through type references", () => {
        const value = {
            field: "42",
            array: ["1", "2"],
        };

        validateSchema(
            "value",
            sc.obj({
                field: sc.ref(numberAlias),
                array: sc.array(sc.ref(numberAlias)),
            }),
            value,
            true,
        );

        expect(value).toEqual({
            field: 42,
            array: [1, 2],
        });
    });
});

describe("result reference placeholder", () => {
    // A { "$result": "<id>" } reference stands in for a value produced by an
    // earlier action and is resolved at execution time, so it validates against
    // any expected type.
    const ref = { $result: "favoritesList" };
    const schemas: [string, SchemaType][] = [
        ["string", sc.string()],
        ["number", sc.number()],
        ["boolean", sc.boolean()],
        ["object", obj],
        ["array of objects", sc.array(obj)],
        ["string union", sc.string("a", "b")],
    ];
    it.each(schemas)("accepted against %s", (_name, schema) => {
        validateSchema("param", schema, ref);
    });

    it.each(schemas)(
        "rejected as a concrete result against %s",
        (_name, schema) => {
            expect(() => validateType(schema, ref, false)).toThrow();
        },
    );

    it.each([
        [sc.array(sc.string()), [ref]],
        [sc.obj({ value: sc.string() }), { value: ref }],
        [sc.union(sc.string(), sc.number()), ref],
        [sc.ref(sc.type("StringValue", sc.string())), ref],
    ] as [SchemaType, unknown][])(
        "validates nested concrete results without the translation placeholder exemption",
        (schema, value) => {
            expect(() => validateType(schema, value)).not.toThrow();
            expect(() => validateType(schema, value, false)).toThrow();
        },
    );

    it("preserves empty and false concrete values without coercion", () => {
        for (const [schema, value] of [
            [sc.string(), ""],
            [sc.number(), 0],
            [sc.boolean(), false],
            [sc.array(sc.string()), []],
        ] as [SchemaType, unknown][]) {
            expect(() => validateType(schema, value, false)).not.toThrow();
        }
        expect(() => validateType(sc.number(), "0", false)).toThrow();
    });

    it("only the exact { $result: string } shape bypasses validation", () => {
        // A non-string id, an extra key, or an array are NOT references and must
        // validate normally (and thus throw against a string schema).
        expect(() =>
            validateSchema("param", sc.string(), { $result: 1 }),
        ).toThrow();
        expect(() =>
            validateSchema("param", sc.string(), { $result: "x", extra: 1 }),
        ).toThrow();
        expect(() =>
            validateSchema("param", sc.string(), ["$result"]),
        ).toThrow();
    });
});
