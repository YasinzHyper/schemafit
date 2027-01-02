import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stringifyYaml } from "../src/yaml-write.js";
import { parseYaml, readYaml } from "../src/yaml.js";

const example = (name: string): string => fileURLToPath(new URL(`../examples/${name}`, import.meta.url));

describe("stringifyYaml", () => {
  it("writes a schema as block mappings, with short lists of scalars in flow style", () => {
    const schema = {
      type: "object",
      properties: {
        title: { type: "string", description: "One line, in the customer's words." },
        assignee: { type: ["string", "null"] },
        tags: { type: "array", items: { enum: ["bug", "feature"] } },
        meta: { type: "object", properties: {}, additionalProperties: false },
      },
      required: ["title", "assignee", "tags", "meta"],
      additionalProperties: false,
    };
    expect(stringifyYaml(schema)).toBe(`type: object
properties:
  title:
    type: string
    description: One line, in the customer's words.
  assignee:
    type: [string, "null"]
  tags:
    type: array
    items:
      enum: [bug, feature]
  meta:
    type: object
    properties: {}
    additionalProperties: false
required: [title, assignee, tags, meta]
additionalProperties: false
`);
  });

  it("starts a collection in a sequence item on the dash's line", () => {
    const value = [{ name: "a", input_schema: { type: "object" } }, [1, [2]], [{ x: 1 }]];
    expect(stringifyYaml(value)).toBe(`- name: a
  input_schema:
    type: object
- - 1
  - [2]
- - x: 1
`);
  });

  it("writes a string over several lines as a literal block scalar", () => {
    expect(stringifyYaml({ a: "one\ntwo\n", b: "one\n\n  indented # not a comment\nlast" })).toBe(`a: |
  one
  two
b: |-
  one

    indented # not a comment
  last
`);
  });

  it.each([
    ["a string YAML would resolve to something else", ["null", "true", "Yes", "off", "~", "12", "1.5", "0x1F", ".inf"]],
    ["a string that starts with an indicator", ["#/$defs/Item", "- item", "*bold*", "&x", "!tag", "|", ">", "'q'", '"q"', "[x]", "{x}"]],
    ["a string a colon or a hash would cut short", ["a: b", "trailing:", "a #b"]],
    ["a string with white space at either end, or empty", [" x", "x ", ""]],
  ])("quotes %s", (_, strings) => {
    for (const text of strings) {
      expect(stringifyYaml({ k: text })).toBe(`k: ${JSON.stringify(text)}\n`);
    }
  });

  it("quotes a key that would not read back as itself", () => {
    expect(stringifyYaml({ "": 1, "-": 2, "a: b": 3, $ref: "#/x", "a b": 4 })).toBe(
      `"": 1\n"-": 2\n"a: b": 3\n$ref: "#/x"\na b: 4\n`,
    );
  });

  it("writes a string that starts with a digit plain, unless the whole string reads as a number or a date", () => {
    const value = {
      priority: "1 is a question, 5 is an outage.",
      currency: "3-letter ISO 4217 currency code",
      "2fa": "1.0.0",
      enum: ["1st", "2nd", "10"],
    };
    expect(stringifyYaml(value)).toBe(`priority: 1 is a question, 5 is an outage.
currency: 3-letter ISO 4217 currency code
2fa: 1.0.0
enum: [1st, 2nd, "10"]
`);
  });

  it.each([
    // What the YAML 1.2 core schema, and so this reader, reads as a number.
    ["10"],
    ["1.5"],
    ["1e3"],
    ["0o17"],
    ["0x1F"],
    // What PyYAML's YAML 1.1 resolver reads as a number or a timestamp, and 1.2 as a string.
    ["1_000"],
    ["0755"],
    ["0b101"],
    ["1:30"],
    ["190:20:30.15"],
    ["2026-11-27"],
    ["2026-11-27 10:30:00"],
    ["2026-11-27T10:30:00Z"],
  ])("quotes %s, which a plain scalar would not read back as", (text) => {
    expect(stringifyYaml({ k: text })).toBe(`k: "${text}"\n`);
    expect(stringifyYaml({ [text]: 0 })).toBe(`"${text}": 0\n`);
  });

  it("writes a string that starts with -, +, or . plain, unless the whole string reads as a number", () => {
    const value = {
      limit: "-1 means no limit, 0 means the server default.",
      glob: ".env files are skipped.",
      score: "+1 for each match",
      "-v": "--verbose",
      ".hidden": "-0o17",
      enum: ["-v", ".env", "+1", "-1"],
    };
    expect(stringifyYaml(value)).toBe(`limit: -1 means no limit, 0 means the server default.
glob: .env files are skipped.
score: +1 for each match
-v: --verbose
.hidden: -0o17
enum: [-v, .env, "+1", "-1"]
`);
    expect(parseYaml(stringifyYaml(value))).toEqual(value);
  });

  it("writes a string that starts with - plain under a sequence's dash, where it still reads as one item", () => {
    const value = { examples: [{ limit: 1 }, "-1 means no limit", "-v"], tail: ["--verbose", { a: 1 }] };
    const written = stringifyYaml(value);
    expect(written).toBe(`examples:
  - limit: 1
  - -1 means no limit
  - -v
tail:
  - --verbose
  - a: 1
`);
    expect(parseYaml(written)).toEqual(value);
    expect(stringifyYaml(["-v", { a: 1 }])).toBe("- -v\n- a: 1\n");
    expect(parseYaml("- -v\n- a: 1\n")).toEqual(["-v", { a: 1 }]);
  });

  it.each([
    // A dash on its own, or before a space, is a sequence entry.
    ["-"],
    ["- x"],
    ["-\tx"],
    // What the YAML 1.2 core schema, and so this reader, reads as a number.
    ["-1"],
    ["+1"],
    [".5"],
    ["-.5"],
    ["+1e3"],
    [".5e3"],
    [".inf"],
    ["-.Inf"],
    [".NaN"],
    // What PyYAML's YAML 1.1 resolver reads as a number, and 1.2 as a string.
    ["-0x1F"],
    ["+1_000"],
    ["-0b101"],
    ["-1:30"],
    [".5_0"],
    // A document marker, which a key at the start of a line would be read as.
    ["---"],
    ["--- x"],
    ["..."],
    ["... x"],
  ])("quotes %j, which starts with -, +, or . and a plain scalar would not read back as", (text) => {
    expect(stringifyYaml({ k: text })).toBe(`k: ${JSON.stringify(text)}\n`);
    expect(stringifyYaml({ [text]: 0 })).toBe(`${JSON.stringify(text)}: 0\n`);
  });

  it.each([
    ["a description that starts with -", "limit:\n  description: -1 means no limit, 0 means\n    the server default.\n"],
    ["one whose first line is a negative number on its own", "limit:\n  description: -1\n    means no limit.\n"],
    ["one that starts with .", "glob:\n  description: .env files are skipped, and so is\n    everything under node_modules.\n"],
    ["one inside a flow mapping", "glob: {type: string, description: .env files are skipped and so\n    is everything under node_modules.}\n"],
    ["a sequence item", "examples:\n- -1 means no\n  limit\n- .env\n"],
  ])("keeps %s wrapped where the file wrapped it", (_, text) => {
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("writes a string that starts with ~, <, or = plain, unless it is the whole of ~, <<, or =", () => {
    const value = {
      config: "~/.config/app.json is read first.",
      limit: "<= 5 items, or none.",
      result: "=> the rendered page",
      "~user": "<html> is stripped",
      "<b>": "==",
      enum: ["~/a", "<b>", "=x", "~", "<<", "="],
    };
    expect(stringifyYaml(value)).toBe(`config: ~/.config/app.json is read first.
limit: <= 5 items, or none.
result: => the rendered page
~user: <html> is stripped
<b>: ==
enum: [~/a, <b>, =x, "~", "<<", "="]
`);
    expect(parseYaml(stringifyYaml(value))).toEqual(value);
  });

  it("writes a string that starts with ? or : and no space plain, but not inside a flow collection", () => {
    const value = {
      selector: ":root and :host selectors",
      query: "?q=term searches titles",
      ":root": "?",
      "?q": "::",
      enum: [":root", "?q=x", "a:b"],
      examples: [":root", "?q=x", { a: 1 }],
    };
    const written = stringifyYaml(value);
    expect(written).toBe(`selector: :root and :host selectors
query: ?q=term searches titles
:root: "?"
?q: "::"
enum: [":root", "?q=x", a:b]
examples:
  - :root
  - ?q=x
  - a: 1
`);
    expect(parseYaml(written)).toEqual(value);
  });

  it.each([
    // What the YAML 1.2 core schema, and so this reader, reads as a null.
    ["~"],
    // What PyYAML's resolver reads as a merge key or a value, and has no constructor for.
    ["<<"],
    ["="],
    // An explicit key, or a value, standing alone or before white space.
    ["?"],
    ["? x"],
    ["?\tx"],
    [":"],
    [": x"],
    // A colon that ends the string, which reads as a key's.
    [":x:"],
  ])("quotes %j, which starts with ~, <, =, ?, or : and a plain scalar would not read back as", (text) => {
    expect(stringifyYaml({ k: text })).toBe(`k: ${JSON.stringify(text)}\n`);
    expect(stringifyYaml({ [text]: 0 })).toBe(`${JSON.stringify(text)}: 0\n`);
  });

  it.each([
    ["a description that starts with ~", "config:\n  description: ~/.config/app.json is read\n    first.\n"],
    ["one that starts with :", "selector:\n  description: :root and :host are\n    matched.\n"],
    ["one that starts with < inside a flow mapping", "limit: {type: integer, description: <= 5 items per page and\n    no more.}\n"],
    ["a sequence item that starts with ?", "examples:\n- ?q=term searches\n  titles\n- ~/a\n"],
  ])("keeps %s wrapped where the file wrapped it", (_, text) => {
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("keeps a description that starts with : inside a flow mapping quoted, which PyYAML refuses plain there", () => {
    const text = 'other: {type: string, description: ":root is matched and so\n    is everything under it."}\n';
    const { value, layout } = readYaml(text);
    const written = stringifyYaml(value, [], [], layout);
    expect(written).toBe(text);
    expect(parseYaml(written)).toEqual(value);
  });

  it("quotes a key or a string that starts with ? or : inside a flow collection, which the reader refuses plain there", () => {
    const text = 'enum: ["?q=x", ":root", a:b]\nm: {"?q": 1, ":c": "?x"}\n';
    const { value, layout } = readYaml(text);
    expect(value).toEqual({ enum: ["?q=x", ":root", "a:b"], m: { "?q": 1, ":c": "?x" } });
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("quotes a list item that holds a comma or a bracket in flow style", () => {
    expect(stringifyYaml({ enum: ["a, b", "c]", "d"] })).toBe(`enum: ["a, b", "c]", d]\n`);
  });

  it("escapes what YAML would not print, and keeps a string a block scalar cannot hold quoted", () => {
    const value = { a: "x\u2028y", b: "\ud800", c: "tab\there\x07", d: "  lead\nx", e: "end\n\n", f: "\u00e9 \u{1F600}" };
    expect(stringifyYaml(value)).toBe(
      'a: "x\\u2028y"\nb: "\\ud800"\nc: "tab\\there\\u0007"\nd: "  lead\\nx"\ne: "end\\n\\n"\nf: \u00e9 \u{1F600}\n',
    );
  });

  it("breaks a list of scalars onto lines when it would not fit on one", () => {
    const items = Array.from({ length: 12 }, (_, i) => `value_${i}`);
    expect(stringifyYaml({ enum: items }).split("\n")).toHaveLength(items.length + 2);
  });

  it.each([
    ["an object", { a: { b: [1, -1.5e-7, true, null, "s", [], {}] } }],
    ["a scalar document", "x\ny"],
    ["an empty list", []],
    ["a number", 3],
  ])("writes %s that reads back as itself", (_, value) => {
    expect(parseYaml(stringifyYaml(value))).toEqual(value);
  });

  it("reads every YAML example back as the value it was written from", async () => {
    for (const name of ["agent-tools.yaml"]) {
      const value = parseYaml(await readFile(example(name), "utf8"));
      expect(parseYaml(stringifyYaml(value))).toEqual(value);
    }
  });

  it("writes a sequence under a key at the key's indentation when the layout says so", () => {
    const value = {
      anyOf: [{ type: "string" }, { type: "object", required: ["a"], properties: { a: { anyOf: [{ const: 1 }, { const: 2 }] } } }],
      items: [{ x: 1 }],
      tags: [],
    };
    const comments = [
      { line: 1, text: "# a string", pointer: "/anyOf/0", trailing: false },
      { line: 2, text: "# one", pointer: "/anyOf/1/properties/a/anyOf/0", trailing: true },
    ];
    const text = stringifyYaml(value, comments, [], { indentSequences: false });
    expect(text).toBe(`anyOf:
# a string
- type: string
- type: object
  required: [a]
  properties:
    a:
      anyOf:
      - const: 1 # one
      - const: 2
items:
- x: 1
tags: []
`);
    expect(readYaml(text).layout).toEqual({
      indentSequences: false,
      sequences: [
        { pointer: "/anyOf", indented: false },
        { pointer: "/anyOf/1/properties/a/anyOf", indented: false },
        { pointer: "/items", indented: false },
      ],
      blockLists: false,
      folds: [],
      flows: [{ pointer: "/anyOf/1/required", kind: "sequence", padded: false, width: 15 }],
      quotes: [],
      preferredQuote: '"',
      quotesEvery: { keys: false, strings: false },
      tight: false,
    });
    expect(stringifyYaml(value, comments)).toBe(stringifyYaml(value, comments, [], { indentSequences: true }));
  });

  it("indents each sequence the way the file indented it, where the file writes them both ways", () => {
    const text = `type: object
properties:
  status:
    enum:
      - open
      - closed
  tags:
    anyOf:
    - type: string
    - type: "null"
required:
- status
- tags
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("keeps a list of scalars the file wrote one item to a line on its lines, as it grows", () => {
    const { layout } = readYaml("required:\n  - query\nenum: [a, b]\n");
    const value = { required: ["query", "status", "limit"], enum: ["a", "b", "c"], type: ["integer", "null"] };
    expect(stringifyYaml(value, [], [], layout)).toBe(`required:
  - query
  - status
  - limit
enum: [a, b, c]
type: [integer, "null"]
`);
  });

  it("gives a sequence the file did not hold the indentation of its first one", () => {
    const { layout } = readYaml("a:\n- x: 1\nb:\n  - x: 2\n");
    expect(stringifyYaml({ a: [{ x: 1 }], b: [{ x: 2 }], c: [{ x: 3 }] }, [], [], layout)).toBe(`a:
- x: 1
b:
  - x: 2
c:
- x: 3
`);
  });

  it("keeps a list of scalars a sequence item holds over lines on its lines", () => {
    const text = "examples:\n  - - a\n    - b\n  - [c]\n";
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("writes a list of scalars the file did not hold one item to a line, where the file writes every list that way", () => {
    // What PyYAML's safe_dump writes with default_flow_style=False: keys sorted, and every
    // sequence at the indentation of its key.
    const { layout } = readYaml(`properties:
  limit:
    type: integer
  query:
    type: string
required:
- query
type: object
`);
    const value = {
      properties: { limit: { type: ["integer", "null"] }, query: { type: "string" }, tags: { type: "array", examples: [["a", "b"]] } },
      required: ["query", "limit"],
      type: "object",
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`properties:
  limit:
    type:
    - integer
    - "null"
  query:
    type: string
  tags:
    type: array
    examples:
    - - a
      - b
required:
- query
- limit
type: object
`);
  });

  it("writes a list of scalars the file did not hold in flow style, where the file writes a collection that way", () => {
    const { layout } = readYaml("required:\n- query\nitems: {type: string}\n");
    const value = { required: ["query", "limit"], items: { type: "string" }, type: ["integer", "null"] };
    expect(stringifyYaml(value, [], [], layout)).toBe(`required:
- query
- limit
items: {type: string}
type: [integer, "null"]
`);
  });

  it("keeps a flow mapping, and a flow sequence that holds one, on the line the file wrote it on", () => {
    const text = `type: object
properties:
  id: { type: string, pattern: "^[a-z]+$" }
  owner:
    anyOf: [{type: string}, {type: "null"}]
  tags:
    type: array
    items:
      - {type: string}
      - { const: 1 }
required: [id, owner, tags]
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("keeps a flow collection on its line as a fix adds to it, spacing what it adds as the file spaces its first one", () => {
    const { layout } = readYaml("b: [ x ]\na: [{ type: string }]\nc: {type: integer}\n");
    const value = {
      b: ["x", "z"],
      a: [{ type: "string" }, { type: "null" }],
      c: { type: "integer", additionalProperties: false },
      d: { type: ["integer", "null"] },
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`b: [ x, z ]
a: [{ type: string }, { type: "null" }]
c: {type: integer, additionalProperties: false}
d:
  type: [ integer, "null" ]
`);
  });

  it("keeps a line the file wrote past the flow width, and moves one a fix lengthened past both into block style", () => {
    const long = `  items: {type: string, enum: [alpha, beta, gamma, delta, epsilon, zeta, eta, theta]}`;
    const text = `${long}\nanyOf: [{type: string, format: uri}, {type: "null"}]\n`;
    const { value, layout } = readYaml(`properties:\n${text}`);
    expect(long.length).toBeGreaterThan(80);
    expect(stringifyYaml(value, [], [], layout)).toBe(`properties:\n${text}`);
    const fixed = {
      ...(value as Record<string, unknown>),
      anyOf: [{ type: "string", description: "Must be an absolute URI, such as https://example.com/a." }, { type: "null" }],
    };
    // The branch that no longer fits goes into block style, and the one beside it keeps its line.
    expect(stringifyYaml(fixed, [], [], layout)).toBe(`properties:
${long}
anyOf:
  - type: string
    description: Must be an absolute URI, such as https://example.com/a.
  - {type: "null"}
`);
  });

  it("keeps a list of scalars the file wrote in flow style past the flow width on its line", () => {
    const text = `enum: [alpha, beta, gamma, delta, epsilon, zeta, eta, theta, iota, kappa, lambda, mu]\n`;
    const { value, layout } = readYaml(text);
    expect(text.length).toBeGreaterThan(80);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
    expect(stringifyYaml(value)).toBe(`enum:\n  - ${(value as { enum: string[] }).enum.join("\n  - ")}\n`);
  });

  it("quotes what a flow collection would read as something else", () => {
    const { layout } = readYaml("properties: {a: {type: string}}\n");
    const value = { properties: { "a:b": { type: "string", description: "one, two", default: "true" } } };
    expect(stringifyYaml(value, [], [], layout)).toBe(
      'properties: {"a:b": {type: string, description: "one, two", default: "true"}}\n',
    );
  });

  it("keeps a document the file wrote as one flow mapping on its line", () => {
    const text = "{type: object, properties: {id: {type: string}}, required: [id]}\n";
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("keeps a document the file wrote as one flow collection on its line however long a fix makes it, where it used to go into block style", () => {
    const { value, layout } = readYaml("{type: object, properties: {id: {type: string}}, required: [id]}\n");
    const fixed = {
      ...(value as object),
      properties: { id: { type: "string", description: "Must be a UUID, such as 123e4567-e89b-12d3-a456-426614174000." } },
      additionalProperties: false,
    };
    const written = stringifyYaml(fixed, [], [], layout);
    expect(written).toBe(
      '{type: object, properties: {id: {type: string, description: "Must be a UUID, such as 123e4567-e89b-12d3-a456-426614174000."}}, required: [id], additionalProperties: false}\n',
    );
    expect(written.length).toBeGreaterThan(80);
    // A list of tools too.
    const tools = readYaml("[{name: get_weather, parameters: {type: object}}]\n");
    const lengthened = [{ name: "get_weather", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } }];
    expect(stringifyYaml(lengthened, [], [], tools.layout)).toBe(
      "[{name: get_weather, parameters: {type: object, properties: {}, required: [], additionalProperties: false}}]\n",
    );
    // A document the file wrote in block style stays in block style.
    expect(stringifyYaml(fixed)).toMatch(/^type: object\nproperties:\n {2}id:\n/);
  });

  it("writes minified JSON saved as YAML back as minified JSON, with no space after a comma or a colon it adds", () => {
    const text = '{"type":"object","properties":{"link":{"type":"string","format":"uri"}},"required":[]}\n';
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
    const fixed = {
      type: "object",
      properties: { link: { type: ["string", "null"], description: "Must be an absolute URI, such as https://example.com/a." } },
      required: ["link"],
      additionalProperties: false,
    };
    const written = stringifyYaml(fixed, [], [], layout);
    // The space inside the description is the string's own.
    expect(written).toBe(`${JSON.stringify(fixed)}\n`);
    expect(JSON.parse(written)).toEqual(fixed);
  });

  it("keeps the colons of JSON spread over lines with none after them, and spaces the colon after a plain key in such a file", () => {
    // What json.dumps(schema, indent=2, separators=(",", ":")) writes.
    const { value, layout } = readYaml('{\n  "type":"object",\n  "required":["id"]\n}\n');
    expect(stringifyYaml({ ...(value as object), required: ["id", "name"], additionalProperties: false }, [], [], layout)).toBe(
      '{\n  "type":"object",\n  "required":["id","name"],\n  "additionalProperties":false\n}\n',
    );
    // A plain key would run on through a colon with no space after it, so `{type:string}` would be the one key `type:string`.
    const plain = readYaml('items: {"type":"string"}\n');
    expect(plain.layout.tight).toBe(true);
    const written = stringifyYaml({ items: { type: "string", enum: ["a", "b"] } }, [], [], plain.layout);
    // The file quotes every string, and not every key.
    expect(written).toBe('items: {"type":"string",enum: ["a","b"]}\n');
    expect(parseYaml(written)).toEqual({ items: { type: "string", enum: ["a", "b"] } });
  });

  it("writes a flow collection in block style where a comment belongs to an entry inside it", () => {
    const { value, layout } = readYaml("items: {type: string}\n");
    const comment = { line: 1, text: "# always a string", pointer: "/items/type", trailing: true };
    expect(stringifyYaml(value, [comment], [], layout)).toBe("items:\n  type: string # always a string\n");
  });

  it("keeps a flow collection the file spread one entry to a line on those lines", () => {
    // What Prettier writes for the collections that outgrew their lines.
    const text = `properties:
  status:
    anyOf:
      [
        {
          type: string,
          description: "The status of the ticket, as the help desk shows it",
        },
        { type: "null" },
      ]
  tags:
    items:
      {
        enum:
          [alpha, beta, gamma, delta, epsilon, zeta, eta, theta, iota, kappa],
      }
  steps:
    type: array
    items:
      - {
          type: string,
          description: "A step of the ticket's workflow, in the order it runs",
        }
required:
  [
    status,
    tags,
    steps,
  ]
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("keeps a JSON document saved as YAML spread over its lines, and JSON, with what a fix adds quoted as the file quotes the rest", () => {
    const { value, layout } = readYaml('{\n  "type": "object",\n  "required": [\n    "id"\n  ]\n}\n');
    const written = stringifyYaml({ ...(value as object), additionalProperties: false }, [], [], layout);
    expect(written).toBe(`{
  "type": "object",
  "required": [
    "id"
  ],
  "additionalProperties": false
}
`);
    expect(JSON.parse(written)).toEqual({ type: "object", required: ["id"], additionalProperties: false });
  });

  it("writes what a fix adds to a collection spread over lines one entry to a line, spacing it as the file spaces its others", () => {
    const { layout } = readYaml(`anyOf:
  [
    {
      type: string,
      description: "The status of the ticket, as the help desk shows it",
    },
  ]
items: { type: string }
`);
    const value = {
      anyOf: [
        { type: "string", description: "The status of the ticket, as the help desk shows it", maxLength: 40 },
        { type: "null" },
        { type: "object", properties: { reason: { type: "string" }, since: { type: "string", format: "date" } } },
      ],
      items: { type: "string" },
    };
    // A collection the file did not hold goes on one line where it fits, and is spread the way
    // the collection around it is where it does not.
    expect(stringifyYaml(value, [], [], layout)).toBe(`anyOf:
  [
    {
      type: string,
      description: "The status of the ticket, as the help desk shows it",
      maxLength: 40,
    },
    { type: "null" },
    {
      type: object,
      properties:
        { reason: { type: string }, since: { type: string, format: date } },
    },
  ]
items: { type: string }
`);
  });

  it("moves a flow collection a fix lengthened past its line below its key, and spreads it where it does not fit there either", () => {
    const { layout } = readYaml(`properties:
  ticket:
    {
      type: object,
      properties: { title: { type: string, description: "Short title" } },
    }
required: [ticket]
`);
    const value = {
      properties: {
        ticket: {
          type: "object",
          properties: { title: { type: ["string", "null"], description: "Short title. Must be at most 120 characters long." } },
        },
      },
      required: ["ticket", "a_property_whose_name_runs_long", "another_property_whose_name_runs"],
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`properties:
  ticket:
    {
      type: object,
      properties:
        {
          title:
            {
              type: [string, "null"],
              description: "Short title. Must be at most 120 characters long.",
            },
        },
    }
required:
  [ticket, a_property_whose_name_runs_long, another_property_whose_name_runs]
`);
    const longer = { ...value, required: [...value.required, "and_one_more"] };
    expect(stringifyYaml(longer, [], [], layout).split("required:")[1]).toBe(`
  [
    ticket,
    a_property_whose_name_runs_long,
    another_property_whose_name_runs,
    and_one_more,
  ]
`);
  });

  it("spreads a collection a fix puts around one the file spread, so that one keeps its lines", () => {
    const { layout } = readYaml('{\n  "type": "array",\n  "items": {\n    "type": "string"\n  }\n}\n');
    // Where openai/root-object moves what the root said about its value.
    const flows = layout.flows.map((flow) => (flow.pointer === "/items" ? { ...flow, pointer: "/properties/result/items" } : flow));
    const value = {
      type: "object",
      properties: { result: { type: "array", items: { type: "string" } } },
      required: ["result"],
      additionalProperties: false,
    };
    expect(stringifyYaml(value, [], [], { ...layout, flows })).toBe(`{
  "type": "object",
  "properties": {
    "result": {
      "type": "array",
      "items": {
        "type": "string"
      }
    }
  },
  "required": ["result"],
  "additionalProperties": false
}
`);
  });

  it("keeps a comment inside a collection spread one entry to a line on the line of the entry it belongs to", () => {
    // What Prettier writes, with comments added by hand.
    const text = `anyOf: # the two shapes
  [
    # a string first
    { type: string }, # the usual one
    {
      type: integer, # whole numbers
      # never below zero
      minimum: 0,
    },
  ]
`;
    const { value, attached, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
    // A fix that lengthens an entry past its line spreads it, and the comment after it follows its first line.
    const fixed = { anyOf: [{ type: "string", description: "A name, as the customer wrote it on the form." }, { type: "integer", minimum: 0 }] };
    expect(stringifyYaml(fixed, attached, [], layout)).toBe(`anyOf: # the two shapes
  [
    # a string first
    { # the usual one
      type: string,
      description: "A name, as the customer wrote it on the form.",
    },
    {
      type: integer, # whole numbers
      # never below zero
      minimum: 0,
    },
  ]
`);
  });

  it("puts a comment inside a collection spread over lines that no entry of it starts a line for on its key's line or above it", () => {
    const { value, attached, layout } = readYaml(`anyOf: # the two shapes
  [
    {
      type: integer,
    }, # after the bracket
    { type: string },
    # below the last
  ]
`);
    expect(stringifyYaml(value, attached, [], layout)).toBe(`# after the bracket
# below the last
anyOf: # the two shapes
  [
    {
      type: integer,
    },
    { type: string },
  ]
`);
  });

  it("keeps the comments inside a document spread one entry to a line on their lines, where they went to the end of the file", () => {
    const text = `{
  # what it is
  "type": "object", # always
  "required": ["id"]
}
`;
    const { value, attached, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
    const fixed = { ...(value as object), required: ["id", "name"], additionalProperties: false };
    expect(stringifyYaml(fixed, attached, [], layout)).toBe(`{
  # what it is
  "type": "object", # always
  "required": ["id", "name"],
  "additionalProperties": false
}
`);
  });

  it("spreads a collection inside one spread one entry to a line where a comment belongs to one of its entries", () => {
    // The anyOf the fix for openai/all-required wraps a $ref in, with the comment on the $ref moved into it.
    const { layout } = readYaml(`properties:
  {
    addr: { $ref: "#/$defs/addr" },
  }
`);
    const value = { properties: { addr: { anyOf: [{ $ref: "#/$defs/addr" }, { type: "null" }] } } };
    const comment = { line: 3, text: "# where it ships", pointer: "/properties/addr/anyOf/0/$ref", trailing: true };
    expect(stringifyYaml(value, [comment], [], layout)).toBe(`properties:
  {
    addr:
      {
        anyOf:
          [
            {
              $ref: "#/$defs/addr", # where it ships
            },
            { type: "null" },
          ],
      },
  }
`);
  });

  it("writes in block style, with its comments, a collection spread over lines that would close under its key in a block mapping", () => {
    const json = { entries: 2, close: 0, trailing: false };
    const layout = { flows: [{ pointer: "/required", kind: "sequence" as const, padded: false, width: 15, spread: json }] };
    const comments = [
      { line: 3, text: "# the key", pointer: "/required/0", trailing: false },
      { line: 4, text: "# shown", pointer: "/required/1", trailing: true },
    ];
    expect(stringifyYaml({ type: "object", required: ["id", "name"] }, comments, [], layout)).toBe(`type: object
required:
  # the key
  - id
  - name # shown
`);
  });

  it("keeps a comment inside a flow collection wrapped over lines on the line of the entry it belongs to", () => {
    // What yaml.safe_dump(schema, default_flow_style=None) writes, with comments added by hand.
    const text = `properties:
  category:
    type: string
    enum: [billing, outage, feature-request, # the common ones
      # the rest
      account, security, integrations]
  status:
    anyOf: [{type: string}, # free text
      {type: integer}] # a code
required: [category, # always asked for
  status]
`;
    const { value, attached, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
    // An entry a comment follows ends its line, whatever a fix adds after it.
    const schema = value as { properties: { status: { anyOf: unknown[] } }; required: string[] };
    schema.properties.status.anyOf.push({ type: "null" });
    schema.required.push("priority");
    expect(stringifyYaml(schema, attached, [], layout)).toBe(`properties:
  category:
    type: string
    enum: [billing, outage, feature-request, # the common ones
      # the rest
      account, security, integrations]
  status:
    anyOf: [{type: string}, # free text
      {type: integer}, # a code
      {type: "null"}]
required: [category, # always asked for
  status, priority]
`);
  });

  it("starts a line of a wrapped collection below a comment above its entry, wherever the file started its lines", () => {
    const { layout, attached } = readYaml(`link: {type: string, format: uri,
  # shown to the agent
  description: A link to the ticket}
`);
    // Taking the format out moves the description to the index of the entry the file started its
    // second line with, so the line is started below the comment instead.
    const value = { link: { type: "string", description: "A link to the ticket" } };
    expect(stringifyYaml(value, attached, [], layout)).toBe(`link: {type: string,
  # shown to the agent
  description: A link to the ticket}
`);
  });

  it("keeps the comments inside collections wrapped inside each other on their lines, and starts a line after the entry one follows", () => {
    // What yaml.safe_dump(schema, default_flow_style=True) writes, with comments added by hand.
    const text = `{type: object, properties: {status: {type: string}, # what it is now
    # who has it
    assignee: {type: string}}, required: [status]} # strict
`;
    const { value, attached, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
    // `required` is no longer what ends last on its line, so what follows it starts the next one.
    // The longer `required` no longer fits after `assignee` within the file's longest line either.
    const fixed = { ...(value as object), required: ["status", "assignee"], additionalProperties: false };
    expect(stringifyYaml(fixed, attached, [], layout)).toBe(`{type: object, properties: {status: {type: string}, # what it is now
    # who has it
    assignee: {type: string}},
  required: [status, assignee], # strict
  additionalProperties: false}
`);
  });

  it("wraps a collection inside one wrapped over lines that holds a commented entry, to give the comment a line", () => {
    // The anyOf the fix for openai/all-required wraps a $ref in, with the comment on the $ref moved into it.
    const { layout } = readYaml(`properties: {addr: {$ref: '#/$defs/addr', # where it ships
    description: Shipping address}, name: {type: string}}
`);
    const value = {
      properties: { addr: { anyOf: [{ $ref: "#/$defs/addr" }, { type: "null" }], description: "Shipping address" }, name: { type: "string" } },
    };
    const comment = { line: 1, text: "# where it ships", pointer: "/properties/addr/anyOf/0/$ref", trailing: true };
    // The description still starts the line the file started it.
    expect(stringifyYaml(value, [comment], [], layout)).toBe(`properties: {addr: {anyOf: [{$ref: '#/$defs/addr'}, # where it ships
      {type: 'null'}],
    description: Shipping address}, name: {type: string}}
`);
  });

  it("puts a comment after a wrapped collection's key above it where the collection's first line ends with a comment of its own", () => {
    const { value, attached, layout } = readYaml(`anyOf: [{type: string}, # strings
  {type: integer}
  ] # done
`);
    // The comment after the closing bracket belongs to no entry of the collection, and one line holds one comment.
    expect(stringifyYaml(value, attached, [], layout)).toBe(`# done
anyOf: [{type: string}, # strings
  {type: integer}
  ]
`);
  });

  it("keeps a comment after an opening bracket that ends its line inside a wrapped collection after that bracket, whatever a fix adds", () => {
    // What yaml.safe_dump(schema, default_flow_style=True) writes, with comments added by hand.
    const text = `{ # the ticket
  type: object, properties: {category: {type: string, enum: [billing, outage]}, notes: { # free text
      type: string}}, required: [category]}
`;
    const { value, attached, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
    // What the fixes for openai/all-required and openai/additional-properties-false make of it.
    const schema = value as { properties: { notes: { type: unknown } }; required: string[] };
    schema.properties.notes.type = ["string", "null"];
    schema.required.push("notes");
    expect(stringifyYaml({ ...schema, additionalProperties: false }, attached, [], layout)).toBe(`{ # the ticket
  type: object, properties: {category: {type: string, enum: [billing, outage]}, notes: { # free text
      type: [string, "null"]}}, required: [category, notes],
  additionalProperties: false}
`);
  });

  it("keeps a comment after the opening bracket of a wrapped collection below its key after that bracket", () => {
    const text = `anyOf:
  [ # the two shapes
    {type: string}, {type: integer}]
`;
    const { value, attached, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
    const schema = value as { anyOf: unknown[] };
    schema.anyOf.push({ type: "null" });
    expect(stringifyYaml(schema, attached, [], layout)).toBe(`anyOf:
  [ # the two shapes
    {type: string}, {type: integer},
    {type: "null"}]
`);
  });

  it("puts a comment after an opening bracket after the key, above the dash, or above the document, where the collection goes into block style", () => {
    // The anyOf would close under its key in a block mapping, so it goes into block style, and the
    // mapping in it with it.
    const wrap = { lines: [0, 2], entries: 2, close: 0, trailing: false, width: 10 };
    const layout = { flows: [{ pointer: "/anyOf", kind: "sequence" as const, padded: false, width: 11, wrap }] };
    const comments = [
      { line: 1, text: "# the shapes", pointer: "/anyOf", trailing: true, bracket: "opening" as const },
      { line: 2, text: "# short ones", pointer: "/anyOf/0", trailing: true, bracket: "opening" as const },
    ];
    expect(stringifyYaml({ anyOf: [{ type: "string", maxLength: 5 }, { type: "integer" }] }, comments, [], layout)).toBe(`anyOf: # the shapes
  # short ones
  - type: string
    maxLength: 5
  - type: integer
`);
    const root = { line: 1, text: "# the ticket", pointer: "", trailing: true, bracket: "opening" as const };
    expect(stringifyYaml({ type: "object" }, [root])).toBe(`# the ticket
type: object
`);
  });

  it("puts a comment after the opening bracket of a collection the value empties or holds a scalar in place of after the entry", () => {
    const text = `{type: object, properties: {category: {type: string, enum: [billing, outage]}}, required: [ # asked on every ticket
    category], additionalProperties: false}
`;
    const { value, attached, layout } = readYaml(text);
    expect(attached).toEqual([{ line: 1, text: "# asked on every ticket", pointer: "/required", trailing: true, bracket: "opening" }]);
    // An empty collection is written [] on one line, which leaves no bracket to end a line after.
    expect(stringifyYaml({ ...(value as object), required: [] }, attached, [], layout)).toBe(`{type: object, properties: {category: {type: string, enum: [billing, outage]}},
  required: [], # asked on every ticket
  additionalProperties: false}
`);
    const below = readYaml("type: object\nrequired:\n  [ # asked on every ticket\n    category]\n");
    expect(stringifyYaml({ type: "object", required: [] }, below.attached, [], below.layout)).toBe("type: object\nrequired: [] # asked on every ticket\n");
    expect(stringifyYaml({ type: "object", required: "category" }, below.attached, [], below.layout)).toBe(
      "type: object\nrequired: category # asked on every ticket\n",
    );
  });

  it("raises a comment after an entry to a line of its own where a comment after the collection around it ends the same line", () => {
    const text = `{type: object, properties: {labels: {type: object, properties: {name: {type: string}},
      description: "a long description that the file
        wraps over lines", additionalProperties: { # any extra
        type: string}}, # set by support
    summary: {type: string}}, required: [labels, summary]}
`;
    const { value, attached, layout } = readYaml(text);
    const schema = value as { properties: { labels: { additionalProperties: unknown } } };
    schema.properties.labels.additionalProperties = false;
    // The line continues a quoted scalar, which a comment line would end up inside, so the comment
    // goes above the line the scalar starts on.
    expect(stringifyYaml(schema, attached, [], layout)).toBe(`{type: object, properties: {labels: {type: object, properties: {name: {type: string}},
      # any extra
      description: "a long description that the file
        wraps over lines", additionalProperties: false}, # set by support
    summary: {type: string}}, required: [labels, summary]}
`);
    // A plain scalar would end at the comment line.
    const plain = readYaml(text.replace('"a long description that the file', "plain words that the file").replace('wraps over lines"', "wraps over lines"));
    (plain.value as typeof schema).properties.labels.additionalProperties = false;
    expect(stringifyYaml(plain.value, plain.attached, [], plain.layout)).toBe(`{type: object, properties: {labels: {type: object, properties: {name: {type: string}},
      # any extra
      description: plain words that the file
        wraps over lines, additionalProperties: false}, # set by support
    summary: {type: string}}, required: [labels, summary]}
`);
  });

  it("raises a comment that two comments would share the line of a block key with above the key", () => {
    const { layout } = readYaml(`type: object
properties: {labels: {type: object, additionalProperties: {type: string}}, # set by support
  summary: {type: string}}
`);
    const comments = [
      { line: 2, text: "# any extra", pointer: "/properties/labels/additionalProperties", trailing: true },
      { line: 3, text: "# set by support", pointer: "/properties/labels", trailing: true },
    ];
    const value = { type: "object", properties: { labels: { type: "object", additionalProperties: false }, summary: { type: "string" } } };
    // The collection opens on the key's line, so no line of its own is above it but the key's.
    expect(stringifyYaml(value, comments, [], layout)).toBe(`type: object
# any extra
properties: {labels: {type: object, additionalProperties: false}, # set by support
  summary: {type: string}}
`);
  });

  it("writes in block style, with its comments, a collection wrapped over lines that would close under its key in a block mapping", () => {
    const wrap = { lines: [0, 2], entries: 2, close: 0, trailing: false, width: 10 };
    const layout = { flows: [{ pointer: "/required", kind: "sequence" as const, padded: false, width: 11, wrap }] };
    const comments = [{ line: 2, text: "# shown", pointer: "/required/1", trailing: true }];
    // One line, as such a collection goes without a comment, would have no room for this one.
    expect(stringifyYaml({ type: "object", required: ["id", "name"] }, comments, [], layout)).toBe(`type: object
required:
  - id
  - name # shown
`);
  });

  it("writes in block style a collection spread over lines that would close under its key in a block mapping", () => {
    // Inside a JSON document a closing bracket may sit under its key, and in a block mapping it may not.
    const json = { entries: 2, close: 0, trailing: false };
    const layout = { flows: [{ pointer: "/required", kind: "sequence" as const, padded: false, width: 15, spread: json }] };
    expect(stringifyYaml({ type: "object", required: ["id", "name"] }, [], [], layout)).toBe(`type: object
required:
  - id
  - name
`);
  });

  it("keeps a flow collection the file wrapped over lines on those lines", () => {
    // What yaml.safe_dump(schema, default_flow_style=None) writes, a hand-wrapped list, and
    // collections with several entries to a line.
    const text = `properties:
  category:
    type: string
    enum: [billing, outage, feature-request, account, security, integrations, performance,
      other]
  owner:
    type: [string,
      "null"]
  status:
    anyOf:
      [
        {type: string}, {type: integer},
        {type: "null"},
      ]
  steps:
    - [ open, triaged,
        closed ]
required:
  [category, owner,
   status, steps]
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("keeps a document the file wrote as one flow mapping wrapped over lines on those lines", () => {
    const { value, layout } = readYaml("{type: object, properties: {a: {type: string}},\n  required: [a]}\n");
    expect(stringifyYaml({ ...(value as object), additionalProperties: false }, [], [], layout)).toBe(
      "{type: object, properties: {a: {type: string}},\n  required: [a], additionalProperties: false}\n",
    );
  });

  it("fills the last line of a wrapped collection with what a fix adds, and wraps it where the file's longest line ends", () => {
    const { layout } = readYaml(`required: [category, priority,
  title]
anyOf: [
    {type: string},
    {type: integer}, {type: boolean}
  ]
`);
    const value = {
      required: ["category", "priority", "title", "assignee", "a_property_whose_name_runs_long"],
      anyOf: [{ type: "string" }, { type: "integer" }, { type: "boolean" }, { type: "null" }],
    };
    // The entry that gains a comma keeps its line, though the comma takes that line past the longest.
    expect(stringifyYaml(value, [], [], layout)).toBe(`required: [category, priority,
  title, assignee,
  a_property_whose_name_runs_long]
anyOf: [
    {type: string},
    {type: integer}, {type: boolean},
    {type: "null"}
  ]
`);
  });

  it("starts a new line of a wrapped collection before an entry a fix lengthened past the file's longest line", () => {
    const { layout } = readYaml("anyOf: [{type: string}, {type: integer},\n  {type: boolean}]\n");
    const value = { anyOf: [{ type: "string" }, { type: ["integer", "null"], description: "A count" }, { type: "boolean" }] };
    expect(stringifyYaml(value, [], [], layout)).toBe(`anyOf: [{type: string},
  {type: [integer, "null"], description: A count},
  {type: boolean}]
`);
  });

  it("writes a wrapped collection that would not read back on its lines as any other flow collection the file held", () => {
    // A closing bracket under its key, which a block mapping does not allow.
    const wrap = { lines: [0, 2], entries: 2, close: 0, trailing: false, width: 10 };
    const layout = { flows: [{ pointer: "/required", kind: "sequence" as const, padded: false, width: 11, wrap }] };
    expect(stringifyYaml({ type: "object", required: ["id", "name"] }, [], [], layout)).toBe("type: object\nrequired: [id, name]\n");
  });

  it("wraps a flow collection a fix lengthened past its line the way the file wraps its own, rather than in block style", () => {
    // What yaml.safe_dump(schema, default_flow_style=None, sort_keys=False) writes: the enum wraps
    // past 80 columns, two columns in from its key.
    const { value, layout } = readYaml(`type: object
properties:
  status:
    type: string
    enum: [open, pending, closed, escalated, waiting-on-customer, waiting-on-vendor,
      resolved]
  owner:
    type: object
    properties:
      email: {type: string}
    required: [email]
required: [status]
`);
    const schema = value as { properties: { owner: { required: string[] } }; required: string[] };
    schema.properties.owner.required = ["email", "display_name", "team_identifier", "escalation_contact", "working_hours_timezone"];
    schema.required = ["status", "assignee_email", "customer_reference", "escalation_reason", "first_response_due"];
    // Each fills its line to 80 columns and goes on two columns in from its own key, as PyYAML wraps one.
    expect(stringifyYaml(schema, [], [], layout)).toBe(`type: object
properties:
  status:
    type: string
    enum: [open, pending, closed, escalated, waiting-on-customer, waiting-on-vendor,
      resolved]
  owner:
    type: object
    properties:
      email: {type: string}
    required: [email, display_name, team_identifier, escalation_contact,
      working_hours_timezone]
required: [status, assignee_email, customer_reference, escalation_reason,
  first_response_due]
`);
    // A file that wraps none has no way of its own to wrap one, so the list goes into block style.
    expect(stringifyYaml({ required: schema.required }, [], [], readYaml("required: [status]\n").layout)).toBe(`required:
  - status
  - assignee_email
  - customer_reference
  - escalation_reason
  - first_response_due
`);
  });

  it("wraps a collection a fix lengthened past a line of its own inside a collection the file wrapped, rather than leaving it on one line", () => {
    // What yaml.safe_dump(schema, default_flow_style=True) writes, keys sorted, so `$defs` opens it.
    const { layout } = readYaml(`{$defs: {addr: {properties: {category: {type: string}}, type: object}}, properties: {
    address: {$ref: '#/$defs/addr'}, name: {type: string}}, required: [name, address],
  type: object}
`);
    const value = {
      $defs: {
        addr: { properties: { category: { type: ["string", "null"] } }, type: "object", required: ["category"], additionalProperties: false },
      },
      properties: { address: { $ref: "#/$defs/addr" }, name: { type: "string" } },
      required: ["name", "address"],
      type: "object",
      additionalProperties: false,
    };
    // `$defs` came out of --fix -p openai as a first line of 132 columns. Its entries now fill the
    // line and go on two columns further in for each collection they are nested in, as PyYAML
    // indents them: `addr` is in `$defs`, which is in the root, so its next line starts at 6. The
    // `null` it adds is single-quoted, as the file quotes the `$ref`.
    expect(stringifyYaml(value, [], [], layout)).toBe(`{$defs: {addr: {properties: {category: {type: [string, 'null']}}, type: object,
      required: [category], additionalProperties: false}}, properties: {
    address: {$ref: '#/$defs/addr'}, name: {type: string}}, required: [name, address],
  type: object, additionalProperties: false}
`);
  });

  it("starts a new line after the opening bracket of a wrapped collection whose first entry a fix pushed past the file's longest line", () => {
    // What yaml.safe_dump(schema, default_flow_style=True) writes.
    const { layout } = readYaml(`{$defs: {addr: {properties: {category: {type: string}, street: {type: string}}, required: [
        street, category], type: object}}, properties: {address: {$ref: '#/$defs/addr'},
    name: {type: string}}, required: [name, address], type: object}
`);
    const value = {
      $defs: {
        addr: {
          properties: { category: { type: "string" }, street: { type: "string" } },
          required: ["street", "category"],
          type: "object",
          additionalProperties: false,
        },
      },
      properties: { address: { $ref: "#/$defs/addr" }, name: { type: "string" } },
      required: ["name", "address"],
      type: "object",
      additionalProperties: false,
    };
    // The "additionalProperties" added to `addr` pushes `address`, the first entry of `properties`,
    // to column 117. It starts the next line, at the column the file started `name` at.
    expect(stringifyYaml(value, [], [], layout)).toBe(`{$defs: {addr: {properties: {category: {type: string}, street: {type: string}}, required: [
        street, category], type: object, additionalProperties: false}}, properties: {
    address: {$ref: '#/$defs/addr'},
    name: {type: string}}, required: [name, address], type: object,
  additionalProperties: false}
`);
  });

  it("keeps a schema yaml.safe_dump wrote as one flow mapping on the lines it wrote, the collections and descriptions wrapped inside it included", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const text = `{type: object, description: 'A support ticket as the customer filed it, and the state
    it is in now.', properties: {status: {type: string, enum: [open, pending, closed]},
    assignee: {type: string, description: Who to assign it to. Omit to leave it in
        the queue for triage.}, labels: {type: array, items: {type: string, enum: [
          bug, feature, question, duplicate]}}}, required: [status]}
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("follows a collection wrapped inside another on its last line with what a fix adds, and starts a line at the column of the collection's depth", () => {
    const { value, layout } = readYaml(`{type: object, properties: {status: {type: string, enum: [open, pending, closed]},
    assignee: {type: string, description: Who to assign it to. Omit to leave it in
        the queue for triage.}}, required: [status]}
`);
    const schema = value as { properties: { assignee: { type: unknown } }; required: string[] };
    schema.properties.assignee.type = ["string", "null"];
    // A line the file started stays started, the description keeps its lines, and a collection
    // whose entries start no line starts one two columns further in than the collection it is in,
    // as PyYAML indents each it nests: the root at 2, `assignee` inside `properties` at 6.
    expect(stringifyYaml({ ...schema, required: ["status", "assignee"], additionalProperties: false }, [], [], layout)).toBe(
      `{type: object, properties: {status: {type: string, enum: [open, pending, closed]},
    assignee: {type: [string, "null"],
      description: Who to assign it to. Omit to leave it in
        the queue for triage.}}, required: [status, assignee],
  additionalProperties: false}
`,
    );
  });

  it("wraps a sentence a fix added to a plain or quoted scalar wrapped inside a flow collection on the lines the file wrapped it on", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const { layout } = readYaml(`{type: object, properties: {code: {type: string, description: The short code the warehouse
        prints on the label of every parcel it ships., maxLength: 8}, note: {type: string,
      description: 'Anything the courier should know, such as a gate code or a safe
        place to leave it.', minLength: 1}}, required: [code, note], additionalProperties: false}
`);
    const value = {
      type: "object",
      properties: {
        code: { type: "string", description: "The short code the warehouse prints on the label of every parcel it ships. Must be at most 8 characters long." },
        note: { type: "string", description: "Anything the courier should know, such as a gate code or a safe place to leave it. Must be at least 1 character long." },
      },
      required: ["code", "note"],
      additionalProperties: false,
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {code: {type: string, description: The short code the warehouse
        prints on the label of every parcel it ships. Must be at most 8 characters long.},
    note: {type: string,
      description: 'Anything the courier should know, such as a gate code or a safe
        place to leave it. Must be at least 1 character long.'}}, required: [code, note],
  additionalProperties: false}
`);
  });

  it("wraps a plain scalar wrapped inside a flow collection afresh, double-quoted, once a fix adds a comma to it, where the file wrapped it", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const { layout } = readYaml(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      format: uri, description: The address of the page the user wants to keep as
        it appears in the address bar of the browser.}}, required: [title, url], additionalProperties: false}
`);
    const value = {
      type: "object",
      properties: {
        title: { type: "string", description: "The title of the page as the user would read it in a list of saved links." },
        url: {
          type: "string",
          description:
            "The address of the page the user wants to keep as it appears in the address bar of the browser. Must be an absolute URI, such as https://example.com/a.",
        },
      },
      required: ["title", "url"],
      additionalProperties: false,
    };
    // A comma ends a plain scalar inside a flow collection, so the description is quoted, and its
    // words fill each line up to column 81, where the file's longest line of it ended, rather than
    // all going on one line of 175. Its lines below the first start where the file started them.
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      description: "The address of the page the user wants to keep as it appears
        in the address bar of the browser. Must be an absolute URI, such as
        https://example.com/a."}}, required: [title, url], additionalProperties: false}
`);
  });

  it("wraps a sentence a fix added to a scalar wrapped inside a flow collection where the file wrapped it, once the fix drops an entry before it", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const { layout } = readYaml(`{type: object, properties: {code: {type: string, maxLength: 8, description: The short
        code the warehouse prints on the label of every parcel it ships out.}, note: {
      type: string, minLength: 1, description: 'Anything the courier should know,
        such as a gate code or a safe place to leave it.'}}, required: [code, note],
  additionalProperties: false}
`);
    const value = {
      type: "object",
      properties: {
        code: { type: "string", description: "The short code the warehouse prints on the label of every parcel it ships out. Must be at most 8 characters long." },
        note: { type: "string", description: "Anything the courier should know, such as a gate code or a safe place to leave it. Must be at least 1 character long." },
      },
      required: ["code", "note"],
      additionalProperties: false,
    };
    // Each description starts further left once the length before it is gone, so its first line is
    // shorter than the file wrote it, and the sentence still fills its lines up to the column that
    // line ended at, 85 and 81, rather than up to where the shortened line now ends.
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {code: {type: string, description: The short
        code the warehouse prints on the label of every parcel it ships out. Must be
        at most 8 characters long.}, note: {
      type: string, description: 'Anything the courier should know,
        such as a gate code or a safe place to leave it. Must be at least 1
        character long.'}}, required: [code, note],
  additionalProperties: false}
`);
  });

  it("quotes a string holding a '?' inside a flow collection, which PyYAML ends a plain scalar at", () => {
    // What yaml.safe_dump(schema, default_flow_style=None, sort_keys=False) writes: PyYAML quotes
    // the description, and `yaml.safe_load` fails on `{..., description: Is it urgent?}`.
    const { value, layout } = readYaml("type: object\nproperties:\n  urgent: {type: boolean, description: 'Is it urgent?'}\n");
    expect(stringifyYaml({ ...(value as object), additionalProperties: false }, [], [], layout)).toBe(
      "type: object\nproperties:\n  urgent: {type: boolean, description: 'Is it urgent?'}\nadditionalProperties: false\n",
    );
    // A key holding one, and a '?' in block context, which ends nothing there.
    expect(stringifyYaml({ items: { "why?": "yes or no?" }, description: "Is it urgent?" }, [], [], readYaml("items: {a: b}\n").layout)).toBe(
      'items: {"why?": "yes or no?"}\ndescription: Is it urgent?\n',
    );
  });

  it("single-quotes a key or string the file single-quoted, where a plain scalar would not read as it", () => {
    // What yaml.safe_dump(schema, sort_keys=False) writes, which used to come back with every one
    // of those quotes doubled, so a rewrite changed the lines no fix touched.
    const text = `type: object
properties:
  'on':
    type: boolean
  home:
    $ref: '#/$defs/addr'
  since:
    type: string
    description: '2026-01-01'
  name:
    type: string
    description: 'Customer''s name: as on the card.'
required:
- 'on'
- home
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml({ ...(value as object), additionalProperties: false }, [], [], layout)).toBe(`${text}additionalProperties: false\n`);
    // And the keys and strings of flow collections.
    const flow = "properties: {'on': {type: boolean}, home: {$ref: '#/$defs/addr'}}\nrequired: ['on', home]\n";
    expect(stringifyYaml({ ...(parseYaml(flow) as object), additionalProperties: false }, [], [], readYaml(flow).layout)).toBe(
      `${flow}additionalProperties: false\n`,
    );
  });

  it("quotes a key or string the file did not hold as the file quotes its own", () => {
    // What yaml.safe_dump(schema, sort_keys=False) writes, and what the fix for openai/all-required
    // makes of it, which is what yaml.safe_dump writes for the fixed schema, line for line: the
    // `null` added to two types and the `on` added to `required` used to come back double-quoted.
    const { layout } = readYaml(`type: object
properties:
  'on':
    type: boolean
  size:
    type: string
    enum:
    - small
    - large
required:
- size
`);
    expect(layout.preferredQuote).toBe("'");
    const value = {
      type: "object",
      properties: { on: { type: ["boolean", "null"] }, size: { type: ["string", "null"], enum: ["small", "large", null] } },
      required: ["size", "on"],
      additionalProperties: false,
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`type: object
properties:
  'on':
    type:
    - boolean
    - 'null'
  size:
    type:
    - string
    - 'null'
    enum:
    - small
    - large
    - null
required:
- size
- 'on'
additionalProperties: false
`);
    // In flow style, and a key, as well.
    expect(stringifyYaml({ type: ["integer", "null"], items: { "x: y": "on" } }, [], [], { preferredQuote: "'" })).toBe(
      "type: [integer, 'null']\nitems:\n  'x: y': 'on'\n",
    );
  });

  it("quotes a string the file did not hold between double quotes where single ones cannot hold it, or the file quotes its own that way", () => {
    // A single-quoted scalar has no escape for a tab.
    expect(stringifyYaml({ a: "on\toff" }, [], [], { preferredQuote: "'" })).toBe('a: "on\\toff"\n');
    // What a JSON document saved as YAML quotes every string with.
    const { layout } = readYaml('{"properties": {"on": {"type": "boolean"}}}\n');
    expect(stringifyYaml({ properties: { on: { type: ["boolean", "null"] } }, required: ["on"] }, [], [], layout)).toBe(
      '{"properties": {"on": {"type": ["boolean", "null"]}}, "required": ["on"]}\n',
    );
    // A string the file double-quoted stays that way in a file that prefers single quotes.
    const mixed = readYaml("a: 'x: y'\nb: 'x: z'\nc: \"x: w\"\n").layout;
    expect(stringifyYaml({ a: "x: y", b: "x: z", c: "x: w", d: "x: v" }, [], [], mixed)).toBe("a: 'x: y'\nb: 'x: z'\nc: \"x: w\"\nd: 'x: v'\n");
  });

  it("double-quotes a string the file single-quoted where single quotes cannot hold it, and keeps them where it no longer needs them", () => {
    const { layout } = readYaml("description: 'a: b'\ntitle: 'yes'\nnote: \"c: d\"\n");
    // A single-quoted scalar has no escapes for a tab, a string a plain scalar would read as
    // keeps the quotes the file wrote it in, and one the file double-quoted stays double-quoted.
    expect(stringifyYaml({ description: "a: b\tc", title: "yes please", note: "c: d" }, [], [], layout)).toBe(
      'description: "a: b\\tc"\ntitle: \'yes please\'\nnote: "c: d"\n',
    );
  });

  it("keeps the quotes of a key or string the file quoted where a plain scalar would read the same", () => {
    // What an author who quotes some strings writes, and Prettier keeps as written: a fix that
    // adds an entry used to take the quotes off every one of them, which no plain scalar needs.
    const text = `"type": object
properties:
  title:
    type: 'string'
    description: "The title of the ticket"
  body:
    type: string
    description: "First line.\\nSecond line."
  tags: {type: array, items: {"type": "string"}, description: 'Labels, such as bug'}
required: ["title", body]
`;
    const { value, layout } = readYaml(text);
    // A string the file quoted over two lines stays quoted rather than become a literal block.
    expect(stringifyYaml({ ...(value as object), additionalProperties: false }, [], [], layout)).toBe(`${text}additionalProperties: false\n`);
  });

  it("wraps a string the file quoted on one line inside a wrapped flow collection afresh in its quotes, where a plain scalar would read the same", () => {
    const { layout } = readYaml(`{type: object, properties: {link: {type: string, maxLength: 200,
      description: "The page to keep."}}, required: [link]}
`);
    // What the fix for openai/undocumented-keyword makes of it: no maxLength, and a longer description.
    const value = {
      type: "object",
      properties: { link: { type: "string", description: "The page to keep. Must be at most 200 characters long." } },
      required: ["link"],
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {link: {type: string,
      description: "The page to keep. Must be at most 200
        characters long."}}, required: [link]}
`);
  });

  it("quotes the keys or the strings a fix adds in a file that quotes every one of its kind, and leaves the rest plain", () => {
    // Every string quoted, and no key.
    const strings = readYaml('type: "object"\nproperties:\n  size: {type: "integer"}\n').layout;
    const sized = { type: "object", properties: { size: { type: ["integer", "null"] } }, required: ["size"], additionalProperties: false };
    expect(stringifyYaml(sized, [], [], strings)).toBe(
      'type: "object"\nproperties:\n  size: {type: ["integer", "null"]}\nrequired: ["size"]\nadditionalProperties: false\n',
    );
    // Every key quoted, and not every string, in the quote the file prefers.
    const keys = readYaml("'type': object\n'properties':\n  'size': {'type': integer}\n").layout;
    expect(stringifyYaml(sized, [], [], keys)).toBe(
      "'type': object\n'properties':\n  'size': {'type': [integer, 'null']}\n'required': [size]\n'additionalProperties': false\n",
    );
  });

  it("wraps a string the file single-quoted on one line inside a wrapped flow collection afresh in single quotes", () => {
    const { layout } = readYaml(`{type: object, properties: {link: {type: string, format: uri,
      description: 'Link: the page to keep.'}}, required: [link]}
`);
    // What the fix for openai/unsupported-format makes of it: no format, and a longer description.
    const value = {
      type: "object",
      properties: { link: { type: "string", description: "Link: the page to keep. Must be an absolute URI, such as https://example.com/a." } },
      required: ["link"],
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {link: {type: string,
      description: 'Link: the page to keep. Must be an absolute
        URI, such as https://example.com/a.'}}, required: [link]}
`);
  });

  it("wraps a plain scalar holding a '?' that a file wrapped inside a flow collection afresh, double-quoted", () => {
    // YAML 1.2 reads the '?' as a character, so this reader does, but PyYAML refuses the file.
    const { value, layout } = readYaml("{type: string, description: Is the ticket\n    urgent? Say so here., maxLength: 80}\n");
    const { maxLength: _, ...rest } = value as { description: string; maxLength: number };
    const fixed = { ...rest, description: `${rest.description} Must be at most 80 characters long.` };
    // Within column 41, where the file's first line of it ended, the quote taking a column of its own.
    expect(stringifyYaml(fixed, [], [], layout)).toBe('{type: string, description: "Is the\n    ticket urgent? Say so here. Must be\n    at most 80 characters long."}\n');
  });

  // The layout the CLI passes once openai/root-object has moved what a flow collection holds deeper,
  // where the lines the file wrapped its strings on no longer fit.
  const refilled = (layout: ReturnType<typeof readYaml>["layout"]) => ({ ...layout, folds: layout.folds.map((fold) => ({ ...fold, lines: [] })) });
  const assigned = `{type: object, properties: {note: {type: string, description: 'Anything the courier
        should know, such as a gate code.'}, owner: {type: string, description: Who the
        ticket is assigned to}}}
`;

  it("wraps a string inside a flow collection afresh, in its quotes, where the layout gives no lines for it", () => {
    const { value, layout } = readYaml(assigned);
    const schema = value as { properties: Record<"note" | "owner", { description: string }> };
    schema.properties.note.description = "Anything the courier should know, such as a gate code or the customer's own words for where to leave it.";
    schema.properties.owner.description = "Who the ticket is assigned to once triage has looked at it and agreed on a team";
    // Each fills its lines up to the file's longest, and goes on two columns further in than the
    // lines of the collection it is in, the root at 2, `properties` at 4, and `note` at 6.
    expect(stringifyYaml(schema, [], [], refilled(layout))).toBe(`{type: object, properties: {note: {type: string, description: 'Anything the courier
        should know, such as a gate code or the customer''s own words for where to
        leave it.'}, owner: {type: string, description: Who the ticket is assigned to
        once triage has looked at it and agreed on a team}}}
`);
    // A double-quoted one keeps its escapes.
    const quoted = readYaml(`{type: string, description: "Anything the courier should know:\\tsuch
    as a gate code."}
`);
    const note = { ...(quoted.value as object), description: "Anything the courier should know:\tsuch as a gate code. Or where to leave it." };
    expect(stringifyYaml(note, [], [], refilled(quoted.layout))).toBe(`{type: string, description: "Anything the courier should know:\\tsuch
    as a gate code. Or where to leave it."}
`);
  });

  it("quotes a plain string it wraps afresh once it holds a comma as the file quotes its own, and breaks no line at a run of spaces", () => {
    const { value, layout } = readYaml(assigned);
    const schema = value as { properties: { owner: { description: string } } };
    schema.properties.owner.description = "Who the ticket is assigned to. An email, such as a@b.c,  or a team name that  triage agreed on";
    // Single-quoted, as the file quotes the description of `note`. A line break reads back as one
    // space, so a run of them stays inside a line.
    expect(stringifyYaml(schema, [], [], refilled(layout))).toBe(`{type: object, properties: {note: {type: string, description: 'Anything the courier
        should know, such as a gate code.'}, owner: {type: string, description: 'Who
        the ticket is assigned to. An email, such as a@b.c,  or a team name
        that  triage agreed on'}}}
`);
  });

  it("starts a new line for a string it wraps afresh whose first word does not fit on the line", () => {
    const { value, layout } = readYaml(assigned);
    const schema = value as { properties: { owner: { description: string } } };
    schema.properties.owner.description = "https://example.com/a/very/long/path/that/does/not/fit/on/the/line/at/all is the page";
    expect(stringifyYaml(schema, [], [], refilled(layout))).toBe(`{type: object, properties: {note: {type: string, description: 'Anything the courier
        should know, such as a gate code.'}, owner: {type: string,
      description: https://example.com/a/very/long/path/that/does/not/fit/on/the/line/at/all
        is the page}}}
`);
  });

  it("wraps a string the file kept on one line inside a flow collection it wrapped at its words, once a fix lengthens it past a line of its own", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const { layout } = readYaml(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      format: uri, description: The address of the page to keep.}}, required: [title,
    url], additionalProperties: false}
`);
    const value = {
      type: "object",
      properties: {
        title: { type: "string", description: "The title of the page as the user would read it in a list of saved links." },
        url: { type: "string", description: "The address of the page to keep. Must be an absolute URI, such as https://example.com/a." },
      },
      required: ["title", "url"],
      additionalProperties: false,
    };
    // On one line, the description carried its line to 112 columns. The file gives no column of its
    // own for it, so its words fill each line up to column 85, where the collection's longest line
    // ends, and go on two columns further in than the lines of the collection it is in.
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, url: {type: string,
      description: "The address of the page to keep. Must be an absolute URI, such as
        https://example.com/a."}}, required: [title,
    url], additionalProperties: false}
`);
  });

  it("wraps a string a fix adds inside a flow collection the file wrapped at its words, within the collection's longest line", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False, width=40) writes.
    const { layout } = readYaml(`{type: object, properties: {email: {type: string,
      format: email}, website: {type: string,
      format: uri}}, required: [email, website],
  additionalProperties: false}
`);
    const value = {
      type: "object",
      properties: {
        email: { type: "string", format: "email" },
        website: { type: "string", description: "Must be an absolute URI, such as https://example.com/a." },
      },
      required: ["email", "website"],
      additionalProperties: false,
    };
    // Within column 48, where PyYAML breaks it too, rather than on one line of 78.
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {email: {type: string,
      format: email}, website: {type: string,
      description: "Must be an absolute URI,
        such as https://example.com/a."}},
  required: [email, website],
  additionalProperties: false}
`);
  });

  it("keeps a string a fix lengthened inside a flow collection the file wrapped on one line while a line of its own holds it", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const { layout } = readYaml(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, code: {type: string,
      maxLength: 8, description: The code.}}, required: [title, code], additionalProperties: false}
`);
    const value = {
      type: "object",
      properties: {
        title: { type: "string", description: "The title of the page as the user would read it in a list of saved links." },
        code: { type: "string", description: "The code. Must be at most 8 characters long." },
      },
      required: ["title", "code"],
      additionalProperties: false,
    };
    expect(stringifyYaml(value, [], [], layout)).toBe(`{type: object, properties: {title: {type: string, description: The title of the page
        as the user would read it in a list of saved links.}, code: {type: string,
      description: The code. Must be at most 8 characters long.}}, required: [title, code],
  additionalProperties: false}
`);
  });

  it("writes a value as it would any other where the sequence the file held there is gone", () => {
    const { layout } = readYaml("type:\n  - string\n  - 'null'\n");
    expect(stringifyYaml({ type: "string" }, [], [], layout)).toBe("type: string\n");
  });

  it("starts a sequence item's first key on the dash's line when that key holds a sequence at its indentation", () => {
    const value = [{ anyOf: [{ type: "string" }, { type: "null" }] }];
    expect(stringifyYaml(value, [], [], { indentSequences: false })).toBe(`- anyOf:
  - type: string
  - type: "null"
`);
  });

  it("refuses a value JSON cannot hold", () => {
    expect(() => stringifyYaml(undefined)).toThrow(TypeError);
  });

  it("writes the comments of a file back where they were", () => {
    const text = `# The schema.
type: object # always
properties: # the fields
  # one field
  tags:
    type: array
    items: [string] # strings
required: [tags]
# The end.
`;
    const { value, attached } = readYaml(text);
    expect(stringifyYaml(value, attached)).toBe(text);
  });

  it("puts a comment after the first line of its entry, and one above the first key of a sequence item above the dash", () => {
    const value = { items: [{ name: "a", schema: { type: "object" } }], description: "one\ntwo" };
    const comments = [
      { line: 1, text: "# above the item", pointer: "/items/0", trailing: false },
      { line: 2, text: "# above its first key", pointer: "/items/0/name", trailing: false },
      { line: 3, text: "# after the dash", pointer: "/items/0", trailing: true },
      { line: 4, text: "# after a key with a block below", pointer: "/items/0/schema", trailing: true },
      { line: 5, text: "# after a block scalar's header", pointer: "/description", trailing: true },
    ];
    expect(stringifyYaml(value, comments)).toBe(`items:
  # above the item
  # above its first key
  - name: a # after the dash
    schema: # after a key with a block below
      type: object
description: |- # after a block scalar's header
  one
  two
`);
  });

  it("keeps a list of scalars in block style when one of its items has a comment", () => {
    const text = "enum:\n  - open # first\n  # the last\n  - closed\ntype: [string, \"null\"]\n";
    const { value, attached } = readYaml(text);
    expect(stringifyYaml(value, attached)).toBe(text);
  });

  it("keeps the empty lines between entries, in their place among the comments above an entry", () => {
    const text = `# The tools.

- name: search
  description: |
    Finds things.

  input_schema:
    type: object

# The second tool.
- name: fetch

  # its schema

  input_schema:
    type: object

# The end.
`;
    const { value, attached, blanks } = readYaml(text);
    expect(stringifyYaml(value, attached, blanks)).toBe(text);
  });

  it("keeps a list of scalars in block style when an empty line separates two of its items", () => {
    const text = "enum:\n  - open\n\n  - closed\n";
    const { value, attached, blanks } = readYaml(text);
    expect(stringifyYaml(value, attached, blanks)).toBe(text);
  });

  it("keeps the comments and the empty lines above a document written as one flow collection above it", () => {
    const text = `# Generated by dump.py.

# The ticket.
{type: object, properties: {title: {type: string}}, required: [title]}
# The end.
`;
    const { value, attached, blanks, layout } = readYaml(text);
    expect(stringifyYaml(value, attached, blanks, layout)).toBe(text);
    // Written in block style, it goes above the first key, and one after the document goes there too.
    expect(stringifyYaml({ type: "string" }, [{ line: 1, text: "# The title.", pointer: "", trailing: true }])).toBe(
      "# The title.\ntype: string\n",
    );
  });

  it("leaves out the empty lines with no entry below them, and refuses one on an entry the value does not hold", () => {
    expect(stringifyYaml({ a: 1 }, [], [{ line: 2, pointer: null }])).toBe("a: 1\n");
    expect(() => stringifyYaml({ a: 1 }, [], [{ line: 1, pointer: "/b" }])).toThrow(
      "1 of the empty lines belong to an entry the value does not hold",
    );
  });

  it("reads every YAML example back with its comments and its empty lines", async () => {
    for (const name of ["agent-tools.yaml"]) {
      const { value, attached, blanks } = readYaml(await readFile(example(name), "utf8"));
      const written = readYaml(stringifyYaml(value, attached, blanks));
      expect(written.blanks.map(({ pointer }) => pointer)).toEqual(blanks.map(({ pointer }) => pointer));
      expect(written.value).toEqual(value);
      expect(written.attached.map(({ text, pointer }) => [text, pointer])).toEqual(attached.map(({ text, pointer }) => [text, pointer]));
    }
  });

  it("writes a folded block scalar back on the lines the file wrapped it on", () => {
    const text = `description: >-
  Find tickets by text, so the agent can point at an existing one
  instead of opening a duplicate. Two words beat one:

    billing refund      good

  The more indented line above keeps its line breaks.
note: |
  Kept as it is.
`;
    const { value, layout } = readYaml(text);
    expect(layout.folds).toEqual([
      {
        pointer: "/description",
        style: ">",
        lines: [
          "Find tickets by text, so the agent can point at an existing one",
          "instead of opening a duplicate. Two words beat one:",
          "",
          "  billing refund      good",
          "",
          "The more indented line above keeps its line breaks.",
        ],
      },
    ]);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("wraps a sentence a fix added to a folded string at the width of the file's longest line", () => {
    const { layout } = readYaml("d: >\n  The number of results to return, counted\n  from the first match.\n");
    const description = "The number of results to return, counted from the first match. Must be at least 1. Must be at most 50.";
    expect(stringifyYaml({ d: description }, [], [], layout)).toBe(`d: >-
  The number of results to return, counted
  from the first match. Must be at least
  1. Must be at most 50.
`);
  });

  it("puts a sentence a fix added to a folded string on its one line when the file did not wrap it", () => {
    const { layout } = readYaml("d: >\n  How many.\n");
    expect(stringifyYaml({ d: "How many. Must be at least 1." }, [], [], layout)).toBe("d: >-\n  How many. Must be at least 1.\n");
  });

  it.each([
    ["a string the fix did not extend", "Something else entirely."],
    ["a string that runs on over lines of its own", "The number of results to return, counted from the first match.\nMust be at least 1."],
  ])("writes %s that a folded block cannot hold as any other string", (_, d) => {
    const { layout } = readYaml("d: >\n  The number of results to return, counted\n  from the first match.\n");
    const written = stringifyYaml({ d }, [], [], layout);
    expect(written).toBe(stringifyYaml({ d }));
    expect(parseYaml(written)).toEqual({ d });
  });

  it("keeps a fold that no longer matches the value out of the way of a value that is not a string", () => {
    const { layout } = readYaml("d: >\n  one\n  two\n");
    expect(stringifyYaml({ d: { type: "string" } }, [], [], layout)).toBe("d:\n  type: string\n");
  });

  it("writes a plain scalar spread over lines back on the lines the file wrapped it on", () => {
    const text = `query:
  description: Words to look for in the title and the body, which
    the server matches case-insensitively.
tags:
- one tag that runs on
  over a second line

  and a paragraph after it
`;
    const { value, layout } = readYaml(text);
    expect(layout.folds).toEqual([
      {
        pointer: "/query/description",
        style: "plain",
        lines: ["Words to look for in the title and the body, which", "the server matches case-insensitively."],
      },
      { pointer: "/tags/0", style: "plain", lines: ["one tag that runs on", "over a second line", "", "and a paragraph after it"] },
    ]);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("wraps a sentence a fix added to a plain scalar spread over lines where the file's longest line ends", () => {
    const { layout } = readYaml("d: The number of results to return, counted\n  from the first match.\n");
    const description = "The number of results to return, counted from the first match. Must be at least 1. Must be at most 50.";
    expect(stringifyYaml({ d: description }, [], [], layout)).toBe(`d: The number of results to return, counted
  from the first match. Must be at least 1.
  Must be at most 50.
`);
  });

  it("keeps a plain scalar a file wrapped after a first line that reads as a number on the lines it wrapped it on", () => {
    // What yaml.safe_dump(schema, sort_keys=False) writes at width=60 for `rating` and at width=12
    // for `short`: neither string is a number, so PyYAML leaves both plain.
    const text = `rating:
  type: integer
  description: 1 (lowest) to 5 (highest), where 1 is a question
    that can wait and 5 is an outage that cannot.
short:
  description: 1
    (lowest) to
    5 (highest).
`;
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);

    const description = "1 (lowest) to 5 (highest). Must be at least 1.";
    expect(stringifyYaml({ short: { description } }, [], [], layout)).toBe(`short:
  description: 1
    (lowest) to
    5 (highest).
    Must be at
    least 1.
`);
  });

  it("writes a plain scalar the file wrapped that reads as a date once folded on one line, quoted", () => {
    // yaml.safe_load reads the folded "2026-11-27 10:30:00" as a datetime, though neither line is one alone.
    const text = "due:\n  description: 2026-11-27\n    10:30:00\n";
    expect(parseYaml(text)).toEqual({ due: { description: "2026-11-27 10:30:00" } });
    const { value, layout } = readYaml(text);
    expect(stringifyYaml(value, [], [], layout)).toBe(`due:\n  description: "2026-11-27 10:30:00"\n`);
  });

  it.each([
    ["a string the fix did not extend", "Something else entirely."],
    ["a string whose first line would read as an indicator", "- one two"],
  ])("writes %s that the file's lines cannot hold as any other string", (_, d) => {
    const layout = { folds: [{ pointer: "/d", style: "plain" as const, lines: d.startsWith("-") ? ["- one", "two"] : ["one", "two"] }] };
    const written = stringifyYaml({ d }, [], [], layout);
    expect(written).toBe(stringifyYaml({ d }));
    expect(parseYaml(written)).toEqual({ d });
  });

  it("puts a comment after a plain or quoted scalar spread over lines after its last line, where the scalar ends", () => {
    const text = `query:
  description: Words to look for in the title and the body, which
    the server matches case-insensitively. # from the API docs
  examples:
  - one example that runs on
    over a second line # the first
  - "a quoted one that runs
    on as well" # the second
sort:
  anyOf:
  - description: 'The field to sort by, which the server
      reads case-insensitively.' # after the dash
    type: string
  - - title: a sequence in a sequence
        over two lines # after both dashes
`;
    const { value, attached, layout } = readYaml(text);
    expect(attached.map(({ pointer, trailing }) => [pointer, trailing])).toEqual([
      ["/query/description", true],
      ["/query/examples/0", true],
      ["/query/examples/1", true],
      ["/sort/anyOf/0", true],
      ["/sort/anyOf/1", true],
    ]);
    expect(stringifyYaml(value, attached, [], layout)).toBe(text);
  });

  it("puts a comment after the sentence a fix added to a plain scalar spread over lines", () => {
    const { attached, layout } = readYaml("d: The number of results to return, counted\n  from the first match. # the page size\n");
    const description = "The number of results to return, counted from the first match. Must be at least 1. Must be at most 50.";
    expect(stringifyYaml({ d: description }, attached, [], layout)).toBe(`d: The number of results to return, counted
  from the first match. Must be at least 1.
  Must be at most 50. # the page size
`);
  });

  it.each([
    ["spread over lines", [{ pointer: "/d", style: "plain" as const, lines: ["one", 'say "hi'] }], 'd: one\n  say "hi\n'],
    ["on one line", [], 'd: one say "hi\n'],
  ])("keeps a comment after a plain scalar %s that holds an unclosed quote", (_, folds, entry) => {
    // A quote in the middle of a plain scalar opens nothing, so the "#" after it starts a comment.
    const d = 'one say "hi';
    const comments = [{ line: 2, text: "# a note", pointer: "/d", trailing: true }];
    const written = stringifyYaml({ d }, comments, [], { folds });
    expect(written).toBe(`${entry.slice(0, -1)} # a note\n`);
    const lines = entry.split("\n").length - 1;
    expect(readYaml(written)).toMatchObject({
      value: { d },
      attached: [{ line: lines, text: "# a note", pointer: "/d", trailing: true }],
    });
  });

  it("writes a quoted scalar spread over lines back on the lines the file wrapped it on, escapes and all", () => {
    const text = `query:
  description: "Words to look for, \\"quoted\\" or\\tnot, which
    the server   matches\\
    case-insensitively.

    A second paragraph."
tags:
- 'one tag that''s
  wrapped'
`;
    const { value, layout } = readYaml(text);
    expect(value).toEqual({
      query: { description: 'Words to look for, "quoted" or\tnot, which the server   matchescase-insensitively.\nA second paragraph.' },
      tags: ["one tag that's wrapped"],
    });
    expect(layout.folds).toEqual([
      {
        pointer: "/query/description",
        style: '"',
        lines: ['"Words to look for, \\"quoted\\" or\\tnot, which', "the server   matches\\", "case-insensitively.", "", 'A second paragraph."'],
      },
      { pointer: "/tags/0", style: "'", lines: ["'one tag that''s", "wrapped'"] },
    ]);
    expect(stringifyYaml(value, [], [], layout)).toBe(text);
  });

  it("leaves a quoted scalar that closes on the line it opens on out of the folds", () => {
    expect(readYaml('d: "one # two" # three\ne: \'x\'\n').layout.folds).toEqual([]);
  });

  it.each([
    ['"', 'd: "The number of results to return, counted\n  from the first match."\n', ' Must be "at least" 1. Must be at most 50.', 'd: "The number of results to return, counted\n  from the first match. Must be \\"at least\\"\n  1. Must be at most 50."\n'],
    ["'", "d: 'The number of results to return, counted\n  from the first match.'\n", " Must be 'at least' 1. Must be at most 50.", "d: 'The number of results to return, counted\n  from the first match. Must be ''at least''\n  1. Must be at most 50.'\n"],
  ])("wraps a sentence a fix added to a %s-quoted scalar before its closing quote, escaped for those quotes", (_, text, sentence, expected) => {
    const { value, layout } = readYaml(text);
    const d = `${(value as { d: string }).d}${sentence}`;
    const written = stringifyYaml({ d }, [], [], layout);
    expect(written).toBe(expected);
    expect(parseYaml(written)).toEqual({ d });
  });

  it.each([
    ['"', "its closing quote on a line of its own", 'd: "The number of results to return, counted\n  from the first match.\n  "\n', 'd: "The number of results to return, counted\n  from the first match. Must be at least 1.\n  Must be at most 50."\n'],
    ["'", "an empty line above its closing quote", "d: 'The number of results to return, counted\n  from the first match.\n\n  '\n", "d: 'The number of results to return, counted\n  from the first match. Must be at least 1.\n  Must be at most 50.'\n"],
    ['"', "spaces before its closing quote", 'd: "The number of results to return, counted\n  from the first match.   "\n', 'd: "The number of results to return, counted\n  from the first match. Must be at least 1.\n  Must be at most 50."\n'],
  ])("puts a sentence a fix added to a %s-quoted scalar with %s before that quote", (_, __, text, expected) => {
    const { value, layout } = readYaml(text);
    // A fix trims the description before it adds its sentence, which takes off the white space it ends in.
    const d = `${(value as { d: string }).d.trim()} Must be at least 1. Must be at most 50.`;
    const written = stringifyYaml({ d }, [], [], layout);
    expect(written).toBe(expected);
    expect(parseYaml(written)).toEqual({ d });
  });

  it("writes a string the file's quoted lines cannot hold as any other string", () => {
    const d = "Something else entirely.";
    const layout = { folds: [{ pointer: "/d", style: '"' as const, lines: ['"one', 'two"'] }] };
    const written = stringifyYaml({ d }, [], [], layout);
    expect(written).toBe(stringifyYaml({ d }));
    expect(parseYaml(written)).toEqual({ d });
  });

  it("puts a comment after the closing quote of a sentence a fix added to a quoted scalar spread over lines", () => {
    const { attached, layout } = readYaml("d: 'The number of results to return, counted\n  from the first match.' # the page size\n");
    const description = "The number of results to return, counted from the first match. Must be at least 1. Must be at most 50.";
    expect(stringifyYaml({ d: description }, attached, [], layout)).toBe(`d: 'The number of results to return, counted
  from the first match. Must be at least 1.
  Must be at most 50.' # the page size
`);
  });

  it("refuses a comment on an entry the value does not hold, or one that is not a comment", () => {
    expect(() => stringifyYaml({ a: 1 }, [{ line: 1, text: "# gone", pointer: "/b", trailing: false }])).toThrow(
      "1 of the comments belong to an entry the value does not hold",
    );
    expect(() => stringifyYaml({ a: 1 }, [{ line: 4, text: "not one", pointer: "/a", trailing: true }])).toThrow(
      'the comment of line 4 is not one line starting with "#"',
    );
  });
});
