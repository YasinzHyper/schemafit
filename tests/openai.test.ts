import { describe, expect, it } from "vitest";
import type { JsonSchema } from "../src/index.js";
import { findingsFor, ruleIds, strictObject } from "./helpers.js";

const ids = (schema: JsonSchema): string[] => ruleIds("openai", schema);

describe("openai", () => {
  it("accepts a schema that follows every rule", () => {
    const schema = strictObject({
      name: { type: "string", pattern: "^@[a-z]+$" },
      email: { type: "string", format: "email" },
      name_length: { type: "string", minLength: 1, maxLength: 80 },
      unit: { type: ["string", "null"], enum: ["F", "C", null] },
      temperature: { type: "number", minimum: -130, maximum: 130 },
      steps: { type: "array", items: { $ref: "#/$defs/step" }, minItems: 1, maxItems: 10 },
    });
    schema.$defs = { step: strictObject({ output: { type: "string" }, next: { anyOf: [{ $ref: "#/$defs/step" }, { type: "null" }] } }) };
    expect(findingsFor("openai", schema)).toEqual([]);
  });

  describe("root-object", () => {
    it("rejects a root anyOf", () => {
      expect(ids({ anyOf: [strictObject({}), strictObject({})] })).toEqual(["openai/root-object"]);
    });

    it("rejects a non-object root", () => {
      expect(ids({ type: "array", items: { type: "string" } })).toEqual(["openai/root-object"]);
    });
  });

  describe("all-required", () => {
    it("lists the properties missing from required", () => {
      const schema = strictObject({ a: { type: "string" }, b: { type: "string" }, c: { type: "string" } }, { required: ["a"] });
      const [finding] = findingsFor("openai", schema);
      expect(finding?.ruleId).toBe("openai/all-required");
      expect(finding?.message).toContain("b, c");
    });

    it("checks nested objects and definitions", () => {
      const inner = { type: "object", properties: { x: { type: "string" } }, additionalProperties: false };
      const schema = strictObject({ inner }, { $defs: { other: inner } });
      expect(findingsFor("openai", schema).map((finding) => finding.path)).toEqual(["/properties/inner", "/$defs/other"]);
    });
  });

  describe("additional-properties-false", () => {
    it("flags objects without it, and objects that set it to anything else", () => {
      const schema = strictObject({
        missing: { type: "object", properties: {}, required: [] },
        open: { type: "object", properties: {}, required: [], additionalProperties: { type: "string" } },
      });
      const found = findingsFor("openai", schema);
      expect(found.map((finding) => finding.ruleId)).toEqual([
        "openai/additional-properties-false",
        "openai/additional-properties-false",
      ]);
      expect(found.map((finding) => finding.path)).toEqual(["/properties/missing", "/properties/open"]);
    });

    it("applies to nullable objects", () => {
      const schema = strictObject({ maybe: { type: ["object", "null"], properties: {}, required: [] } });
      expect(ids(schema)).toEqual(["openai/additional-properties-false"]);
    });
  });

  it("unsupported-composition flags allOf, not, and if/then/else", () => {
    const schema = strictObject({
      merged: { allOf: [{ type: "string" }] },
      negated: { not: { type: "null" } },
      conditional: { if: { type: "string" }, then: { type: "string" }, else: { type: "number" } },
    });
    const found = findingsFor("openai", schema);
    expect(new Set(found.map((finding) => finding.ruleId))).toEqual(new Set(["openai/unsupported-composition"]));
    expect(found).toHaveLength(5);
  });

  it("unsupported-composition offers to merge an allOf of plain objects", () => {
    const schema = strictObject({
      ticket: {
        allOf: [
          { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          { type: "object", properties: { opened_at: { type: "string" } }, required: ["opened_at"] },
        ],
      },
    });
    const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
    expect(merge?.path).toBe("/properties/ticket");
    expect(merge?.fix?.title).toBe('Merge the 2 "allOf" branches into the object.');
  });

  it("unsupported-composition inlines an allOf branch that is only a $ref", () => {
    // The shape Pydantic emits for a field that has both a model type and a description.
    const schema = strictObject(
      { reporter: { allOf: [{ $ref: "#/$defs/user" }], description: "Who filed it." } },
      { $defs: { user: strictObject({ name: { type: "string" } }) } },
    );
    const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
    expect(merge?.fix?.title).toBe('Merge the "allOf" branch into the object, inlining #/$defs/user.');
    const reporter = (schema.properties as Record<string, JsonSchema>).reporter as JsonSchema;
    expect(merge?.fix?.rewrite(reporter)).toEqual({
      description: "Who filed it.",
      ...strictObject({ name: { type: "string" } }),
    });
  });

  it("unsupported-composition copies a $ref branch whose definition is used elsewhere", () => {
    const schema = strictObject(
      { reporter: { allOf: [{ $ref: "#/$defs/user" }] }, assignee: { $ref: "#/$defs/user" } },
      { $defs: { user: strictObject({ name: { type: "string" } }) } },
    );
    const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
    expect(merge?.fix?.title).toBe(
      'Merge the "allOf" branch into the object, copying #/$defs/user, because the schema references it elsewhere too.',
    );
    const reporter = (schema.properties as Record<string, JsonSchema>).reporter as JsonSchema;
    expect(merge?.fix?.rewrite(reporter)).toEqual(strictObject({ name: { type: "string" } }));
  });

  it("unsupported-composition offers no merge for a $ref branch that refers back to itself", () => {
    const direct = strictObject(
      { tree: { allOf: [{ $ref: "#/$defs/node" }] } },
      { $defs: { node: strictObject({ child: { anyOf: [{ $ref: "#/$defs/node" }, { type: "null" }] } }) } },
    );
    const mutual = strictObject(
      { start: { allOf: [{ $ref: "#/$defs/a" }] } },
      {
        $defs: {
          a: strictObject({ b: { $ref: "#/$defs/b" } }),
          b: strictObject({ a: { anyOf: [{ $ref: "#/$defs/a" }, { type: "null" }] } }),
        },
      },
    );
    for (const schema of [direct, mutual]) {
      const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
      expect(merge?.fix).toBeUndefined();
    }
  });

  it("unsupported-composition offers no merge for a $ref that is external or carries siblings", () => {
    const external = strictObject({ user: { allOf: [{ $ref: "https://example.com/user.json" }] } });
    const siblings = strictObject(
      { reporter: { allOf: [{ $ref: "#/$defs/user", description: "Who filed it." }] } },
      { $defs: { user: strictObject({ name: { type: "string" } }) } },
    );
    for (const schema of [external, siblings]) {
      const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
      expect(merge?.fix).toBeUndefined();
    }
  });

  it("unsupported-composition merges a branch that describes a string rather than an object", () => {
    // The shape a generator emits for an annotated enum field: a $ref to the enum definition,
    // with the description that could not sit beside the reference on the branch's parent.
    const schema = strictObject(
      { priority: { allOf: [{ $ref: "#/$defs/Priority" }], description: "How urgent it is." } },
      { $defs: { Priority: { type: "string", enum: ["low", "high"] } } },
    );
    const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
    expect(merge?.fix?.title).toBe('Merge the "allOf" branch into the schema, inlining #/$defs/Priority.');
    const priority = (schema.properties as Record<string, JsonSchema>).priority as JsonSchema;
    expect(merge?.fix?.rewrite(priority)).toEqual({
      description: "How urgent it is.",
      type: "string",
      enum: ["low", "high"],
    });
  });

  it("unsupported-composition narrows the bounds and enum values the branches agree on", () => {
    const schema = strictObject({
      score: { type: "integer", allOf: [{ minimum: 1, maximum: 100 }, { minimum: 10, maximum: 50 }] },
      unit: { allOf: [{ type: "string", enum: ["C", "F", "K"] }, { enum: ["C", "K"] }] },
    });
    const properties = schema.properties as Record<string, JsonSchema>;
    const merges = findingsFor("openai", schema).filter((f) => f.ruleId === "openai/unsupported-composition");
    expect(merges.find((f) => f.path === "/properties/score")?.fix?.rewrite(properties.score as JsonSchema)).toEqual({
      type: "integer",
      minimum: 10,
      maximum: 50,
    });
    expect(merges.find((f) => f.path === "/properties/unit")?.fix?.rewrite(properties.unit as JsonSchema)).toEqual({
      type: "string",
      enum: ["C", "K"],
    });
  });

  it("unsupported-composition offers no merge when the branches accept nothing in common", () => {
    const types = strictObject({ value: { allOf: [{ type: "string" }, { type: "number" }] } });
    const values = strictObject({ unit: { allOf: [{ enum: ["C"] }, { enum: ["F"] }] } });
    const patterns = strictObject({ id: { allOf: [{ pattern: "^a" }, { pattern: "^b" }] } });
    for (const schema of [types, values, patterns]) {
      const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
      expect(merge?.fix).toBeUndefined();
      expect(merge?.hint).toContain("by hand");
    }
  });

  it("unsupported-composition offers no merge when two branches disagree about a property", () => {
    const schema = strictObject({
      ticket: {
        allOf: [
          { type: "object", properties: { id: { type: "string" } } },
          { type: "object", properties: { id: { type: "integer" } } },
        ],
      },
    });
    const merge = findingsFor("openai", schema).find((f) => f.ruleId === "openai/unsupported-composition");
    expect(merge?.fix).toBeUndefined();
    expect(merge?.hint).toContain("by hand");
  });

  it("no-one-of asks for anyOf instead", () => {
    const schema = strictObject({ value: { oneOf: [{ type: "string" }, { type: "number" }] } });
    const [finding] = findingsFor("openai", schema);
    expect(finding?.ruleId).toBe("openai/no-one-of");
    expect(finding?.hint).toContain("anyOf");
    expect(finding?.fix?.title).toBe('Rename "oneOf" to "anyOf".');
  });

  it("no-one-of offers no fix when the schema already has an anyOf", () => {
    const schema = strictObject({
      value: { anyOf: [{ type: "string" }], oneOf: [{ type: "number" }] },
    });
    const [finding] = findingsFor("openai", schema);
    expect(finding?.ruleId).toBe("openai/no-one-of");
    expect(finding?.fix).toBeUndefined();
  });

  it("unsupported-format rejects formats outside the documented list", () => {
    expect(ids(strictObject({ url: { type: "string", format: "uri" } }))).toEqual(["openai/unsupported-format"]);
    expect(ids(strictObject({ id: { type: "string", format: "uuid" } }))).toEqual([]);
  });

  it("unsupported-format offers to move the format into the description", () => {
    const [finding] = findingsFor("openai", strictObject({ url: { type: "string", format: "uri" } }));
    expect(finding?.fix?.title).toBe('Remove "format": "uri" and state it in "description".');
    expect(finding?.fix?.rewrite({ type: "string", format: "uri" })).toEqual({
      type: "string",
      description: "Must be an absolute URI, such as https://example.com/a.",
    });
  });

  it("undocumented-keyword warns instead of failing", () => {
    const [finding] = findingsFor("openai", strictObject({ tags: { type: "array", items: { type: "string" }, uniqueItems: true } }));
    expect(finding?.ruleId).toBe("openai/undocumented-keyword");
    expect(finding?.severity).toBe("warn");
  });

  it("undocumented-keyword leaves minLength and maxLength alone, which the docs list for strings", () => {
    expect(ids(strictObject({ name: { type: "string", minLength: 1, maxLength: 80 } }))).toEqual([]);
  });

  describe("nesting-depth", () => {
    const nest = (levels: number): JsonSchema => {
      let schema: JsonSchema = strictObject({ leaf: { type: "string" } });
      for (let i = 0; i < levels; i++) schema = strictObject({ child: schema });
      return schema;
    };

    it("allows 10 levels below the root and rejects 11", () => {
      expect(ids(nest(10))).toEqual([]);
      expect(ids(nest(11))).toEqual(["openai/nesting-depth"]);
    });

    it("measures depth through $ref and survives recursion", () => {
      const schema = strictObject({ tree: { $ref: "#/$defs/node" } });
      schema.$defs = { node: strictObject({ deep: nest(10), children: { type: "array", items: { $ref: "#/$defs/node" } } }) };
      expect(ids(schema)).toEqual(["openai/nesting-depth"]);
    });
  });

  describe("max-properties", () => {
    const strings = (count: number, prefix = "p"): Record<string, JsonSchema> =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, { type: "string" }]));

    it("caps the properties of the root schema, inline objects included", () => {
      expect(ids(strictObject(strings(5000)))).toEqual([]);
      const [finding] = findingsFor("openai", strictObject({ ...strings(2500), inner: strictObject(strings(2500, "q")) }));
      expect(finding?.ruleId).toBe("openai/max-properties");
      expect(finding?.path).toBe("");
      expect(finding?.message).toBe("The root schema declares 5001 object properties; the limit is 5000.");
    });

    it("gives the root and each definition a limit of their own", () => {
      const schema = strictObject({ ...strings(4000), a: { $ref: "#/$defs/a" }, b: { $ref: "#/$defs/b" } });
      schema.$defs = { a: strictObject(strings(4000)), b: strictObject(strings(4000)) };
      expect(ids(schema)).toEqual([]);
    });

    it("reports the definition over the limit, which counts once however often it is referenced", () => {
      const schema = strictObject({ first: { $ref: "#/$defs/big" }, second: { $ref: "#/$defs/big" } });
      schema.$defs = { big: strictObject(strings(5001)) };
      const [finding] = findingsFor("openai", schema);
      expect(finding?.ruleId).toBe("openai/max-properties");
      expect(finding?.path).toBe("/$defs/big");
      expect(finding?.message).toBe("The definition declares 5001 object properties; the limit is 5000.");
    });

    it("counts a definition nested in another apart from it", () => {
      const outer = strictObject({ ...strings(3000), inner: { $ref: "#/$defs/outer/$defs/inner" } });
      outer.$defs = { inner: strictObject(strings(3000)) };
      const schema = strictObject({ outer: { $ref: "#/$defs/outer" } });
      schema.$defs = { outer };
      expect(ids(schema)).toEqual([]);
    });
  });

  describe("enum-limits", () => {
    it("caps the total number of enum values", () => {
      const values = Array.from({ length: 501 }, (_, i) => `v${i}`);
      const schema = strictObject({ a: { type: "string", enum: values }, b: { type: "string", enum: values } });
      expect(ids(schema)).toEqual(["openai/enum-limits"]);
    });

    it("caps the characters of one large enum", () => {
      const values = Array.from({ length: 251 }, (_, i) => `${i}`.padEnd(60, "x"));
      const [finding] = findingsFor("openai", strictObject({ a: { type: "string", enum: values } }));
      expect(finding?.ruleId).toBe("openai/enum-limits");
      expect(finding?.path).toBe("/properties/a");
    });

    it("counts every value of an enum toward the large-enum threshold, and only its strings toward the size", () => {
      const strings = Array.from({ length: 200 }, (_, i) => `${i}`.padEnd(76, "x"));
      const numbers = Array.from({ length: 51 }, (_, i) => i);
      const [finding] = findingsFor("openai", strictObject({ a: { type: ["string", "integer"], enum: [...strings, ...numbers] } }));
      expect(finding?.ruleId).toBe("openai/enum-limits");
      expect(finding?.message).toBe(
        "Enum has 251 values whose strings total 15200 code points; enums with more than 250 values may total at most 15000.",
      );
      expect(ids(strictObject({ a: { type: "string", enum: strings } }))).toEqual([]);
    });

    it("measures the strings of a large enum in code points", () => {
      // Each emoji is two UTF-16 code units and one code point: 251 × 50 = 12,550 code points.
      const values = Array.from({ length: 251 }, (_, i) => `${i}`.padEnd(50, "x").replace(/x+$/, (tail) => "😀".repeat(tail.length)));
      expect(ids(strictObject({ a: { type: "string", enum: values } }))).toEqual([]);
    });
  });

  describe("string-budget", () => {
    it("adds up names, enum values, and const values", () => {
      const schema = strictObject({ a: { type: "string", const: "x".repeat(120_001) } });
      expect(ids(schema)).toEqual(["openai/string-budget"]);
    });

    it("measures strings in code points, not UTF-16 code units", () => {
      // "a" plus 60,000 emoji is 120,001 code units but 60,001 code points.
      expect(ids(strictObject({ a: { type: "string", const: "😀".repeat(60_000) } }))).toEqual([]);
      expect(ids(strictObject({ a: { type: "string", const: "😀".repeat(119_999) } }))).toEqual([]);
      const [finding] = findingsFor("openai", strictObject({ a: { type: "string", const: "😀".repeat(120_000) } }));
      expect(finding?.ruleId).toBe("openai/string-budget");
      expect(finding?.message).toBe("Names and enum/const values total 120001 code points; the limit is 120000.");
    });
  });
});
