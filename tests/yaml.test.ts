import { describe, expect, it } from "vitest";
import { YamlError, parseYaml, readYaml } from "../src/yaml.js";

/** The error a document is refused with, for the assertions on what the reader declines. */
function refusal(text: string): string {
  try {
    parseYaml(text);
  } catch (error) {
    expect(error).toBeInstanceOf(YamlError);
    return (error as YamlError).message;
  }
  throw new Error("expected parseYaml to throw");
}

describe("parseYaml", () => {
  it("reads a schema written as a block mapping", () => {
    expect(
      parseYaml(`type: object
properties:
  title:
    type: string
    minLength: 1
  count:
    type: integer
additionalProperties: false
`),
    ).toEqual({
      type: "object",
      properties: { title: { type: "string", minLength: 1 }, count: { type: "integer" } },
      additionalProperties: false,
    });
  });

  it("reads a sequence indented under its key and one at the key's own indentation", () => {
    expect(parseYaml("required:\n  - title\n  - count\n")).toEqual({ required: ["title", "count"] });
    expect(parseYaml("required:\n- title\n- count\n")).toEqual({ required: ["title", "count"] });
    expect(parseYaml("required:\n- title\n- count\ntype: object\n")).toEqual({
      required: ["title", "count"],
      type: "object",
    });
  });

  it("ends a sequence at its key's own indentation when the mapping's next key follows", () => {
    expect(
      parseYaml(`name: create_ticket
input_schema:
  type: object
  properties:
    title:
      type: string
  required:
  - title
  additionalProperties: false
`),
    ).toEqual({
      name: "create_ticket",
      input_schema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
        additionalProperties: false,
      },
    });
    // Example 8.22 of the YAML 1.2.2 specification, without the tags this reader refuses.
    expect(parseYaml("sequence:\n- entry\n- - nested\nmapping:\n  foo: bar\n")).toEqual({
      sequence: ["entry", ["nested"]],
      mapping: { foo: "bar" },
    });
  });

  it("reads a sequence item with nothing after its dash as null, not as the items below it", () => {
    expect(parseYaml("-\n- a\n")).toEqual([null, "a"]);
    // Example 8.15 of the specification, which opens with an empty item.
    expect(
      parseYaml(`- # Empty
- |
 block node
- - one # Compact
  - two # sequence
- one: two # Compact mapping
`),
    ).toEqual([null, "block node\n", ["one", "two"], { one: "two" }]);
    // A list of tool definitions with one entry left blank: the rest keep their place in it.
    expect(
      parseYaml(`-
- name: search_tickets
  input_schema:
    type: object
`),
    ).toEqual([null, { name: "search_tickets", input_schema: { type: "object" } }]);
    // An item's own block still has to sit past the dash, and there it is the item's value.
    expect(parseYaml("-\n  a: 1\n- b\n")).toEqual([{ a: 1 }, "b"]);
  });

  it("reads a mapping that starts on a sequence item's dash", () => {
    expect(
      parseYaml(`anyOf:
  - type: string
    maxLength: 8
  - type: "null"
`),
    ).toEqual({ anyOf: [{ type: "string", maxLength: 8 }, { type: "null" }] });
  });

  it("reads nested sequences and a sequence of sequences", () => {
    expect(parseYaml("enum:\n  - - 1\n    - 2\n  - []\n")).toEqual({ enum: [[1, 2], []] });
  });

  it("reads flow collections", () => {
    expect(parseYaml('type: [string, "null"]\n')).toEqual({ type: ["string", "null"] });
    expect(parseYaml("items: { type: integer, minimum: 0 }\n")).toEqual({ items: { type: "integer", minimum: 0 } });
    expect(parseYaml("a: []\nb: {}\nc: [[1], { x: [2, 3] }]\n")).toEqual({ a: [], b: {}, c: [[1], { x: [2, 3] }] });
    expect(parseYaml("enum: [a, b,]\n")).toEqual({ enum: ["a", "b"] });
  });

  it("reads a flow collection written below its key", () => {
    expect(parseYaml("type:\n  [string, integer]\n")).toEqual({ type: ["string", "integer"] });
  });

  it("reads a flow collection continued on the lines below it", () => {
    expect(parseYaml('type: [string,\n  "null"]\nminLength: 1\n')).toEqual({ type: ["string", "null"], minLength: 1 });
    // The layout a formatter gives a list too long for its line.
    expect(parseYaml('type:\n  [\n    string,\n    "null",\n  ]\ndescription: x\n')).toEqual({
      type: ["string", "null"],
      description: "x",
    });
    expect(parseYaml("items: { type: string,\n  enum: [a,\n    b] }\n")).toEqual({
      items: { type: "string", enum: ["a", "b"] },
    });
    expect(parseYaml("- [a,\n   b]\n- c\n")).toEqual([["a", "b"], "c"]);
    expect(parseYaml("{ a:\n    b }\n")).toEqual({ a: "b" });
  });

  it("folds a plain scalar continued on the lines below it inside a flow collection", () => {
    expect(parseYaml("a: {b: one\n  two}\n")).toEqual({ a: { b: "one two" } });
    expect(parseYaml("type: [string\n  integer]\n")).toEqual({ type: ["string integer"] });
    // The scalar ends at the comma or the bracket after it, wherever on its last line that is.
    expect(parseYaml("a: {b: one\n  two\n  three, c: d}\n")).toEqual({ a: { b: "one two three", c: "d" } });
    expect(parseYaml("a: [one\n  , two]\n")).toEqual({ a: ["one", "two"] });
    expect(parseYaml("a: [one \n   two  ,three]\n")).toEqual({ a: ["one two", "three"] });
    // A run of line breaks folds to one fewer newline, as it does outside a collection.
    expect(parseYaml("a: {b: one\n\n  two}\n")).toEqual({ a: { b: "one\ntwo" } });
    expect(parseYaml("a: {b: one\n\n\n  two}\n")).toEqual({ a: { b: "one\n\ntwo" } });
    // A document that is one flow mapping clears no indentation at all.
    expect(parseYaml("{a: one\ntwo}\n")).toEqual({ a: "one two" });
    // The scalar runs on past a quoted one that closed on the line it starts on.
    expect(parseYaml('a: {b: "x\n  y", c: one\n  two}\n')).toEqual({ a: { b: "x y", c: "one two" } });
  });

  it("reads what a plain scalar inside a flow collection cannot start with on a line that continues one", () => {
    expect(parseYaml("a: [one\n  - two, three]\n")).toEqual({ a: ["one - two", "three"] });
    expect(parseYaml('a: [one\n  "two"]\n')).toEqual({ a: ['one "two"'] });
    expect(parseYaml("a: [one\n  'two']\n")).toEqual({ a: ["one 'two'"] });
    // A ":" that may not start an entry here, which PyYAML reads on a line that continues one too.
    expect(parseYaml("a: [one\n  *x\n  :y]\n")).toEqual({ a: ["one *x :y"] });
    expect(parseYaml("a: [1\n  2]\n")).toEqual({ a: ["1 2"] });
  });

  it("refuses a plain scalar that starts with ? or : inside a flow collection, which PyYAML reads as a mapping or refuses", () => {
    expect(refusal("enum: [?q=x]\n")).toBe(
      'line 1: the plain scalar "?q=x" starts with "?" inside a flow collection, where YAML 1.2 reads it as text and PyYAML and libyaml as a mapping key; quote it if it is text',
    );
    expect(refusal("enum: [a, :root]\n")).toBe(
      'line 1: the plain scalar ":root" starts with ":" inside a flow collection, where YAML 1.2 reads it as text and PyYAML and libyaml as a mapping value; quote it if it is text',
    );
    // As the value of a flow mapping, and as its key, which PyYAML reads as "q" without the "?".
    expect(refusal("a: {b: ?x}\n")).toContain('line 1: the plain scalar "?x" starts with "?"');
    expect(refusal("a: {b: :x}\n")).toContain('line 1: the plain scalar ":x" starts with ":"');
    expect(refusal("a: {b: 1, ?q: 2}\n")).toContain('line 1: the plain scalar "?q" starts with "?"');
    expect(refusal("a: {:c: 2}\n")).toContain('line 1: the plain scalar ":c" starts with ":"');
    // Nested, and on a line of its own inside a collection spread over lines.
    expect(refusal("a: {type: [?x]}\n")).toContain('line 1: the plain scalar "?x"');
    expect(refusal("enum: [\n    a,\n    ?q=x\n  ]\n")).toContain('line 3: the plain scalar "?q=x" starts with "?"');
    expect(refusal("a: {b: one,\n  :c: 2}\n")).toContain('line 2: the plain scalar ":c" starts with ":"');
    // A "?" or ":" a space follows is an explicit key or a value, refused as it was.
    expect(refusal("enum: [a, ? b]\n")).toContain('line 1: an explicit key ("? ")');
    expect(refusal("enum: [: b]\n")).toContain('line 1: the plain scalar ": b" holds a colon followed by a space');
  });

  it("reads a ? or : that starts a quoted scalar inside a flow collection, or a plain one outside it", () => {
    expect(parseYaml(`enum: ["?q=x", ':root']\nm: {"?q": ":c"}\n`)).toEqual({ enum: ["?q=x", ":root"], m: { "?q": ":c" } });
    expect(parseYaml("a: ?q=x\nb: :root\nc:\n  - ?x\n  - :y\n?d: 1\n")).toEqual({ a: "?q=x", b: ":root", c: ["?x", ":y"], "?d": 1 });
    // A ":" past the start of a plain scalar, and a "-" at its start, which PyYAML reads the same.
    expect(parseYaml("enum: [a:b, -x]\n")).toEqual({ enum: ["a:b", "-x"] });
  });

  it.each([
    [
      "default_flow_style=True",
      `{type: object, description: A support ticket as the customer filed it and the state
    it is in now., properties: {status: {type: string, enum: [open, pending, closed]},
    assignee: {type: string, description: Who to assign it to. Omit to leave it in
        the queue for triage.}}, required: [status]}
`,
    ],
    [
      "default_flow_style=None",
      `type: object
description: A support ticket as the customer filed it and the state it is in now.
properties:
  status:
    type: string
    enum: [open, pending, closed]
  assignee: {type: string, description: Who to assign it to. Omit to leave it in the
      queue for triage.}
required: [status]
`,
    ],
  ])("reads what yaml.safe_dump writes with %s, a description wrapped inside a flow collection included", (_, text) => {
    expect(parseYaml(text)).toEqual({
      type: "object",
      description: "A support ticket as the customer filed it and the state it is in now.",
      properties: {
        status: { type: "string", enum: ["open", "pending", "closed"] },
        assignee: { type: "string", description: "Who to assign it to. Omit to leave it in the queue for triage." },
      },
      required: ["status"],
    });
  });

  it("reads comments and blank lines between the entries of a flow collection", () => {
    expect(parseYaml("enum: [a, # the first\n  # a whole line\n\n  b]\nc: 1\n")).toEqual({ enum: ["a", "b"], c: 1 });
    // A quoted scalar folds on over a line break inside a collection as it does in a block, and
    // what ends the line it closes on may be a comment.
    expect(parseYaml('enum: ["one\n  two", "x" # note\n  , y]\n')).toEqual({ enum: ["one two", "x", "y"] });
  });

  it("reads a JSON document written over several lines as the YAML it also is", () => {
    const json = { type: "object", properties: { tags: { type: "array", items: { type: "string" } } }, required: ["tags"] };
    expect(parseYaml(JSON.stringify(json, null, 2))).toEqual(json);
  });

  it("resolves plain scalars the way the YAML 1.2 core schema does", () => {
    expect(
      parseYaml(`a: null
b: ~
c:
d: true
e: False
f: 42
g: -1.5
h: 1e3
i: 0x1f
j: 0o17
k: on
l: 2026-10-11
m: schemafit
`),
    ).toEqual({
      a: null,
      b: null,
      c: null,
      d: true,
      e: false,
      f: 42,
      g: -1.5,
      h: 1000,
      i: 31,
      j: 15,
      // YAML 1.2 resolves neither "on" nor a date as anything but a string.
      k: "on",
      l: "2026-10-11",
      m: "schemafit",
    });
  });

  it("keeps a quoted scalar a string", () => {
    expect(parseYaml('type: "null"\nconst: "42"\npattern: \'^\\d+$\'\n')).toEqual({
      type: "null",
      const: "42",
      pattern: "^\\d+$",
    });
  });

  it("reads the escapes of a double-quoted scalar", () => {
    expect(parseYaml('a: "tab\\there"\nb: "quote: \\" and backslash: \\\\"\nc: "\\u00e9\\x41"\n')).toEqual({
      a: "tab\there",
      b: 'quote: " and backslash: \\',
      c: "éA",
    });
  });

  it("spells a quote in a single-quoted scalar by doubling it", () => {
    expect(parseYaml("description: 'the user''s name'\n")).toEqual({ description: "the user's name" });
    // The doubled quote leaves the scalar open, so what follows it is still inside the string.
    expect(parseYaml("description: 'don''t # open a duplicate'\n")).toEqual({
      description: "don't # open a duplicate",
    });
    expect(parseYaml("'don''t': 1\n")).toEqual({ "don't": 1 });
  });

  it("folds a quoted scalar continued on the lines below it", () => {
    expect(parseYaml('description: "Words to look for\n  in the title."\ntype: string\n')).toEqual({
      description: "Words to look for in the title.",
      type: "string",
    });
    expect(parseYaml("description: 'the user''s\n  name'\n")).toEqual({ description: "the user's name" });
    // A blank line is a newline, and the white space at either end of a line is not content.
    expect(parseYaml('a: "one   \n\n     two\n\n\n  three"\n')).toEqual({ a: "one\ntwo\n\nthree" });
    // Except just inside the quotes, where it is.
    expect(parseYaml("a: ' one\n  two '\n")).toEqual({ a: " one two " });
    // A line of nothing but the closing quote folds its line break into a space.
    expect(parseYaml('a: "one\n  "\n')).toEqual({ a: "one " });
  });

  it("reads the lines of a quoted scalar as content, not as YAML", () => {
    expect(
      parseYaml('a: "one # not a comment\n  # nor this\n  - nor a sequence: item"\nb: 2\n'),
    ).toEqual({ a: "one # not a comment # nor this - nor a sequence: item", b: 2 });
    expect(parseYaml("a: 'one\n  it''s \"two\"' # a comment\n")).toEqual({ a: 'one it\'s "two"' });
  });

  it("breaks a double-quoted line with an escaped line break, keeping the white space before it", () => {
    expect(parseYaml('a: "abc\\\n  def"\n')).toEqual({ a: "abcdef" });
    expect(parseYaml('a: "or \\t \\\n  \\ \tend"\n')).toEqual({ a: "or \t  \tend" });
    expect(parseYaml('a: "one\\\n\n  two"\n')).toEqual({ a: "one\ntwo" });
    // An escape at the end of a line is content, so the space it spells is not trailing white space.
    expect(parseYaml('a: "one\\t\n  two"\n')).toEqual({ a: "one\t two" });
    expect(parseYaml('a: "one\\ \n  two"\n')).toEqual({ a: "one  two" });
  });

  it("folds a quoted scalar in a sequence item, below its key, and as a whole document", () => {
    expect(parseYaml('enum:\n  - "first\n    choice"\n  - second\n')).toEqual({ enum: ["first choice", "second"] });
    expect(parseYaml("a:\n  'one\n  two'\n")).toEqual({ a: "one two" });
    expect(parseYaml('- name: "a\n    b"\n  type: string\n')).toEqual([{ name: "a b", type: "string" }]);
    expect(parseYaml('"one\ntwo"\n')).toBe("one two");
  });

  it("strips comments and blank lines, and keeps a # that is part of a scalar", () => {
    expect(
      parseYaml(`# the schema
type: object   # a comment

properties:
  # nothing here yet
  tag:
    pattern: "^#[0-9a-f]{6}$"
    description: the user's colour # a comment after an apostrophe
`),
    ).toEqual({
      type: "object",
      properties: { tag: { pattern: "^#[0-9a-f]{6}$", description: "the user's colour" } },
    });
  });

  it("reads a quote inside a plain scalar as a character, so a # after it still starts a comment", () => {
    expect(parseYaml('description: say "hi # a note\n')).toEqual({ description: 'say "hi' });
    expect(parseYaml("description: it's 'quoted # a note\n")).toEqual({ description: "it's 'quoted" });
    // Outside a flow collection a comma or a bracket is a character of the scalar too.
    expect(parseYaml('description: one, "two # a note\n')).toEqual({ description: 'one, "two' });
    expect(parseYaml('description: see [the "docs # a note\n')).toEqual({ description: 'see [the "docs' });
    expect(parseYaml('- say "hi # a note\n- - say "hi # a note\n')).toEqual(['say "hi', ['say "hi']]);
    expect(parseYaml('say "hi: there # a note\n')).toEqual({ 'say "hi': "there" });
    // A node starts after a sequence item's dash, so a quote there opens a quoted scalar.
    expect(parseYaml("- \"a # b\" # c\n- - 'd # e' # f\n")).toEqual(["a # b", ["d # e"]]);
  });

  it("reads a quote on a line that continues a plain scalar as a character, from the line's first one", () => {
    expect(parseYaml('description: say\n  it "loud # a note\n')).toEqual({ description: 'say it "loud' });
    expect(parseYaml('description: say\n  "loud # a note\nb: 1\n')).toEqual({ description: 'say "loud', b: 1 });
    expect(parseYaml("description: say\n  'loud # a note\n")).toEqual({ description: "say 'loud" });
    // A quote that opens nothing closes nothing either.
    expect(parseYaml('description: say "hi\n  there" # a note\n')).toEqual({ description: 'say "hi there"' });
  });

  it("reads a quote after a comma on a line that continues a flow collection as the start of a quoted scalar", () => {
    expect(parseYaml('enum: [a,\n  b, "c # d"]\n')).toEqual({ enum: ["a", "b", "c # d"] });
    expect(parseYaml("enum: [a,\n  b, 'c # d'] # e\n")).toEqual({ enum: ["a", "b", "c # d"] });
    // JSON lets the value follow its key's colon with no space, and so does a flow mapping.
    expect(parseYaml('items: {"a":"b # c",\n  "d":"e # f"}\n')).toEqual({ items: { a: "b # c", d: "e # f" } });
    expect(parseYaml('items: {type: string,\n  enum: [a, "b # c"]} # d\n')).toEqual({
      items: { type: "string", enum: ["a", "b # c"] },
    });
  });

  it("reads a literal block scalar", () => {
    expect(parseYaml("description: |\n  One.\n  Two.\n")).toEqual({ description: "One.\nTwo.\n" });
    expect(parseYaml("description: |-\n  One.\n  Two.\n")).toEqual({ description: "One.\nTwo." });
    expect(parseYaml("a: |\n  one\n\n  two\nb: 1\n")).toEqual({ a: "one\n\ntwo\n", b: 1 });
  });

  it("folds a folded block scalar", () => {
    expect(parseYaml("description: >\n  One line\n  continued.\n\n  A second.\n")).toEqual({
      description: "One line continued.\nA second.\n",
    });
    expect(parseYaml("description: >-\n  One line\n  continued.\n")).toEqual({ description: "One line continued." });
  });

  it("keeps the more indented lines of a folded block scalar as their own lines", () => {
    // YAML 1.2 section 8.1.3: folding does not apply to the line breaks around a line that
    // still begins with a space once the block's indentation is off.
    expect(parseYaml("d: >\n  one\n    two\n  three\n")).toEqual({ d: "one\n  two\nthree\n" });
    expect(parseYaml("d: >\n  a\n    b\n    c\n  d\n")).toEqual({ d: "a\n  b\n  c\nd\n" });
    expect(parseYaml("d: >-\n  a\n    b\n  c\n")).toEqual({ d: "a\n  b\nc" });
    // A blank line beside a more indented one adds its break to the one the line already keeps.
    expect(parseYaml("d: >\n  a\n    b\n\n    c\n")).toEqual({ d: "a\n  b\n\n  c\n" });
    expect(parseYaml("d: >\n  a\n    b\n\n  c\n")).toEqual({ d: "a\n  b\n\nc\n" });
    expect(parseYaml("d: >\n  a\n    b\n\n\n    c\n")).toEqual({ d: "a\n  b\n\n\n  c\n" });
    // A line of nothing but spaces is a more indented line where it has some past the block's
    // indentation, and an empty one where it does not.
    expect(parseYaml("d: >\n  a\n     \n  b\n")).toEqual({ d: "a\n   \nb\n" });
    expect(parseYaml("d: >\n  a\n  \n  b\n")).toEqual({ d: "a\nb\n" });
    // Clip keeps the trailing newline after a more indented last line, and strip takes it off.
    expect(parseYaml("d: >\n  a\n    b\n")).toEqual({ d: "a\n  b\n" });
    expect(parseYaml("d: >\n  a\n     \n")).toEqual({ d: "a\n   \n" });
    // The whole of YAML 1.2's own folded-scalar example, section 8.1.3.
    expect(parseYaml("d: >\n folded\n line\n\n next\n line\n   * bullet\n\n   * list\n   * lines\n\n last\n line\n")).toEqual({
      d: "folded line\nnext line\n  * bullet\n\n  * list\n  * lines\n\nlast line\n",
    });
  });

  it("folds a plain scalar continued on the lines below it", () => {
    expect(parseYaml("description: a name that is\n  long enough to wrap\n")).toEqual({
      description: "a name that is long enough to wrap",
    });
    // The continuation clears the block the scalar sits in, so it folds at the key's own
    // indentation and at any depth past it, and gives up the indentation either way.
    expect(parseYaml("description:\n  a name that is\n  long enough to wrap\n")).toEqual({
      description: "a name that is long enough to wrap",
    });
    expect(parseYaml("description: a name\n      that wrapped\n")).toEqual({ description: "a name that wrapped" });
    expect(parseYaml("description: a name\n two\n")).toEqual({ description: "a name two" });
    // A run of line breaks folds to one fewer newline, the way ">" folds one.
    expect(parseYaml("a: one\n\n  two\n")).toEqual({ a: "one\ntwo" });
    expect(parseYaml("a: one\n\n\n  two\n")).toEqual({ a: "one\n\ntwo" });
    expect(parseYaml("a: one\n\n  two\n\n  three\n")).toEqual({ a: "one\ntwo\nthree" });
    // A line of nothing but spaces is an empty line here, unlike inside a block scalar, where
    // what it holds past the block's indentation is content.
    expect(parseYaml("a: one\n   \n  two\n")).toEqual({ a: "one\ntwo" });
    expect(parseYaml("a: one   \n  two   \n")).toEqual({ a: "one two" });
  });

  it("folds a plain scalar wherever one is written, and ends it where the block does", () => {
    expect(parseYaml("- a long\n  sentence\n")).toEqual(["a long sentence"]);
    expect(parseYaml("- one\n    two\n")).toEqual(["one two"]);
    expect(parseYaml("-\n  foo\n  bar\n")).toEqual(["foo bar"]);
    expect(parseYaml("- a: one\n    two\n")).toEqual([{ a: "one two" }]);
    expect(parseYaml("a:\n  - one\n    two\n  - three\n")).toEqual({ a: ["one two", "three"] });
    expect(parseYaml("hello\nworld\n")).toBe("hello world");
    // The next key of the mapping ends the scalar, and so does the blank line before it.
    expect(parseYaml("a: one\n  two\nb: 3\n")).toEqual({ a: "one two", b: 3 });
    expect(parseYaml("a: one\n  two\n\nb: 3\n")).toEqual({ a: "one two", b: 3 });
    expect(parseYaml("a:\n  b: one\n    two\nc: 3\n")).toEqual({ a: { b: "one two" }, c: 3 });
    expect(parseYaml("a: one\n  two\n...\n")).toEqual({ a: "one two" });
  });

  it("reads a folded plain scalar as the one string it is", () => {
    // Folding leaves a space in the scalar, so what the core schema would have resolved a line
    // of it to on its own is beside the point: the whole scalar is one string.
    expect(parseYaml("a: 1\n  2\n")).toEqual({ a: "1 2" });
    expect(parseYaml("a: true\n  enough\n")).toEqual({ a: "true enough" });
    expect(parseYaml("a: ~\n  tail\n")).toEqual({ a: "~ tail" });
    // Only the first character of the whole scalar is read as an indicator, so a continuation
    // line holds what a plain scalar cannot start with, a dash included.
    expect(parseYaml("a: the\n  *important* part\n")).toEqual({ a: "the *important* part" });
    expect(parseYaml("a: see\n  [the docs]\n")).toEqual({ a: "see [the docs]" });
    expect(parseYaml("description: things\n  - one\n  - two\n")).toEqual({ description: "things - one - two" });
    expect(parseYaml("- foo\n  - bar\n")).toEqual(["foo - bar"]);
  });

  it("ends a folded plain scalar at a comment, and keeps one that follows it", () => {
    expect(parseYaml("a: one\n  two # the comment ends a scalar that was ending anyway\n")).toEqual({ a: "one two" });
    expect(parseYaml("a: [one\n  two # here too\n  , three # and here\n  ]\n")).toEqual({ a: ["one two", "three"] });
    expect(parseYaml("a: one\n  two\n  # a comment below the scalar\nb: 3\n")).toEqual({ a: "one two", b: 3 });
    expect(parseYaml("a: one\n# at the mapping's own indentation\nb: 3\n")).toEqual({ a: "one", b: 3 });
  });

  it("reads a block scalar whose header gives its indentation", () => {
    // YAML 1.2 section 8.1.1.1, Examples 8.1 and 8.2: the indicator is added to the column of
    // the dash or the key, and what a line holds past that is content, leading spaces included.
    expect(parseYaml("- |1\n  explicit\n")).toEqual([" explicit\n"]);
    expect(parseYaml("- >1 # a comment after the header\n  folded\n")).toEqual([" folded\n"]);
    expect(parseYaml("- >1-\n  strip\n")).toEqual([" strip"]);
    expect(parseYaml("d: |-2\n    x\n")).toEqual({ d: "  x" });
    // The first line of content is the one auto-detection would have taken the indentation from.
    expect(parseYaml("d: |2\n    indented\n  next\n")).toEqual({ d: "  indented\nnext\n" });
    expect(parseYaml("a:\n  b: >2\n      example\n    prose\n    folds\nc: 1\n")).toEqual({
      a: { b: "  example\nprose folds\n" },
      c: 1,
    });
    expect(parseYaml("- k: |2\n      x\n")).toEqual([{ k: "  x\n" }]);
    // A leading blank line is no longer ambiguous once the indentation is given, so the spaces
    // it holds past it are content.
    expect(parseYaml("d: |1\n   \n  x\n")).toEqual({ d: "  \n x\n" });
    // Without content, the indicator changes nothing.
    expect(parseYaml("d: |2\ne: 1\n")).toEqual({ d: "", e: 1 });
  });

  it("keeps what a block scalar's line holds past the block's indentation, spaces included", () => {
    expect(parseYaml("d: |\n  a\n   \n")).toEqual({ d: "a\n \n" });
    expect(parseYaml("d: |-\n  a\n   \n")).toEqual({ d: "a\n " });
    expect(parseYaml("d: |\n  a\n  \n  b\n")).toEqual({ d: "a\n\nb\n" });
    expect(parseYaml("d: |\n   \n")).toEqual({ d: "" });
  });

  it("reads a comment-shaped line inside a block scalar as the content it is", () => {
    expect(parseYaml("description: |\n  # Usage\n  Open a ticket.\n")).toEqual({
      description: "# Usage\nOpen a ticket.\n",
    });
    expect(parseYaml("description: >-\n  # not a comment\n  continued.\n")).toEqual({
      description: "# not a comment continued.",
    });
    expect(parseYaml("a: |\n  one\n  # in the middle\n  two\nb: 1\n")).toEqual({
      a: "one\n# in the middle\ntwo\n",
      b: 1,
    });
    expect(parseYaml("d: |\n  # a\n  # b\n")).toEqual({ d: "# a\n# b\n" });
  });

  it("ends a block scalar at a comment line written at the key's own indentation", () => {
    expect(
      parseYaml(`- name: create_ticket
  description: |
    # Usage
    Open a support ticket for the customer.
  # the schema below is generated from the Pydantic model
  input_schema:
    type: object
`),
    ).toEqual([
      {
        name: "create_ticket",
        description: "# Usage\nOpen a support ticket for the customer.\n",
        input_schema: { type: "object" },
      },
    ]);
  });

  it("reads an empty document as nothing at all", () => {
    expect(parseYaml("")).toBeNull();
    expect(parseYaml("# just a comment\n")).toBeNull();
  });

  it("reads a document marker and a bare scalar document", () => {
    expect(parseYaml("---\ntype: object\n")).toEqual({ type: "object" });
    expect(parseYaml("---\ntype: object\n...\n")).toEqual({ type: "object" });
    expect(parseYaml("true\n")).toBe(true);
    expect(parseYaml("---\n- a\n- b\n")).toEqual(["a", "b"]);
  });

  it("reads \\r\\n line endings", () => {
    expect(parseYaml("type: object\r\nrequired:\r\n  - a\r\n")).toEqual({ type: "object", required: ["a"] });
  });

  it("refuses what it cannot read, naming the line and the construct", () => {
    expect(refusal("a: &anchor 1\nb: *anchor\n")).toBe(
      'line 1: an anchor ("&name") is not supported; write it out by hand, or convert the file to JSON',
    );
    expect(refusal("a: 1\nb: *anchor\n")).toContain('line 2: an alias ("*name")');
    expect(refusal("a: !!str 1\n")).toContain('line 1: a tag ("!...")');
    expect(refusal("base: &b { a: 1 }\nchild:\n  <<: *b\n")).toContain("line 1: an anchor");
    expect(refusal("%YAML 1.2\n---\na: 1\n")).toContain('line 1: a directive ("%...")');
    expect(refusal("a: 1\n---\nb: 2\n")).toBe("line 2: a second YAML document; schemafit reads one document per file");
    expect(refusal("a:\n\t- 1\n")).toBe("line 2: a tab in the indentation; YAML indents with spaces only");
    expect(refusal("a: 1\na: 2\n")).toBe('line 2: duplicate key "a"');
    expect(refusal("{ a: 1, a: 2 }\n")).toBe('line 1: duplicate key "a"');
    expect(refusal("1: a\n")).toBe('line 1: the key "1" is not a string; quote it to use it as a property name');
    expect(refusal("a: .inf\n")).toBe('line 1: ".inf" has no JSON equivalent; JSON has neither infinity nor NaN');
    expect(refusal("a: one\n  two: three\n")).toBe(
      'line 2: the plain scalar "two: three" holds a colon followed by a space; quote it if it is text, or put the nested mapping on its own indented line',
    );
    expect(refusal("a: one\n  two:\n")).toContain('line 2: the plain scalar "two:" holds a colon followed by a space');
    expect(refusal("a:\n  one\n  b: two\n")).toContain('line 3: the plain scalar "b: two" holds a colon');
    expect(refusal("a: one\n  # note\n  two\n")).toBe(
      'line 2: a comment inside a plain scalar spread over lines; YAML folds no comment into a scalar, so move the comment above the scalar, or write the scalar as a block scalar ("|" for the lines as they are, ">" to fold them into one)',
    );
    expect(refusal("a: one # note\n  two\n")).toContain("line 1: a comment inside a plain scalar spread over lines");
    expect(refusal("a: one\n  two # note\n  three\n")).toContain(
      "line 2: a comment inside a plain scalar spread over lines",
    );
    expect(refusal("a: 'one'\n  two\n")).toBe(
      'line 2: "two" is indented under a quoted scalar that already ended at its closing quote; move the text inside the quotes, or indent the line less',
    );
    expect(refusal('a: "one"\n  two\n')).toContain('line 2: "two" is indented under a quoted scalar that already ended');
    expect(refusal('a: "one\n  two"\n  three\n')).toContain('line 3: "three" is indented under a quoted scalar');
    expect(refusal('a: "one # note\nb: two\n')).toBe(
      "line 2: a line inside the quoted scalar opened on line 1 indented less than the scalar's block; close the \" on the line it belongs to, or indent this line further",
    );
    expect(refusal('"a\n  b": 1\n')).toBe(
      "line 2: a quoted key spread over lines, from line 1; YAML holds an implicit key to a single line, so write the key on one",
    );
    expect(refusal('a: "one\n  two" three\n')).toBe('line 2: unexpected "three" after the value');
    expect(refusal('"one\n---\ntwo"\n')).toContain("line 2: a line inside the quoted scalar opened on line 1");
    expect(refusal('a: "one\n\n  two\n')).toBe('line 1: a string with no closing "');
    expect(refusal("a: 'one\n  two\n")).toBe("line 1: a string with no closing '");
    expect(refusal('a: "one\n  \\q"\n')).toBe('line 2: unsupported escape "\\q" in a double-quoted string');
    expect(refusal("type: [string,\n")).toBe('line 1: a flow collection with no closing "]"');
    expect(refusal("a: { b: [1,\n    2]\n")).toBe('line 1: a flow collection with no closing "}"');
    expect(refusal("type: [string,\nb: 1\n")).toBe(
      "line 2: a line inside the flow collection opened on line 1 indented less than the collection's block; close the collection on the line it belongs to, or indent this line further",
    );
    expect(refusal("type: [string,\n]\n")).toBe(
      'line 2: the closing "]" of the flow collection opened on line 1 is not indented further than the block the collection sits in, which YAML asks of every line of it; indent it further',
    );
    expect(refusal("a:\n  b: {\n    c: 1\n  }\n")).toContain('line 4: the closing "}" of the flow collection opened on line 2');
    expect(refusal("[a,\n---\nb]\n")).toBe(
      "line 2: a document marker inside the flow collection opened on line 1; close the collection above it",
    );
    expect(refusal('type: ["string"\n  integer]\n')).toBe(
      'line 2: expected "," or "]" in a flow collection, found "integer]" on the line below the entry before it; put a comma after the entry above if they are two',
    );
    expect(refusal("a: [one\n  [two]]\n")).toContain('line 2: expected "," or "]" in a flow collection, found "[two]]" on the line below');
    expect(refusal("a: { b: [one]\n  two }\n")).toContain('line 2: expected "," or "}" in a flow collection, found "two }" on the line below');
    expect(refusal("a: {b: one\n  c: d}\n")).toBe(
      'line 2: the plain scalar from line 1 runs on to this line inside a flow collection, and "c: d" holds a colon followed by a space; put a comma after the entry above if this line starts an entry of its own, or quote the scalar if it is text',
    );
    expect(refusal("a: [one\n  two\n  three:]\n")).toContain('line 3: the plain scalar from line 1 runs on to this line');
    expect(refusal("a: [one # note\n  two]\n")).toBe(
      "line 1: a comment inside a plain scalar spread over lines of a flow collection; YAML folds no comment into a scalar, so move the comment out of the collection if the lines are one scalar, or put a comma after the entry above the comment if they are two",
    );
    expect(refusal("a: [one\n  # note\n\n  two]\n")).toContain("line 2: a comment inside a plain scalar spread over lines of a flow collection");
    expect(refusal("a: {b: one\n  two # note\n  three}\n")).toContain("line 2: a comment inside a plain scalar spread over lines of a flow collection");
    expect(refusal("a: [one\nb: 1\n")).toContain("line 2: a line inside the flow collection opened on line 1 indented less than the collection's block");
    expect(refusal("[one\n---\ntwo]\n")).toContain("line 2: a document marker inside the flow collection opened on line 1");
    expect(refusal("type: [string]\n  extra\n")).toBe(
      'line 2: "extra" is indented under a flow collection that already ended at its closing bracket; move the text inside the brackets, or indent the line less',
    );
    expect(refusal("type: [string,\n  integer] x\n")).toBe('line 2: unexpected "x" after the value');
    expect(refusal('a: "unterminated\n')).toContain('line 1: a string with no closing "');
    expect(refusal("description: |+\n  one\n")).toContain('line 1: the "keep" chomping indicator ("+")');
    expect(refusal("description: |0\n  one\n")).toBe(
      'line 1: the block scalar header "|0" is not supported; use "|" or ">", followed by "-" to strip the final line break or a digit from 1 to 9 to give the indentation, and quote a scalar that starts with "|" or ">"',
    );
    expect(refusal("description: |10\n  one\n")).toContain('line 1: the block scalar header "|10"');
    expect(refusal("description: >2+\n  one\n")).toContain('line 1: the "keep" chomping indicator ("+")');
    expect(refusal("- |2\n text\n")).toBe(
      'line 2: a line inside a block scalar indented less (1) than its header "|2" says its content is (2); indent the line further, or lower the indentation indicator',
    );
    expect(refusal("a: >3\n   one\n  two\n")).toContain("line 3: a line inside a block scalar indented less (2)");
    expect(refusal("d: |\n   \n  one\n")).toBe(
      "line 2: a blank line inside a block scalar holding more spaces (3) than the block's first line of content is indented (2); leave it empty",
    );
    expect(refusal("a: 1\nnot a mapping entry\n")).toBe(
      'line 2: expected "key: value"; a key ends at a colon followed by a space',
    );
    expect(refusal("a: 1\n  b: 2\n")).toContain('line 2: the plain scalar "b: 2" holds a colon followed by a space');
    expect(refusal("- a\nb: 1\n")).toBe('line 2: expected a sequence item ("- ")');
    expect(refusal("- 1\nb: 2\n")).toBe('line 2: expected a sequence item ("- ")');
    expect(refusal("a:\n- - 1\n  b: 2\n")).toBe('line 3: expected a sequence item ("- ")');
    expect(refusal("a:\n  - 1\n  b: 2\n")).toBe('line 3: expected a sequence item ("- ")');
    expect(refusal('a: "x" y\n')).toBe('line 1: unexpected "y" after the value');
    expect(refusal('a: "\\q"\n')).toBe('line 1: unsupported escape "\\q" in a double-quoted string');
    expect(refusal('a: "\\u00g1"\n')).toBe('line 1: the escape "\\u" needs 4 hexadecimal digits');
  });
});

describe("readYaml", () => {
  it("names the lines that hold a comment, on their own or after a value", () => {
    const { value, comments } = readYaml(`# The schema.
type: object # always
properties:
  # one field
  tags: [a, # first
    b]
  title: "quoted # not a comment" # but this is
`);
    expect(value).toEqual({ type: "object", properties: { tags: ["a", "b"], title: "quoted # not a comment" } });
    expect(comments).toEqual([1, 2, 4, 5, 7]);
  });

  it("leaves out a # that is a character of a block scalar or of a quoted scalar spread over lines", () => {
    const { comments } = readYaml(`description: |
  # a heading in the description
  text
title: "one
  # two" # a comment after the closing quote
note: 'three
  # four'
`);
    expect(comments).toEqual([5]);
  });

  it("attaches a comment after a plain scalar that holds an unclosed quote to the scalar's entry", () => {
    const { value, attached } = readYaml(`one: say "hi # the first
two: say
  it "loud # the second
three:
  - see [the "docs # the third
`);
    expect(value).toEqual({ one: 'say "hi', two: 'say it "loud', three: ['see [the "docs'] });
    expect(attached).toEqual([
      { line: 1, text: "# the first", pointer: "/one", trailing: true },
      { line: 3, text: "# the second", pointer: "/two", trailing: true },
      { line: 5, text: "# the third", pointer: "/three/0", trailing: true },
    ]);
  });

  it("attaches a comment after a plain scalar wrapped inside a flow collection to the entry it runs on from", () => {
    const { value, attached } = readYaml(`properties:
  status: {type: string, description: say
    "hi # the first
    , title: Status}
  tags: [one
    two # the second
    , three]
`);
    expect(value).toEqual({
      properties: { status: { type: "string", description: 'say "hi', title: "Status" }, tags: ["one two", "three"] },
    });
    expect(attached).toEqual([
      { line: 3, text: "# the first", pointer: "/properties/status", trailing: true },
      { line: 6, text: "# the second", pointer: "/properties/tags", trailing: true },
    ]);
  });

  it("finds no comment in a document without one", () => {
    expect(readYaml("type: string\ndescription: issue#12, not a comment\n").comments).toEqual([]);
  });

  it("attaches each comment to the entry it sits on or above", () => {
    const { attached } = readYaml(`# The tools.
- name: a # the first
  # its schema
  schema:
    enum: [x, # one
      # two
      y]
    title: "one
      # not a comment" # after the quote
# The end.
`);
    expect(attached).toEqual([
      { line: 1, text: "# The tools.", pointer: "/0", trailing: false },
      { line: 2, text: "# the first", pointer: "/0", trailing: true },
      { line: 3, text: "# its schema", pointer: "/0/schema", trailing: false },
      // The enum is wrapped over lines, so these go with its entries.
      { line: 5, text: "# one", pointer: "/0/schema/enum/0", trailing: true },
      { line: 6, text: "# two", pointer: "/0/schema/enum/1", trailing: false },
      { line: 9, text: "# after the quote", pointer: "/0/schema/title", trailing: true },
      { line: 10, text: "# The end.", pointer: null, trailing: false },
    ]);
  });

  it("attaches a comment inside a flow collection spread one entry to a line to the entry it sits on or above", () => {
    const { attached } = readYaml(`anyOf: # the two shapes
  [
    # a string first
    { type: string },
    {
      type: integer, # whole numbers
      # never below zero
      minimum: 0,
      description: "a count
        of items", # after the quote
    }, # after the bracket
    # below the last
  ] # done
`);
    expect(attached).toEqual([
      { line: 1, text: "# the two shapes", pointer: "/anyOf", trailing: true },
      { line: 3, text: "# a string first", pointer: "/anyOf/0", trailing: false },
      { line: 6, text: "# whole numbers", pointer: "/anyOf/1/type", trailing: true },
      { line: 7, text: "# never below zero", pointer: "/anyOf/1/minimum", trailing: false },
      { line: 10, text: "# after the quote", pointer: "/anyOf/1/description", trailing: true },
      // No entry starts a line for these, so they stay with the key the collection is the value of.
      { line: 11, text: "# after the bracket", pointer: "/anyOf", trailing: false },
      { line: 12, text: "# below the last", pointer: "/anyOf", trailing: false },
      { line: 13, text: "# done", pointer: "/anyOf", trailing: false },
    ]);
  });

  it("attaches a comment inside a flow collection wrapped over lines to the entry below it, or the entry that ends last on its line", () => {
    // What yaml.safe_dump(schema, default_flow_style=None) writes, with comments added by hand.
    const { attached } = readYaml(`properties:
  category: {type: string, enum: [billing, outage, # the common ones
      # the rest
      account, other]}
  status:
    anyOf: [{type: string}, {type: integer}, # numbers
      {type: "null"}
      ] # after the bracket
required: [category, # always
  status] # last
`);
    expect(attached).toEqual([
      { line: 2, text: "# the common ones", pointer: "/properties/category/enum/1", trailing: true },
      { line: 3, text: "# the rest", pointer: "/properties/category/enum/2", trailing: false },
      { line: 6, text: "# numbers", pointer: "/properties/status/anyOf/1", trailing: true },
      // No entry ends on the line of a closing bracket that starts it, so this stays with the key.
      { line: 8, text: "# after the bracket", pointer: "/properties/status/anyOf", trailing: true },
      { line: 9, text: "# always", pointer: "/required/0", trailing: true },
      { line: 10, text: "# last", pointer: "/required/1", trailing: true },
    ]);
  });

  it("attaches a comment after a line of collections wrapped inside each other to what ends last on it, and not past an entry that opens there", () => {
    // What yaml.safe_dump(schema, default_flow_style=True) writes, with comments added by hand.
    const { attached } = readYaml(`{type: object, properties: {status: {type: string}, # what it is now
    # who has it
    assignee: {type: string}}, required: [status]} # strict
`);
    expect(attached).toEqual([
      { line: 1, text: "# what it is now", pointer: "/properties/status", trailing: true },
      { line: 2, text: "# who has it", pointer: "/properties/assignee", trailing: false },
      // `required` ends after `assignee` on its line, and `properties` with it.
      { line: 3, text: "# strict", pointer: "/required", trailing: true },
    ]);
    // `required` opens after `properties` ends on line 1 and runs on below, so the comment after its
    // bracket belongs to that bracket rather than to `properties`.
    expect(
      readYaml(`{properties: {street: {type: string}}, required: [ # keys
    street], type: object}
`).attached,
    ).toEqual([{ line: 1, text: "# keys", pointer: "/required", trailing: true, bracket: "opening" }]);
  });

  it("attaches a comment after an opening bracket that ends its line inside a wrapped collection to the collection it opens, where it went to the end of the file", () => {
    // What yaml.safe_dump(schema, default_flow_style=True) writes, with comments added by hand.
    const { attached } = readYaml(`{ # the ticket
  type: object, properties: {category: {type: string, enum: [billing, outage]}, notes: { # free text
      type: string}}, required: [category]}
`);
    expect(attached).toEqual([
      { line: 1, text: "# the ticket", pointer: "", trailing: true, bracket: "opening" },
      { line: 2, text: "# free text", pointer: "/properties/notes", trailing: true, bracket: "opening" },
    ]);
  });

  it("attaches a comment after the opening bracket of a wrapped collection below its key to that bracket, and one on a block entry's line to the entry", () => {
    const { attached } = readYaml(`anyOf:
  [ # the two shapes
    {type: string}, {type: integer}]
required: [ # always
  category]
`);
    expect(attached).toEqual([
      { line: 2, text: "# the two shapes", pointer: "/anyOf", trailing: true, bracket: "opening" },
      // The block entry starts on this line, and the comment after it is its own, as it was.
      { line: 4, text: "# always", pointer: "/required", trailing: true },
    ]);
  });

  it("attaches a comment inside a document spread one entry to a line to its entries, where it went to the end of the file", () => {
    const { attached } = readYaml(`{
  # what it is
  "type": "object", # always
  "required": ["id"]
}
`);
    expect(attached).toEqual([
      { line: 2, text: "# what it is", pointer: "/type", trailing: false },
      { line: 3, text: "# always", pointer: "/type", trailing: true },
    ]);
  });

  it("attaches a comment and an empty line above a document that opens with no entry to the document", () => {
    const { attached, blanks } = readYaml(`# Generated; do not edit.

---
# The schema.
{type: object,
  properties: {}} # after it
# The end.
`);
    expect(attached).toEqual([
      { line: 1, text: "# Generated; do not edit.", pointer: "", trailing: false },
      { line: 4, text: "# The schema.", pointer: "", trailing: false },
      // The document is wrapped over lines, so this goes with the entry that ends last on its line.
      { line: 6, text: "# after it", pointer: "/properties", trailing: true },
      { line: 7, text: "# The end.", pointer: null, trailing: false },
    ]);
    expect(blanks).toEqual([{ line: 2, pointer: "" }]);
    expect(readYaml("# A name.\nalice\n").attached).toEqual([{ line: 1, text: "# A name.", pointer: "", trailing: false }]);
    expect(readYaml("# Nothing.\n").attached).toEqual([{ line: 1, text: "# Nothing.", pointer: null, trailing: false }]);
  });

  it("attaches each empty line between two entries to the entry below it", () => {
    const { blanks } = readYaml(`# The tools.

- name: a

  # its schema
  schema: {}

# The end.

`);
    expect(blanks).toEqual([
      { line: 2, pointer: "/0" },
      { line: 4, pointer: "/0/schema" },
      { line: 7, pointer: null },
      { line: 9, pointer: null },
    ]);
  });

  it("leaves out the empty lines inside a scalar or a flow collection, and keeps the ones a block scalar ends on", () => {
    const { blanks } = readYaml(`block: |
  one

  two

plain: one

  two
quoted: "one

  two"
flow: [a,

  b]
wrapped: {a: one

  two}
last: 1
`);
    expect(blanks).toEqual([{ line: 5, pointer: "/plain" }]);
  });

  it.each([
    ["at the key's indentation", "required:\n- a\n- b\n", false, [{ pointer: "/required", indented: false }], true],
    ["indented past the key", "required:\n  - a\n", true, [{ pointer: "/required", indented: true }], true],
    [
      "first, over a later one written the other way",
      "a:\n- 1\nb:\n  - 2\n",
      false,
      [
        { pointer: "/a", indented: false },
        { pointer: "/b", indented: true },
      ],
      true,
    ],
    [
      "first, nested in a sequence item",
      "- anyOf:\n  - type: string\n",
      false,
      [{ pointer: "" }, { pointer: "/0/anyOf", indented: false }],
      false,
    ],
  ])("reads the indentation of a sequence under a key %s", (_, text, indentSequences, sequences, blockLists) => {
    expect(readYaml(text).layout).toEqual({
      indentSequences,
      sequences,
      blockLists,
      folds: [],
      flows: [],
      quotes: [],
      preferredQuote: '"',
      quotesEvery: { keys: false, strings: false },
      tight: false,
    });
  });

  it.each([
    ["no sequence", "type: object\n", [], false, []],
    ["only a root sequence and one in a sequence item", "- - a\n", [{ pointer: "" }, { pointer: "/0" }], true, []],
    [
      "only flow sequences",
      "required: [a, b]\n",
      [],
      false,
      [{ pointer: "/required", kind: "sequence", padded: false, width: 16 }],
    ],
  ])("takes a file with %s for one that indents its sequences", (_, text, sequences, blockLists, flows) => {
    expect(readYaml(text).layout).toEqual({
      indentSequences: true,
      sequences,
      blockLists,
      folds: [],
      flows,
      quotes: [],
      preferredQuote: '"',
      quotesEvery: { keys: false, strings: false },
      tight: false,
    });
  });

  it.each([
    ["writes every list one item to a line", "required:\n- a\nproperties:\n  a:\n    enum:\n      - x\n      - 1\n", true],
    ["holds a list of scalars only in a sequence item", "anyOf:\n- - a\n  - b\n", true],
    ["holds nothing but empty flow collections besides", "required:\n- a\nproperties: {}\nexamples: []\n", true],
  ])("reads a file that %s as one that writes its lists in block style", (_, text, blockLists) => {
    expect(readYaml(text).layout.blockLists).toBe(blockLists);
  });

  it.each([
    ["a flow sequence", 'required:\n- a\ntype: [string, "null"]\n'],
    ["a flow sequence over lines", 'required:\n- a\ntype: [string,\n  "null"]\n'],
    ["a flow mapping", "required:\n- a\nitems: {type: string}\n"],
    ["a flow sequence nested in a block one", "examples:\n- [a]\n- - b\n"],
    ["no list of scalars", "anyOf:\n- type: string\n- type: \"null\"\n"],
  ])("does not read a file with %s as one that writes its lists in block style", (_, text) => {
    expect(readYaml(text).layout.blockLists).toBe(false);
  });

  it("records the indentation of every sequence under a key, where a file writes them both ways", () => {
    const text = `properties:
  tags:
    type: array
    items:
      enum:
        - a
        - b
    examples:
    - [a]
    -
      - b
required:
- tags
`;
    expect(readYaml(text).layout.sequences).toEqual([
      { pointer: "/properties/tags/items/enum", indented: true },
      { pointer: "/properties/tags/examples", indented: false },
      { pointer: "/properties/tags/examples/1" },
      { pointer: "/required", indented: false },
    ]);
  });

  it("records every flow collection written on one line, nested ones included, in the order the file writes them", () => {
    const text = `items: { type: string, enum: [a, b] } # a note
anyOf:
  - [{type: string}, {type: "null"}]
  - {}
`;
    expect(readYaml(text).layout.flows).toEqual([
      { pointer: "/items", kind: "mapping", padded: true, width: 37 },
      { pointer: "/items/enum", kind: "sequence", padded: false, width: 37 },
      { pointer: "/anyOf/0", kind: "sequence", padded: false, width: 36 },
      { pointer: "/anyOf/0/0", kind: "mapping", padded: false, width: 36 },
      { pointer: "/anyOf/0/1", kind: "mapping", padded: false, width: 36 },
    ]);
  });

  it("records a flow collection spread one entry to a line, and how far below its key one opens", () => {
    // What Prettier writes for a collection that outgrew its line.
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
`;
    const prettier = { entries: 2, close: 0, trailing: true };
    expect(readYaml(text).layout.flows).toEqual([
      { pointer: "/properties/status/anyOf", kind: "sequence", padded: false, width: 7, below: 2, spread: prettier },
      { pointer: "/properties/status/anyOf/0", kind: "mapping", padded: false, width: 9, spread: prettier },
      { pointer: "/properties/status/anyOf/1", kind: "mapping", padded: true, width: 25 },
      { pointer: "/properties/tags/items", kind: "mapping", padded: false, width: 7, below: 2, spread: prettier },
      { pointer: "/properties/tags/items/enum", kind: "sequence", padded: false, width: 78, below: 2 },
    ]);
  });

  it("measures a collection spread over lines from where its first line starts, past a sequence item's dash", () => {
    const text = `anyOf:
  - {
      type: string,
      description: "The status of the ticket, as the help desk shows it",
    }
  - type: object
    required: [
        id
      ]
`;
    expect(readYaml(text).layout.flows).toEqual([
      { pointer: "/anyOf/0", kind: "mapping", padded: false, width: 5, spread: { entries: 2, close: 0, trailing: true } },
      { pointer: "/anyOf/1/required", kind: "sequence", padded: false, width: 15, spread: { entries: 4, close: 2, trailing: false } },
    ]);
  });

  it("records the collections of a JSON document saved as YAML as spread over lines", () => {
    const text = '{\n  "type": "object",\n  "required": [\n    "id"\n  ]\n}\n';
    const json = { entries: 2, close: 0, trailing: false };
    expect(readYaml(text).layout.flows).toEqual([
      { pointer: "", kind: "mapping", padded: false, width: 1, spread: json },
      { pointer: "/required", kind: "sequence", padded: false, width: 15, spread: json },
    ]);
  });

  it("records a flow collection wrapped over lines, and how many entries each of its lines holds", () => {
    // What yaml.safe_dump(schema, default_flow_style=None) writes for a list past 80 columns.
    const text = `properties:
  category:
    enum: [billing, outage, feature-request, account, security, integrations, performance,
      other]
type: [string,
  "null"]
`;
    expect(readYaml(text).layout.flows).toEqual([
      {
        pointer: "/properties/category/enum",
        kind: "sequence",
        padded: false,
        width: 90,
        wrap: { lines: [7, 1], entries: 2, trailing: false, width: 86 },
      },
      { pointer: "/type", kind: "sequence", padded: false, width: 14, wrap: { lines: [1, 1], entries: 2, trailing: false, width: 14 } },
    ]);
  });

  it.each([
    [
      "with two entries on one line",
      'anyOf:\n  [\n    {type: string}, {type: integer},\n    {type: "null"},\n  ]\n',
      { lines: [0, 2, 1], entries: 2, close: 0, trailing: true, width: 34 },
    ],
    ["closed on the line of its last entry", 'anyOf:\n  [\n    {type: string},\n    {type: "null"}]\n', { lines: [0, 1, 1], entries: 2, trailing: false, width: 17 }],
    ["past a sequence item's dash", "- [ a, b,\n    c ]\n", { lines: [2, 1], entries: 2, trailing: false, width: 7 }],
  ])("records a flow collection wrapped %s, measured from where its first line starts", (_, text, wrap) => {
    expect(readYaml(text).layout.flows[0]?.wrap).toEqual(wrap);
  });

  it("records a document the file wrote as one flow mapping wrapped over lines", () => {
    const { layout } = readYaml("{type: object, properties: {a: {type: string}},\n  required: [a]}\n");
    expect(layout.flows[0]).toEqual({ pointer: "", kind: "mapping", padded: false, width: 47, wrap: { lines: [2, 1], entries: 2, trailing: false, width: 47 } });
  });

  it("records a flow collection whose entries are wrapped over lines themselves, as yaml.safe_dump writes a whole schema", () => {
    // What yaml.safe_dump(schema, default_flow_style=True, sort_keys=False) writes.
    const text = `{type: object, description: 'A support ticket as the customer filed it, and the state
    it is in now.', properties: {status: {type: string, enum: [open, pending, closed]},
    assignee: {type: string, description: Who to assign it to. Omit to leave it in
        the queue for triage.}, labels: {type: array, items: {type: string, enum: [
          bug, feature, question, duplicate]}}}, required: [status]}
`;
    const { layout } = readYaml(text);
    // Each is measured from where the document's line starts, and one whose entries start no
    // line has no column of its own.
    expect(layout.flows.map(({ pointer, wrap }) => [pointer, wrap])).toEqual([
      ["", { lines: [4], trailing: false, width: 87 }],
      ["/properties", { lines: [1, 2], entries: 4, trailing: false, width: 87 }],
      ["/properties/status", undefined],
      ["/properties/status/enum", undefined],
      ["/properties/assignee", { lines: [2], trailing: false, width: 83 }],
      ["/properties/labels", { lines: [2], trailing: false, width: 83 }],
      ["/properties/labels/items", { lines: [2], trailing: false, width: 83 }],
      ["/properties/labels/items/enum", { lines: [0, 4], entries: 10, trailing: false, width: 83 }],
      ["/required", undefined],
    ]);
    expect(layout.folds).toEqual([
      { pointer: "/description", style: "'", lines: ["'A support ticket as the customer filed it, and the state", "it is in now.'"], indent: 4, width: 85 },
      {
        pointer: "/properties/assignee/description",
        style: "plain",
        lines: ["Who to assign it to. Omit to leave it in", "the queue for triage."],
        indent: 8,
        width: 82,
      },
    ]);
  });

  it("records a flow collection wrapped inside another, or a plain scalar wrapped inside one, measured from where the outermost one's line starts", () => {
    const { layout } = readYaml("- name: a\n  items: {type: string, description: one\n      two, enum: [a,\n        b]}\n");
    expect(layout.flows).toEqual([
      { pointer: "/0/items", kind: "mapping", padded: false, width: 40, wrap: { lines: [3], trailing: false, width: 38 } },
      { pointer: "/0/items/enum", kind: "sequence", padded: false, width: 20, wrap: { lines: [1, 1], entries: 6, trailing: false, width: 18 } },
    ]);
    expect(layout.folds).toEqual([{ pointer: "/0/items/description", style: "plain", lines: ["one", "two"], indent: 4, width: 38 }]);
  });

  it("records where the longest line of a scalar wrapped inside a flow collection ends, and not what follows it on its last line", () => {
    const { layout } = readYaml(`{type: string, description: A short line,
  examples: ['one', "and a much longer second line than the
    first one"], title: Something that does not end the scalar}
`);
    // The last line of each scalar holds more of the collection after it, which is not the scalar's.
    expect(layout.folds).toEqual([
      { pointer: "/examples/1", style: '"', lines: ['"and a much longer second line than the', 'first one"'], indent: 4, width: 59 },
    ]);
    const plain = readYaml("{description: a\n  much longer line than the first one, type: string}\n");
    expect(plain.layout.folds).toEqual([
      { pointer: "/description", style: "plain", lines: ["a", "much longer line than the first one"], indent: 2, width: 37 },
    ]);
  });

  it("records every key and string a file quotes, with the quote, in block style and in flow style", () => {
    // Keys and strings after a key and after a dash, one with a comment after it, one spread over
    // lines, and the keys and strings of flow collections.
    const { layout } = readYaml(`'on':
  $ref: '#/$defs/flag' # the flag
  description: "Say \\"yes\\" or no."
items:
- 'no': [a, 'b: c']
  "x": {'y': "z"}
title: 'A title
  over two lines'
`);
    expect(layout.quotes).toEqual([
      { pointer: "/on", key: true, style: "'" },
      { pointer: "/on/$ref", key: false, style: "'" },
      { pointer: "/on/description", key: false, style: '"' },
      { pointer: "/items/0/no", key: true, style: "'" },
      { pointer: "/items/0/no/1", key: false, style: "'" },
      { pointer: "/items/0/x", key: true, style: '"' },
      { pointer: "/items/0/x/y", key: true, style: "'" },
      { pointer: "/items/0/x/y", key: false, style: '"' },
      { pointer: "/title", key: false, style: "'" },
    ]);
    // A document that is one quoted string.
    expect(readYaml("'#/$defs/flag'\n").layout.quotes).toEqual([{ pointer: "", key: false, style: "'" }]);
  });

  it.each([
    // yaml.safe_dump single-quotes what it has to quote, and double-quotes what it escapes.
    ["PyYAML wrote, whose double-quoted strings hold an escape", "'on': true\n$ref: '#/$defs/addr'\nnote: \"Use \\u2014 here\"\nname: \"Caf\\xE9\"\n", "'"],
    ["a JSON document saved as YAML", '{"type": "object", "required": ["on"]}\n', '"'],
    // A formatter that prefers double quotes single-quotes a string holding one.
    ["a file whose single-quoted string holds a double quote", "title: 'Say \"yes\"'\nnote: \"a: b\"\n", '"'],
    ["a file whose double-quoted string holds a single quote", "title: \"It's: here\"\n$ref: '#/a'\n", "'"],
    ["a file quoting as many strings each way", "a: 'x: y'\nb: \"x: y\"\n", '"'],
    ["a file that quotes nothing", "type: string\n", '"'],
    ["a file whose only quoted strings hold the other quote", "a: 'Say \"yes\"'\nb: 'Say \"no\"'\n", '"'],
    ["flow keys and strings", "{'a': 1, b: ['x: y']}\n", "'"],
    ["a double-quoted key with an escape", "\"a\\tb\": 1\n'c': 2\n", "'"],
    ["a double-quoted string spread over lines with an escape below its first line", "a: 'x: y'\nb: \"one\n  \\ttwo\"\n", "'"],
    ["the same inside a flow collection", "{a: 'x: y', b: \"one\n    \\ttwo\"}\n", "'"],
  ])("prefers the quote most of the quoted keys and strings of %s use", (_, text, preferredQuote) => {
    expect(readYaml(text).layout.preferredQuote).toBe(preferredQuote);
  });

  it.each([
    ["a JSON document saved as YAML", '{\n  "type": "object",\n  "required": ["on"],\n  "properties": {"on": {"type": "boolean"}}\n}\n', true, true],
    ["a file that quotes every string but no key", 'type: "object"\nrequired: ["on"]\nproperties:\n  "on": {type: "boolean"}\n', false, true],
    ["a file that quotes every key but not every string", '"type": object\n"required": [\'on\']\n', true, false],
    // PyYAML quotes only what a plain scalar would not read as.
    ["a file PyYAML wrote", "type: object\nrequired:\n- 'on'\n", false, false],
    // A block scalar is a string the file did not quote.
    ["a file with a description in a block scalar", '"type": "string"\n"description": |\n  Two\n  lines.\n', true, false],
    ["a document that is one quoted string", "'#/$defs/flag'\n", false, true],
    ["a file with no key and no string", "[1, true, null]\n", false, false],
  ])("tells whether every key and every string of %s is quoted", (_, text, keys, strings) => {
    expect(readYaml(text).layout.quotesEvery).toEqual({ keys, strings });
  });

  it.each([
    ["minified JSON saved as YAML", '{"type":"object","required":["a","b"],"properties":{"a":{"type":"string"}}}\n', true],
    // What json.dumps(schema, indent=2, separators=(",", ":")) writes: each comma ends its line.
    ["JSON spread over lines with no space after its colons", '{\n  "type":"object",\n  "required":["a"]\n}\n', true],
    ["a block mapping holding a flow collection written that way", 'type: [string,"null"]\n', true],
    ["a JSON document saved as YAML", '{"type": "object", "required": ["a", "b"]}\n', false],
    ["a file that writes a space after some of them", '{"type":"object", "required":["a"]}\n', false],
    ["a file PyYAML wrote in flow style", "{type: object, required: [a, b]}\n", false],
    // Neither a one-item list nor a comma that ends its line has a separator to go by.
    ["a file whose only flow collection holds one item", 'required: ["a"]\n', false],
    ["a file whose only commas end their lines", '[\n  "a",\n  "b"\n]\n', false],
    ["a file with no flow collection", "type: object\nrequired:\n- a\n", false],
  ])("tells whether %s writes no space after the commas and colons of its flow collections", (_, text, tight) => {
    expect(readYaml(text).layout.tight).toBe(tight);
  });

  it.each([
    ["with its entries at two columns", 'anyOf:\n  [\n    {type: string},\n      {type: "null"},\n  ]\n', ["/anyOf/0", "/anyOf/1"]],
    ["with an entry whose value starts on the line below its key", "items: {type: string, enum:\n    [a, b]}\n", ["/items/enum"]],
    ["with an entry spread one entry to a line inside it", "items: {type: string, enum: [\n    a,\n    b\n  ]}\n", ["/items/enum"]],
    ["with a plain scalar inside it whose lines start at two columns", "items: {type: string, description: a\n    b\n      c}\n", []],
    ["with a comma starting a line", "required: [a\n  , b]\n", []],
    ["with every entry on the line it opens on", "required: [a, b\n  ]\n", []],
  ])("leaves out a flow collection spread over lines %s, and keeps the ones on a line of it", (_, text, pointers) => {
    expect(readYaml(text).layout.flows.map(({ pointer }) => pointer)).toEqual(pointers);
  });
});
