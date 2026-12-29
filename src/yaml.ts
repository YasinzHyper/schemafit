/**
 * A reader for the YAML a JSON Schema is written in.
 *
 * It covers what schemas use — block mappings and sequences, flow collections over as many
 * lines as they need, quoted and
 * plain scalars spread over as many lines as they need, literal and folded block scalars,
 * comments, the YAML 1.2 core resolution of `null`, `true`, numbers — and refuses the rest by
 * name instead of guessing at it: an anchor, an alias, a tag, a merge key, a second document, a
 * tab in the indentation, a comment between two lines of a plain scalar. A
 * linter that misreads its input reports findings against a schema nobody wrote, so a construct
 * this cannot read with certainty is an error naming the line it is on rather than a value that
 * may or may not be what the file said.
 */

import { joinPointer } from "./pointer.js";

/** A YAML this reader declined to read, and the line it gave up on. */
export class YamlError extends Error {
  readonly line: number;

  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`);
    this.name = "YamlError";
    this.line = line;
  }
}

/** One line of the document, tokenized once so the parser can look ahead by line. */
interface Line {
  /** 1-based, for the errors. */
  n: number;
  /** The line as written, which a block scalar takes verbatim. */
  raw: string;
  indent: number;
  /** The content, with the indentation, any trailing comment, and trailing spaces removed. */
  text: string;
  /** Whether a trailing comment was taken off, which ends the plain scalar on the line. */
  comment: boolean;
  /** The comment `text` gave up, from its `#`, or the whole of a line that holds nothing else. */
  remark: string;
}

/** The lines, and how far through them the parser is. */
interface State {
  lines: Line[];
  index: number;
  /**
   * The lines read as scalar content off `raw`: a block scalar's, and those a quoted scalar runs
   * on over. What `tokenize` took for a comment on one of them is a character of the string.
   * The empty lines inside a plain scalar or a flow collection are here too, since they are part
   * of the node rather than space between two entries.
   */
  content: Set<number>;
  /** The comments found after a quoted scalar closed on a line of `content`, or between flow entries. */
  comments: Map<number, string>;
  /**
   * The lines inside a flow collection spread one entry to a line or wrapped over lines where a
   * comment belongs to one of its entries, with the entry and whether a comment there goes after
   * it, as `YamlComment` says: one after it where the line holds the entry, and one above it where
   * the line holds nothing else.
   */
  slots: Map<number, Pick<YamlComment, "pointer" | "trailing" | "bracket">>;
  /**
   * The flow collections wrapped over lines read so far, with the line each opened on and its
   * entries, whose `slots` are worked out once every collection has been read, since which entry
   * a comment after a line belongs to depends on the collections nested in them and around them.
   */
  wrapped: Array<{ pointer: string; opened: Line; entries: FlowShape["entries"] }>;
  /** How many flow entries have started or ended so far, which orders those on a line. */
  events: number;
  /** The JSON Pointer of each mapping entry and sequence item, by the line it starts on. */
  entries: Map<number, string>;
  /** The line the document's value starts on, past a `---` above it. Undefined for an empty document. */
  start?: number;
  /** The JSON Pointer of the node being read. */
  at: string;
  /** How the first block sequence under a key is indented, once one has been read. */
  indentSequences?: boolean;
  /** The block sequences read so far, by their JSON Pointers. */
  sequences: Map<string, YamlSequence>;
  /** Whether a flow collection with something in it has been read, which no block-only file holds. */
  flow: boolean;
  /**
   * The flow collections with something in them read so far that open and close on one line, or
   * that are spread one entry to a line or wrapped over lines.
   */
  flows: YamlFlow[];
  /**
   * The key whose value is being read off the lines below it, by the JSON Pointer of the value,
   * with the column the key starts at, for a flow collection there to say how far below it is.
   */
  keyBelow?: { at: string; column: number };
  /** The folded block scalars read so far, with the lines each one was written on. */
  folds: YamlFold[];
  /** The keys and strings read so far that the file wrote between quotes, with the quote. */
  quotes: YamlQuote[];
  /** How many of those say the file prefers each quote, as `YamlLayout.preferredQuote` counts them. */
  quoteVotes: Record<YamlQuote["style"], number>;
  /**
   * The pointers of the collections in `flows` wrapped over lines and of the scalars in `folds`
   * spread over lines inside a flow collection, which a rewrite writes on those lines again.
   */
  held: Set<string>;
  /**
   * How many of the commas of flow collections and the colons after their keys read so far have
   * something after them on their line, by whether a space comes first, as `YamlLayout.tight` counts them.
   */
  separators: { tight: number; spaced: number };
}

/** One line being read left to right, for the scalars and flow collections written on it. */
interface Scanner {
  text: string;
  pos: number;
  line: Line;
  /** Where a flow collection written in block context finds the lines it runs on over. */
  more?: Continuation;
}

/**
 * Where a quoted scalar or a flow collection written in block context finds the lines it runs
 * on over. A quoted key has to close on its own line.
 */
interface Continuation {
  state: State;
  /** The indentation a line of the node below its first has to clear. */
  minIndent: number;
  /** The line the node opens on, which an unclosed quote or bracket is reported against. */
  opened: Line;
}

const DOCUMENT_START = "---";
const DOCUMENT_END = "...";

/** What the YAML 1.2 core schema resolves a plain scalar to, where JSON has an equivalent. */
const NULLS = new Set(["", "~", "null", "Null", "NULL"]);
const TRUES = new Set(["true", "True", "TRUE"]);
const FALSES = new Set(["false", "False", "FALSE"]);
const INTEGER = /^[-+]?[0-9]+$/;
const HEX = /^0x[0-9a-fA-F]+$/;
const OCTAL = /^0o[0-7]+$/;
const FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;
const SPECIAL_FLOAT = /^[-+]?\.(inf|Inf|INF|nan|NaN|NAN)$/;

/** What a plain scalar cannot start with, and the YAML feature that character introduces. */
const INDICATORS: ReadonlyArray<[RegExp, string]> = [
  [/^&\S/, 'an anchor ("&name")'],
  [/^\*\S/, 'an alias ("*name")'],
  [/^!/, 'a tag ("!...")'],
  [/^\?(\s|$)/, 'an explicit key ("? ")'],
  [/^<<(\s*:|$)/, 'a merge key ("<<")'],
  [/^%/, 'a directive ("%...")'],
  [/^[@`]/, "a character YAML reserves"],
];

/**
 * A `?` or `:` that starts a plain scalar inside a flow collection, with a character other than a
 * space, a comma, or a bracket after it. YAML 1.2 starts a plain scalar there with either
 * (production 126, `ns-plain-first(c)`), but PyYAML and libyaml take both for indicators wherever
 * a token starts inside a flow collection (`check_key` and `check_value` in PyYAML's scanner,
 * `yaml_parser_fetch_next_token` in libyaml's): PyYAML reads `[?q=x]` as `[{"q=x": null}]` and
 * `{?q: 1}` as `{"q": 1}`, and refuses `[:root]`. A `?` or `:` with a space after it is an
 * explicit key or a value to all of them, which the reader refuses already.
 */
const FLOW_INDICATOR_START = /^[?:][^\s,[\]{}]/;

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  "0": "\0",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  " ": " ",
  N: "\u0085",
  _: " ",
  L: " ",
  P: " ",
};

/** The width of the hex escapes, by their letter. */
const HEX_ESCAPES: Record<string, number> = { x: 2, u: 4, U: 8 };

/**
 * Reads a YAML document into the value it describes. Throws a `YamlError` for a YAML it does
 * not cover, naming the construct and the line, and for one that is not valid YAML at all.
 */
export function parseYaml(text: string): unknown {
  return readYaml(text).value;
}

/**
 * A comment of a YAML document, and the node it belongs to, so a rewrite can write it back
 * there. A comment on a line of its own belongs to the entry below it, and one after a value to
 * the entry that value belongs to, an entry of a flow collection spread one entry to a line
 * included. Inside a flow collection wrapped over lines, a comment on a line of its own belongs to
 * the entry that starts the line below it, one after a line to the entry that ends last on it, and
 * one after an opening bracket that ends its line to the collection that bracket opens.
 */
export interface YamlComment {
  line: number;
  /** The comment from its `#`. */
  text: string;
  /**
   * The JSON Pointer of the mapping entry or sequence item it belongs to, `""` for one above a
   * document that opens with no entry, such as one written as a flow collection, which goes above
   * the document, or null for one with no entry below it, which goes at the end of the document.
   */
  pointer: string | null;
  /**
   * Whether it goes after the value its entry's first line starts — on that line, or on the last
   * of a plain or quoted scalar spread over lines — rather than on a line of its own above it.
   */
  trailing: boolean;
  /**
   * Set where it goes after the opening bracket of the flow collection at `pointer`, which ends
   * its line, rather than after or above the entry: the `notes: {` or `required: [` PyYAML leaves
   * at the end of a line once a collection wrapped over lines has run past 80 columns, the `{` a
   * document written as one flow collection opens with, or the `[` below its key. A comment after
   * an opening bracket on the line a block entry starts on is that entry's own, and has none.
   */
  bracket?: "opening";
}

/**
 * An empty line between two entries of a YAML document, which belongs to the entry below it,
 * so a rewrite can keep apart what the file kept apart.
 */
export interface YamlBlank {
  line: number;
  /**
   * The JSON Pointer of the entry below it, `""` for one above a document that opens with no
   * entry, or null for one with no entry below it.
   */
  pointer: string | null;
}

/**
 * How a YAML document lays out what the value does not say, so a rewrite can write it the same
 * way.
 */
export interface YamlLayout {
  /**
   * Whether a block sequence under a key is indented past the key (`required:` over
   * `  - title`) rather than at the key's own indentation (`required:` over `- title`), for a
   * sequence the document does not hold, such as one a fix adds. Both are YAML, and the
   * document's first such sequence decides. True for a document that holds none, which is how
   * the writer indents one by default.
   */
  indentSequences: boolean;
  /**
   * Every block sequence of the document, each with its own indentation, so a rewrite keeps a
   * list of scalars written over lines on those lines rather than on one in flow style, and
   * indents each sequence the way the file indented that one, where a file mixes the two ways.
   */
  sequences: YamlSequence[];
  /**
   * Whether a list of scalars the document does not hold, such as the `type: [integer, "null"]`
   * a fix makes of a `type: integer`, is written in block style, one item to a line, rather than
   * in flow style. True for a document that holds a list of scalars and writes every collection
   * in block style, as PyYAML's `default_flow_style=False` does. One flow collection with
   * something in it, a `[string, "null"]` or an `{type: string}`, makes it false, since the file
   * then writes short collections on one line, and so does a document with no list of scalars
   * to go by. An empty `[]` or `{}` says nothing, because block style has no spelling for one.
   */
  blockLists: boolean;
  /**
   * Every folded block scalar (`>`) and every plain or quoted scalar spread over lines of the document,
   * those inside a flow collection included, with the lines the file wrapped it on.
   */
  folds: YamlFold[];
  /**
   * Every flow collection with something in it that the document writes on one line, an
   * `items: {type: string}` or an `anyOf: [{type: string}, {type: "null"}]` and the mappings in
   * it, every one it spreads one entry to a line, as Prettier breaks one that outgrew its
   * line, and every one it wraps over lines, the collections and scalars wrapped inside it
   * included, so a rewrite keeps each on its lines rather than expanding it into block style or
   * joining it onto one line.
   */
  flows: YamlFlow[];
  /**
   * Every key and string the document writes between quotes, with the quote it uses, so a
   * rewrite quotes each one the same way: PyYAML single-quotes what a plain scalar would not
   * read as (`$ref: '#/$defs/addr'`, `'on':`), where a writer of its own would double-quote it,
   * and an author or a JSON document saved as `.yaml` quotes what would read the same plain
   * (`"type": "object"`), where a writer of its own would leave the quotes off, and either
   * would change every such line of a file nothing else on it changed.
   */
  quotes: YamlQuote[];
  /**
   * The quote a rewrite puts around a key or string the document did not quote, where it has
   * to quote one, such as the `"null"` a fix adds beside a type: the one most of the document's
   * own quoted keys and strings use. Only those the other quote would have held as readily
   * count, a double-quoted one with no escape and no single quote in it and a single-quoted one
   * with no double quote, since PyYAML single-quotes what it has to quote but double-quotes what
   * it escapes (`"Use \u2014 here"`), and a formatter that prefers double quotes single-quotes a
   * string holding one. Double quotes where single ones are not the majority.
   */
  preferredQuote: YamlQuote["style"];
  /**
   * Whether the document writes every key it holds between quotes, and every string, as a JSON
   * document saved as `.yaml` writes both, so a rewrite quotes the keys or the strings a fix adds
   * too, between `preferredQuote`, rather than leave them plain among the file's quoted ones.
   * False for a kind the document holds none of.
   */
  quotesEvery: { keys: boolean; strings: boolean };
  /**
   * Whether the document writes no space after the commas of its flow collections and the colons
   * after their keys, as minified JSON saved as `.yaml` does (`{"type":"array","items":{"type":"string"}}`),
   * so a rewrite writes the collections it puts on one line that way too rather than adding a space
   * after every one. True only for a document where some comma or colon has something after it on
   * its line and none of them a space. One at the end of its line says nothing.
   */
  tight: boolean;
}

/** A key or a string a YAML document writes between quotes. */
export interface YamlQuote {
  /** The JSON Pointer of the string, or of the entry whose key it is. */
  pointer: string;
  /** Whether it is the key of the entry at `pointer` rather than the string there. */
  key: boolean;
  /** The quote it is written between. */
  style: '"' | "'";
}

/** A sequence a YAML document writes in block style, one item to a line after a dash. */
export interface YamlSequence {
  /** The JSON Pointer of the sequence. */
  pointer: string;
  /**
   * For the value of a key, whether its items are indented past the key (`required:` over
   * `  - title`) rather than at the key's own indentation (`required:` over `- title`). Absent
   * for a sequence that is no key's value, the document itself or a sequence item, whose
   * indentation follows from what holds it.
   */
  indented?: boolean;
}

/**
 * A collection a YAML document writes in flow style, opened and closed on the same line, or
 * spread one entry to a line between an opening bracket that ends its line and a closing one
 * that starts its own.
 */
export interface YamlFlow {
  /** The JSON Pointer of the collection. */
  pointer: string;
  /** Whether it is a mapping between braces or a sequence between brackets. */
  kind: "mapping" | "sequence";
  /**
   * Whether a space follows its opening bracket, as one does in `{ type: string }`. False for a
   * collection spread over lines, whose opening bracket ends its line.
   */
  padded: boolean;
  /**
   * The length of the line it opens on, its indentation included and a comment after it left
   * out, which for a collection opened and closed on one line is the line it is written on.
   */
  width: number;
  /**
   * For a key's value written on a line of its own below the key, how many columns further than
   * the key it is indented: the `[` Prettier puts under `anyOf:` when the collection does not fit
   * after it. Absent for one written after its key, and for one that is no key's value.
   */
  below?: number;
  /** For a collection spread one entry to a line, how it is spread. */
  spread?: YamlSpread;
  /**
   * For a collection spread over lines some other way, with several entries to a line or
   * wrapped where its line ran out, as PyYAML wraps one past 80 columns, how it is wrapped.
   */
  wrap?: YamlWrap;
}

/**
 * How a flow collection is spread one entry to a line, measured from the column the line it
 * opens on starts at, past the dash of a sequence item. The `[` Prettier puts on a line of its
 * own, over entries indented by two more and a `]` under it, is `entries: 2`, `close: 0`, and a
 * trailing comma.
 */
export interface YamlSpread {
  /** How many columns further than that its entries are indented, each starting a line. */
  entries: number;
  /** How many columns further than that its closing bracket is indented, starting a line. */
  close: number;
  /** Whether a comma follows its last entry, as Prettier writes one. */
  trailing: boolean;
}

/**
 * How a flow collection is spread over lines when it is not one entry to a line: the lines after
 * the one it opens on that start with one of its entries start them at one column, and an entry
 * is either on one line or is itself a collection wrapped this way or a plain or quoted scalar
 * spread over lines, opened on the line the entry starts on, after which the next entry may
 * follow on the line the last one ended on. That is how
 * `yaml.safe_dump(schema, default_flow_style=True)` wraps a whole schema written as one flow
 * mapping. Its columns are measured as a `YamlSpread`'s are,
 * from where the line it opens on starts, and for one inside another flow collection, from where
 * the line the outermost of them opens on starts, since PyYAML indents the lines of each by how
 * deep it is nested rather than by the line it happens to open on. The `type: [string,` over
 * `  "null"]` a list that outgrew its line is wrapped into is `lines: [1, 1]` and `entries: 2`,
 * with no `close`.
 */
export interface YamlWrap {
  /**
   * How many entries each of its lines holds, the line it opens on first, which holds none where
   * its opening bracket ends that line. An entry is counted on the line it starts on, and the
   * entries after one spread over lines that follow it on its last line are counted with it.
   */
  lines: number[];
  /**
   * How many columns further than that the lines after the first that start with one of its
   * entries are indented. Absent for one none of whose entries starts a line, which spreads over
   * lines only because an entry inside it does.
   */
  entries?: number;
  /**
   * Where its closing bracket starts a line of its own, how many columns further than that the
   * bracket is indented. Absent where the bracket follows the last entry on its line.
   */
  close?: number;
  /** Whether a comma follows its last entry. */
  trailing: boolean;
  /** How many columns past where its columns are measured from its longest line ends. */
  width: number;
}

/**
 * A string the file wrapped over lines that reads as one string however it is wrapped — a folded
 * block scalar (`>`), a plain scalar continued on the lines below its key, or a quoted scalar
 * continued on the lines before its closing quote — and the lines it
 * was written on, so a rewrite can wrap it the same way instead of putting it on one line.
 */
export interface YamlFold {
  /** The JSON Pointer of the string. */
  pointer: string;
  /** How the file wrote it: as a `>` block, as a plain scalar, or between double or single quotes. */
  style: ">" | "plain" | '"' | "'";
  /**
   * Its lines of content: for a `>` block, past the block's indentation, without the empty lines
   * chomping drops; for a plain scalar, without their indentation, from the line it starts on;
   * for a quoted scalar, as the file spelled them, escapes and all, from the opening quote to
   * the closing one, each without its indentation. Empty for a plain or quoted scalar inside a
   * flow collection whose lines the file's no longer describe, as for one a fix moved deeper: it
   * is wrapped afresh in the same style, its words filling each line, and `indent` is not read.
   */
  lines: string[];
  /**
   * For a plain or quoted scalar inside a flow collection, how many columns further than where the
   * line the outermost flow collection holding it opens on starts, past the dash of a sequence
   * item, its lines after the first are indented, which they all are alike and by at least one, as
   * a `YamlWrap` measures its columns. Absent for a scalar in block context, whose lines go under
   * its key.
   */
  indent?: number;
  /**
   * For a plain or quoted scalar inside a flow collection, how many columns past where `indent` is
   * measured from its longest line ends: the first, which runs on to the end of the line it opens
   * on, or one below it. That is where the file wraps its text, which a string its lines no longer
   * hold is wrapped afresh at. Absent for a scalar in block context.
   */
  width?: number;
}

/**
 * Reads a YAML document into the value it describes, together with its comments and its empty
 * lines, which the value has no room for: a rewrite written from the value alone would drop
 * them. `comments` names the lines of the comments, `attached` says where each one belongs, and
 * `blanks` where each empty line between two entries does, and `layout` which of its sequences
 * are written in block style and how each is indented, whether every collection is, which it
 * writes in flow style on one line, how it wrapped its strings, and which keys and strings it
 * quotes and how. A `#` inside a block scalar or a quoted scalar is a character of the string,
 * not a comment, and an empty line inside a scalar or a flow collection is part of it.
 */
export function readYaml(text: string): {
  value: unknown;
  comments: number[];
  attached: YamlComment[];
  blanks: YamlBlank[];
  layout: YamlLayout;
} {
  const state: State = {
    lines: tokenize(text),
    index: 0,
    content: new Set(),
    comments: new Map(),
    slots: new Map(),
    wrapped: [],
    events: 0,
    entries: new Map(),
    at: "",
    sequences: new Map(),
    flow: false,
    flows: [],
    folds: [],
    quotes: [],
    quoteVotes: { '"': 0, "'": 0 },
    held: new Set(),
    separators: { tight: 0, spaced: 0 },
  };
  const value = parseDocument(state);
  slotWrapped(state);
  const found = state.lines.flatMap(({ n, raw, text: content, comment, remark }) => {
    const after = state.comments.get(n);
    if (after !== undefined) return [{ n, remark: after, own: false }];
    if (state.content.has(n)) return [];
    if (content === "") return raw.trim() === "" ? [] : [{ n, remark, own: true }];
    return comment ? [{ n, remark, own: false }] : [];
  });
  const starts = [...state.entries.keys()].sort((a, b) => a - b);
  const blanks = state.lines.flatMap(({ n, raw }) => {
    // The line break that ends the last line splits off an empty string, which is no line.
    const last = n === state.lines.length && text.endsWith("\n");
    if (raw.trim() !== "" || state.content.has(n) || last) return [];
    return [{ line: n, pointer: entryBelow(n, starts, state) }];
  });
  const layout: YamlLayout = {
    indentSequences: state.indentSequences ?? true,
    sequences: [...state.sequences.values()],
    // With no flow collection read, every list the value holds is a block sequence of the file.
    blockLists: !state.flow && holdsScalarList(value),
    folds: state.folds,
    flows: state.flows,
    quotes: state.quotes,
    preferredQuote: state.quoteVotes["'"] > state.quoteVotes['"'] ? "'" : '"',
    quotesEvery: quotesEvery(value, state.quotes),
    tight: state.separators.tight > 0 && state.separators.spaced === 0,
  };
  return { value, comments: found.map(({ n }) => n), attached: attach(found, starts, state), blanks, layout };
}

/** Whether `quotes` names every key the value holds, and every string, as `YamlLayout.quotesEvery` says. */
function quotesEvery(value: unknown, quotes: readonly YamlQuote[]): YamlLayout["quotesEvery"] {
  const quoted = new Set(quotes.map(({ pointer, key }) => `${key ? "key" : "string"} ${pointer}`));
  const held = { keys: 0, strings: 0 };
  const every = { keys: true, strings: true };
  const visit = (node: unknown, pointer: string): void => {
    if (typeof node === "string") {
      held.strings += 1;
      every.strings &&= quoted.has(`string ${pointer}`);
    } else if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, joinPointer(pointer, index)));
    } else if (typeof node === "object" && node !== null) {
      for (const [key, item] of Object.entries(node)) {
        const at = joinPointer(pointer, key);
        held.keys += 1;
        every.keys &&= quoted.has(`key ${at}`);
        visit(item, at);
      }
    }
  };
  visit(value, "");
  return { keys: every.keys && held.keys > 0, strings: every.strings && held.strings > 0 };
}

/**
 * The pointer of the first entry that starts below line `n`. Above a document that opens with no
 * entry, a flow collection or a scalar, that is the document itself, `""`, so a comment or an
 * empty line there stays above it, and below the last entry it is null.
 */
function entryBelow(n: number, starts: readonly number[], state: State): string | null {
  const below = starts.find((line) => line > n);
  if (below !== undefined) return state.entries.get(below) ?? null;
  return state.start !== undefined && n < state.start ? "" : null;
}

/** Whether a value is, or holds, a list with something in it and nothing but scalars in it. */
function holdsScalarList(value: unknown): boolean {
  if (Array.isArray(value)) {
    const scalars = value.length > 0 && value.every((item) => typeof item !== "object" || item === null);
    return scalars || value.some(holdsScalarList);
  }
  return typeof value === "object" && value !== null && Object.values(value).some(holdsScalarList);
}

/**
 * Where each comment belongs: one on a line of its own to the first entry below it, and one
 * after a value to the entry whose line it is on, or whose value runs on to that line. An entry
 * holds one comment after it, so a second one after the same entry goes above it instead. A
 * comment inside a flow collection belongs to one of its entries, or to a collection whose opening
 * bracket it follows, where it sits in one of the collection's `slots`, and to the block entry the
 * collection sits in otherwise.
 */
function attach(found: ReadonlyArray<{ n: number; remark: string; own: boolean }>, starts: readonly number[], state: State): YamlComment[] {
  const trailed = new Set<string>();
  return found.map(({ n, remark, own }) => {
    const slot = state.slots.get(n);
    // A line that holds nothing but the comment was cut down to nothing as one.
    if (slot !== undefined && slot.trailing === (state.lines[n - 1]?.text !== "")) return { line: n, text: remark, ...slot };
    if (!own) {
      const start = starts.filter((line) => line <= n).pop();
      const pointer = start === undefined ? undefined : state.entries.get(start);
      if (pointer !== undefined && !trailed.has(pointer)) {
        trailed.add(pointer);
        return { line: n, text: remark, pointer, trailing: true };
      }
      if (pointer !== undefined) return { line: n, text: remark, pointer, trailing: false };
    }
    return { line: n, text: remark, pointer: entryBelow(n, starts, state), trailing: false };
  });
}

function parseDocument(state: State): unknown {
  const first = peek(state);
  if (first === undefined) return null;
  if (first.text === DOCUMENT_START) state.index += 1;
  else if (first.text.startsWith(`${DOCUMENT_START} `)) {
    throw new YamlError(first.n, `content on the same line as "${DOCUMENT_START}"; put it on the line below`);
  }

  state.start = peek(state)?.n;
  const value = parseNode(state, 0);

  const rest = peek(state);
  if (rest === undefined) return value;
  if (rest.text === DOCUMENT_END) {
    state.index += 1;
    const after = peek(state);
    if (after === undefined) return value;
    throw new YamlError(after.n, `content after the "${DOCUMENT_END}" end-of-document marker`);
  }
  throw new YamlError(rest.n, "a second YAML document; schemafit reads one document per file");
}

/** Splits the text into lines and strips what the parser never looks at. */
function tokenize(text: string): Line[] {
  return text.split("\n").map((written, index) => {
    const n = index + 1;
    const raw = written.endsWith("\r") ? written.slice(0, -1) : written;
    const indent = raw.length - raw.trimStart().length;
    if (raw.slice(0, indent).includes("\t")) {
      throw new YamlError(n, "a tab in the indentation; YAML indents with spaces only");
    }
    return { n, raw, indent, ...uncomment(raw.slice(indent), "node") };
  });
}

/**
 * Where a line starts, which `tokenize` cannot know and the parser can: at a node of its own, on
 * a plain scalar the line above it began, between the entries of a flow collection opened
 * above it, or on a plain scalar the line above it began inside such a collection.
 */
type LineStart = "node" | "plain" | "flow" | "plain in flow";

/** A line's content without its trailing comment, and the comment, read from `start`. */
function uncomment(content: string, start: LineStart): Pick<Line, "text" | "comment" | "remark"> {
  const text = stripComment(content, start);
  const comment = text !== content.trimEnd();
  return { text, comment, remark: comment || text === "" ? content.slice(text.length).trim() : "" };
}

/**
 * Reads a line `tokenize` took for one starting a node again, now the parser knows it continues
 * a plain scalar or a flow collection, and puts it back where `readYaml` collects the comments.
 */
function reread(state: State, line: Line, start: Exclude<LineStart, "node">): Line {
  const again = { ...line, ...uncomment(line.raw.slice(line.indent), start) };
  state.lines[line.n - 1] = again;
  return again;
}

/**
 * The content of a line without its trailing comment. A `#` counts as one where YAML says it
 * does: at the start, or after a space, and outside a quoted scalar. A quote opens a quoted
 * scalar only where a node starts — at the start of the line, after the dash of a sequence item
 * or the colon of a key, or after the bracket or comma of a flow collection — and anywhere else
 * it is a character like any other, which is how YAML 1.2 reads a plain scalar (production 130,
 * `ns-plain-char(c)`): the quote in `description: say "hi # a note` opens nothing, and the `#`
 * after it starts a comment, as does the one after the apostrophe in `title: the user's name #
 * a comment`. Outside a flow collection a comma or a bracket is a character of a plain scalar
 * too (production 128, `ns-plain-safe-out`, against 129, `ns-plain-safe-in`), so the quotes in
 * `one, "two` and `see [the "docs` open nothing either. The `''` a single-quoted
 * scalar spells a quote with leaves that scalar open, the way `readSingleQuoted` reads it, so the
 * `#` in `title: 'don''t # here'` is a character of the string rather than the start of a
 * comment.
 *
 * A line that continues a plain scalar is on that scalar from its first character, so a quote
 * at its start opens nothing either, and one that continues a flow collection is inside it to
 * its end, so a comma there ends a plain scalar and a quote after it opens one. A line that
 * continues a plain scalar inside a flow collection is both.
 */
function stripComment(content: string, start: LineStart): string {
  // Where a node may start, inside a plain scalar, or past a quoted scalar or collection that closed.
  let at: "node" | "plain" | "after" = start === "plain" || start === "plain in flow" ? "plain" : "node";
  let depth = start === "flow" || start === "plain in flow" ? Infinity : 0;
  let quote: string | undefined;
  for (let i = 0; i < content.length; i += 1) {
    const char = content[i] ?? "";
    if (quote !== undefined) {
      if (char === "\\" && quote === '"') i += 1;
      // `''` is one quote inside the scalar, not the end of it and the start of another.
      else if (char === "'" && quote === "'" && content[i + 1] === "'") i += 1;
      else if (char === quote) {
        quote = undefined;
        at = "after";
      }
      continue;
    }
    if (char === "#" && (i === 0 || content[i - 1] === " ")) return content.slice(0, i).trimEnd();
    if (char === " ") continue;
    const next = content[i + 1];
    const inFlow = depth > 0;
    if (inFlow && char === ",") at = "node";
    else if (inFlow && (char === "]" || char === "}")) {
      depth -= 1;
      at = "after";
    }
    // The colon of a key, which a flow collection lets follow a quoted key with no space.
    else if (char === ":" && (next === undefined || next === " " || (inFlow && at === "after"))) at = "node";
    else if (at !== "node") at = "plain";
    else if (char === '"' || char === "'") quote = char;
    else if (char === "[" || char === "{") depth += 1;
    // The dash of a sequence item, after which a node starts again.
    else if (!inFlow && char === "-" && (next === undefined || next === " ")) continue;
    else at = "plain";
  }
  return content.trimEnd();
}

/** The next line that holds content, skipping the blank and comment-only ones. */
function peek(state: State): Line | undefined {
  while (state.index < state.lines.length && state.lines[state.index]?.text === "") state.index += 1;
  return state.lines[state.index];
}

function isDocumentMarker(text: string): boolean {
  return text === DOCUMENT_START || text === DOCUMENT_END || text.startsWith(`${DOCUMENT_START} `);
}

/** Whether a line starts a sequence item. A `-` not followed by a space is a plain scalar. */
function isSequenceEntry(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

/** Where a block mapping's line ends its key, or undefined when the line is not one. */
function findKeyEnd(line: Line): number | undefined {
  const { text } = line;
  if (text.startsWith('"') || text.startsWith("'")) {
    let end: number;
    try {
      const scanner: Scanner = { text, pos: 0, line };
      readQuoted(scanner);
      end = scanner.pos;
    } catch {
      return undefined;
    }
    const after = text.slice(end);
    return after === ":" || after.startsWith(": ") ? end : undefined;
  }
  // A flow collection is a node of its own, not a key, and it is the only thing a `[` or `{`
  // can start here. Anywhere else they are part of a plain scalar, which may be a key.
  if (text.startsWith("[") || text.startsWith("{")) return undefined;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ":" && (i === text.length - 1 || text[i + 1] === " ")) return i;
  }
  return undefined;
}

/** The node that starts on the next line, at `indent`. */
function parseNode(state: State, indent: number): unknown {
  const line = peek(state);
  if (line === undefined || isDocumentMarker(line.text) || line.indent < indent) return null;
  if (isSequenceEntry(line.text)) return parseSequence(state, line.indent, false);
  if (findKeyEnd(line) === undefined) {
    // Not a mapping entry, so the line is the whole node: a scalar, or a flow collection.
    state.index += 1;
    // A continuation line clears the indentation of the line the scalar starts on, not one
    // more: the `one` and `two` of a `key:` whose value is written below it line up, and the
    // two of them are the one scalar.
    return parseScalarOnLines(state, line, line.text, line.indent);
  }
  return parseMapping(state, line.indent);
}

function parseMapping(state: State, indent: number): Record<string, unknown> {
  const mapping: Record<string, unknown> = {};
  for (;;) {
    const line = peek(state);
    if (line === undefined || isDocumentMarker(line.text) || line.indent < indent) return mapping;
    if (line.indent > indent) {
      throw new YamlError(line.n, "indented further than the mapping it belongs to");
    }
    if (isSequenceEntry(line.text)) {
      throw new YamlError(line.n, 'a sequence item ("- ") where a mapping key was expected');
    }
    rejectIndicators(line, line.text);

    const end = findKeyEnd(line);
    if (end === undefined) {
      throw new YamlError(line.n, 'expected "key: value"; a key ends at a colon followed by a space');
    }
    const key = parseKey(line, line.text.slice(0, end));
    if (Object.prototype.hasOwnProperty.call(mapping, key)) {
      throw new YamlError(line.n, `duplicate key ${JSON.stringify(key)}`);
    }

    const rest = line.text.slice(end + 1).trim();
    state.index += 1;
    const outer = enter(state, line, key);
    noteQuote(state, line.text.slice(0, end), true);
    if (rest === "") state.keyBelow = { at: state.at, column: indent };
    mapping[key] = rest === "" ? parseNodeBelow(state, indent) : parseValueOnLine(state, line, rest, indent);
    state.at = outer;
  }
}

/**
 * Records the entry that starts on `line` and makes it the node being read, returning the one
 * that was. A sequence item and the first key of the mapping in it share a line, which belongs
 * to the item, so a comment above it goes above the dash.
 */
function enter(state: State, line: Line, token: string | number): string {
  const outer = state.at;
  state.at = joinPointer(outer, token);
  if (!state.entries.has(line.n)) state.entries.set(line.n, state.at);
  return outer;
}

/**
 * Records that the string at `at`, or the key of the entry there, is written between quotes,
 * where `spelled`, the scalar as the file wrote it, opens with one, and counts it towards the
 * quote the file prefers where the other quote would have held it as readily. What may follow
 * the closing quote in `spelled`, the spaces and the colon after a key, holds neither quote nor
 * an escape.
 */
function noteQuote(state: State, spelled: string, key: boolean, at = state.at): void {
  const mark = spelled[0];
  if (mark !== '"' && mark !== "'") return;
  state.quotes.push({ pointer: at, key, style: mark });
  const inside = spelled.slice(1);
  if (mark === '"' ? !/[\\']/.test(inside) : !inside.includes('"')) state.quoteVotes[mark] += 1;
}

/**
 * A mapping key, which JSON needs to be a string. A plain key YAML resolves to something else
 * is an error rather than a key stringified behind your back: `1: x` and `null: x` are the kind
 * of mistake a schema's author wants to hear about.
 */
function parseKey(line: Line, text: string): string {
  const value = parseInline(text, line);
  if (typeof value === "string") return value;
  throw new YamlError(line.n, `the key ${JSON.stringify(text)} is not a string; quote it to use it as a property name`);
}

/**
 * The value of a key with nothing after its colon, which is the block below it. A sequence may
 * sit at the key's own indentation, which is how most YAML writes one; anything else has to be
 * indented further, and a key followed by neither has an empty value.
 */
function parseNodeBelow(state: State, indent: number): unknown {
  const next = peek(state);
  if (next === undefined || isDocumentMarker(next.text) || !isSequenceEntry(next.text) || next.indent < indent) {
    return parseBlockIndentedBelow(state, indent);
  }
  state.indentSequences ??= next.indent > indent;
  state.sequences.set(state.at, { pointer: state.at, indented: next.indent > indent });
  return next.indent === indent ? parseSequence(state, indent, true) : parseBlockIndentedBelow(state, indent);
}

/**
 * The block indented further than the line above it, and nothing else. This is all an empty
 * sequence entry can take its value from: YAML 1.2 section 8.2.1 puts a collection nested in an
 * entry past the dash (productions 183 and 186, at `n+1+m`), so a dash at the entry's own
 * indentation starts the next entry rather than a sequence inside this one, and an entry left
 * with nothing is the `e-node` of production 185, which section 7.2 resolves to null.
 */
function parseBlockIndentedBelow(state: State, indent: number): unknown {
  const next = peek(state);
  if (next === undefined || isDocumentMarker(next.text) || next.indent <= indent) return null;
  return parseNode(state, next.indent);
}

/** The value written after a key's colon, or after a sequence item's dash. */
function parseValueOnLine(state: State, line: Line, rest: string, indent: number): unknown {
  if (rest.startsWith("|") || rest.startsWith(">")) return parseBlockScalar(state, line, rest, indent);
  rejectIndicators(line, rest);
  return parseScalarOnLines(state, line, rest, indent + 1);
}

/**
 * The value written on a line, together with the lines below that continue it. A plain scalar
 * runs on over every line indented to at least `minIndent`, and they are folded into it, which
 * is YAML 1.2 section 7.3.3 (production 135, `ns-plain-multi-line(n,c)`) and how a description
 * long enough to wrap is written without a block scalar. A quoted scalar runs on to its closing
 * quote instead, over lines held to the same indentation, and a flow collection to its closing
 * bracket.
 */
function parseScalarOnLines(state: State, line: Line, text: string, minIndent: number): unknown {
  if (text.startsWith('"') || text.startsWith("'")) return parseQuotedOnLines(state, line, text, minIndent);
  if (text.startsWith("[") || text.startsWith("{")) return parseFlowOnLines(state, line, text, minIndent);
  const continuation = takeContinuation(state, minIndent).map((next) => reread(state, next, "plain"));
  if (continuation[0] === undefined) return parseInline(text, line);
  const value = resolvePlain(foldPlain(line, text, continuation), line);
  if (typeof value === "string") {
    const lines = [text, ...continuation.map((next) => (next.raw.trim() === "" ? "" : next.text))];
    state.folds.push({ pointer: state.at, style: "plain", lines });
  }
  return value;
}

/**
 * A flow collection written as a block value, which YAML 1.2 lets run on over as many lines as
 * it needs before its closing bracket: between two of its entries, around a comma or a colon,
 * a line break is white space like any other (production 137, `c-flow-sequence(n,c)`, and its
 * `s-separate(n,c)`), and a comment may end any of its lines. Every line has to clear the
 * indentation of the block the collection sits in (production 197, `s-l+flow-in-block(n)`,
 * which reads it at `n+1`), which is the formatter's `type: [string,` with `"null"]` indented
 * under it. A plain scalar inside it runs on over the lines below it the same way, up to the
 * comma or bracket that ends it. Like a quoted scalar, the collection is over at its closing
 * bracket, so a line indented under it continues nothing.
 */
function parseFlowOnLines(state: State, line: Line, text: string, minIndent: number): unknown {
  const scanner: Scanner = { text, pos: 0, line, more: { state, minIndent, opened: line } };
  // A collection that starts its line below a key is that key's value, not one after a dash.
  const key = text === line.text && state.keyBelow?.at === state.at ? { column: state.keyBelow.column } : undefined;
  const value = parseFlowNode(scanner, false, state.at, key);
  if (typeof value === "object" && value !== null && Object.keys(value).length > 0) state.flow = true;
  skipSpaces(scanner);
  const after = scanner.text.slice(scanner.pos);
  if (after.startsWith("#")) state.comments.set(scanner.line.n, after);
  if (after !== "" && !after.startsWith("#")) {
    throw new YamlError(scanner.line.n, `unexpected ${JSON.stringify(after)} after the value`);
  }
  const below = takeContinuation(state, minIndent)[0];
  if (below !== undefined) {
    throw new YamlError(
      below.n,
      `${JSON.stringify(below.text)} is indented under a flow collection that already ended at its closing bracket; move the text inside the brackets, or indent the line less`,
    );
  }
  return value;
}

/**
 * A quoted scalar written as a block value, which YAML 1.2 lets run on over as many lines as it
 * needs before its closing quote (productions 116 and 125, `nb-double-multi-line(n)` and
 * `nb-single-multi-line(n)`), folded the way a plain scalar is. What follows the closing quote
 * on its line can only be a comment, and the scalar is over there: a line indented under it
 * continues nothing.
 *
 * The scalar is read off `raw`, because the comment-stripped `text` of a line inside it was cut
 * at a `#` that is a character of the string. A trailing comment on the first line means the
 * quote closed before it, so that line is read as it always was.
 */
function parseQuotedOnLines(state: State, line: Line, text: string, minIndent: number): string {
  let value: string;
  if (line.comment) {
    value = parseInline(text, line) as string;
    noteQuote(state, text, false);
  } else {
    // The value with the trailing spaces `text` gave up, which an escape before them may need.
    const written = line.raw.slice(line.raw.trimEnd().length - text.length);
    const scanner: Scanner = { text: written, pos: 0, line };
    const below = state.index;
    value = readQuoted(scanner, { state, minIndent, opened: line });
    if (scanner.line === line) noteQuote(state, written.slice(0, scanner.pos), false);
    else {
      // Recorded off the raw text, since an escape or a run of spaces inside the quotes is a
      // character of the string, which the folded value alone cannot give back.
      const middle = state.lines.slice(below, state.index - 1).map((next) => next.raw.replace(/^[ \t]+/, "").replace(/^[ \t]*$/, ""));
      const lines = [written, ...middle, scanner.text.slice(0, scanner.pos)];
      noteQuote(state, lines.join("\n"), false);
      state.folds.push({ pointer: state.at, style: written[0] === '"' ? '"' : "'", lines });
    }
    const after = scanner.text.slice(scanner.pos);
    if (/^[ \t]+#/.test(after)) state.comments.set(scanner.line.n, after.trim());
    if (!/^([ \t]*|[ \t]+#.*)$/.test(after)) {
      if (scanner.line !== line && after.trimStart().startsWith(":")) {
        throw new YamlError(
          scanner.line.n,
          `a quoted key spread over lines, from line ${line.n}; YAML holds an implicit key to a single line, so write the key on one`,
        );
      }
      throw new YamlError(scanner.line.n, `unexpected ${JSON.stringify(after.trim())} after the value`);
    }
  }
  const below = takeContinuation(state, minIndent)[0];
  if (below !== undefined) {
    throw new YamlError(
      below.n,
      `${JSON.stringify(below.text)} is indented under a quoted scalar that already ended at its closing quote; move the text inside the quotes, or indent the line less`,
    );
  }
  return value;
}

/**
 * The lines that continue a plain scalar: every line below it indented to at least `minIndent`,
 * with the empty lines in between, which fold into the scalar as its line breaks. An empty line
 * is held until a line of content follows it, so the blank line between a folded value and the
 * next key of its mapping is left where it is rather than taken into the scalar.
 */
function takeContinuation(state: State, minIndent: number): Line[] {
  const taken: Line[] = [];
  const empty: Line[] = [];
  let index = state.index;
  let end = state.index;
  while (index < state.lines.length) {
    const next = state.lines[index];
    if (next === undefined) break;
    index += 1;
    if (next.text === "") {
      empty.push(next);
      continue;
    }
    if (next.indent < minIndent || isDocumentMarker(next.text)) break;
    taken.push(...empty, next);
    for (const line of empty) if (line.raw.trim() === "") state.content.add(line.n);
    empty.length = 0;
    end = index;
  }
  state.index = end;
  return taken;
}

/**
 * A plain scalar and the lines continuing it, folded into one string the way `>` folds a block
 * scalar: one line break becomes a space, and a run of them becomes one fewer newline. Every
 * line gives up its indentation and its trailing spaces, which section 7.3.3 leaves out of the
 * content, so a line of nothing but spaces counts as an empty one.
 *
 * A continuation line may hold what a plain scalar cannot start with — the `*` of `the
 * *important* part` is a character of the string rather than an alias — because only the first
 * character of the whole scalar is read as an indicator. The same goes for a `-`: a `- one`
 * indented under a value that is already there continues it, so `things` over `- one` is the
 * string "things - one" and not a sequence, which is what every YAML reader makes of it.
 */
function foldPlain(line: Line, first: string, continuation: readonly Line[]): string {
  if (line.comment) throw commentInsidePlain(line);
  rejectPlainColon(line, first);
  const content: string[] = [first];
  for (const [index, next] of continuation.entries()) {
    if (next.raw.trim() === "") {
      content.push("");
      continue;
    }
    // A comment-only line, which is a comment between two lines of the scalar.
    if (next.text === "") throw commentInsidePlain(next);
    // A comment on the last line ends a scalar that was ending there anyway.
    if (next.comment && index < continuation.length - 1) throw commentInsidePlain(next);
    rejectPlainColon(next, next.text);
    content.push(next.text);
  }
  return fold(content);
}

/**
 * A comment ends the plain scalar on its line, so the line below it continues nothing: the
 * folding of YAML 1.2 production 74 (`s-flow-folded`) takes the empty lines between two lines
 * of a plain scalar and no comment at all.
 */
function commentInsidePlain(line: Line): YamlError {
  return new YamlError(
    line.n,
    'a comment inside a plain scalar spread over lines; YAML folds no comment into a scalar, so move the comment above the scalar, or write the scalar as a block scalar ("|" for the lines as they are, ">" to fold them into one)',
  );
}

/**
 * A plain scalar cannot hold a colon followed by a space: that is the mapping key YAML reads
 * there, and the line already had its chance to be one.
 */
function rejectPlainColon(line: Line, text: string): void {
  if (!/:(\s|$)/.test(text)) return;
  throw new YamlError(
    line.n,
    `the plain scalar ${JSON.stringify(text)} holds a colon followed by a space; quote it if it is text, or put the nested mapping on its own indented line`,
  );
}

/**
 * A block sequence. `atKeyIndent` says it sits at the indentation of the mapping key that opened
 * it, which YAML 1.2 section 8.2.3 allows because people perceive the dash as indentation, so
 * "nested block sequences may be indented by one less space to compensate" (production 201,
 * `seq-space(n,BLOCK-OUT) ::= l+block-sequence(n-1)`). It is the spelling PyYAML's dumper writes.
 * The next key of that mapping then sits at the sequence's own indentation, so a line there that
 * is not an entry ends the sequence and the mapping reads it. The exception the
 * same section names — "except, of course, if nested inside another block sequence" — is where
 * `atKeyIndent` is false: no mapping can own such a line there, so it stays an error naming it.
 */
function parseSequence(state: State, indent: number, atKeyIndent: boolean): unknown[] {
  // A key's value was recorded with its indentation before it was read.
  if (!state.sequences.has(state.at)) state.sequences.set(state.at, { pointer: state.at });
  const items: unknown[] = [];
  for (;;) {
    const line = peek(state);
    if (line === undefined || isDocumentMarker(line.text) || line.indent < indent) return items;
    if (line.indent > indent) {
      throw new YamlError(line.n, "indented further than the sequence it belongs to");
    }
    if (!isSequenceEntry(line.text)) {
      if (atKeyIndent) return items;
      throw new YamlError(line.n, 'expected a sequence item ("- ")');
    }

    const after = line.text.slice(1);
    const rest = after.trim();
    const outer = enter(state, line, items.length);
    if (rest === "") {
      state.index += 1;
      items.push(parseBlockIndentedBelow(state, indent));
    } else {
      const contentIndent = indent + 1 + (after.length - after.trimStart().length);
      if (isSequenceEntry(rest) || findKeyEnd({ ...line, text: rest }) !== undefined) {
        // Blanking the dash leaves the mapping entry or nested item it starts on the column it
        // sits in, so the block that continues below it parses like any other.
        state.lines[state.index] = { ...line, indent: contentIndent, text: rest };
        items.push(parseNode(state, contentIndent));
      } else {
        state.index += 1;
        items.push(parseValueOnLine(state, line, rest, indent));
      }
    }
    state.at = outer;
  }
}

/**
 * A literal (`|`) or folded (`>`) block scalar: the lines below the key that are indented
 * further than it. The default chomping keeps one trailing newline and `-` strips it; `+`,
 * which keeps every trailing newline, is refused rather than approximated.
 *
 * The block's indentation is that of its first line of content, unless the header gives it
 * with an indentation indicator: a digit from 1 to 9, before or after the chomping indicator,
 * which YAML 1.2 section 8.1.1.1 adds to "the indentation level of the block scalar" — the
 * column of the key, or of the dash for a sequence item. It is the only way to write a block
 * whose first line of content is itself indented, so what that line holds past the indicated
 * indentation is content like any other line's.
 *
 * What a line is here is read off `raw`, not off the comment-stripped `text` the rest of the
 * parser works from: a block scalar is scalar content, and YAML has no comments inside it
 * (YAML 1.2 section 6.6, "Outside scalar content, comments may appear on a line of their
 * own"), so a `#` in these lines is a character of the string. A line is empty for the block
 * only when it holds nothing but spaces, and any other line sets the block's indentation or
 * ends it, whatever it looks like.
 */
function parseBlockScalar(state: State, line: Line, header: string, indent: number): string {
  const match = /^([|>])(?:([1-9])([-+]?)|([-+]?)([1-9]?))$/.exec(header);
  if (match === null) {
    throw new YamlError(
      line.n,
      `the block scalar header ${JSON.stringify(header)} is not supported; use "|" or ">", followed by "-" to strip the final line break or a digit from 1 to 9 to give the indentation, and quote a scalar that starts with "|" or ">"`,
    );
  }
  const style = match[1];
  const indicator = match[2] ?? match[5];
  const chomping = match[3] ?? match[4];
  if (chomping === "+") {
    throw new YamlError(line.n, 'the "keep" chomping indicator ("+") is not supported; use "|" or "|-"');
  }

  const content: string[] = [];
  let blockIndent = indicator ? indent + Number(indicator) : undefined;
  // The empty lines above the block's first line of content, held until that line fixes the
  // indentation they are measured against.
  const leadingEmpty: Line[] = [];
  // The line of `content[0]`: the block takes every line from here on until it ends.
  const first = state.index;
  while (state.index < state.lines.length) {
    const next = state.lines[state.index];
    if (next === undefined) break;
    // A line of nothing but spaces never ends the block, however little it is indented.
    const blank = next.raw.trim() === "";
    if (!blank && next.indent <= indent) break;
    if (!blank && blockIndent === undefined) {
      blockIndent = next.indent;
      rejectDeepLeadingEmpty(leadingEmpty, blockIndent);
    }
    if (blockIndent === undefined) {
      leadingEmpty.push(next);
      content.push("");
      state.content.add(next.n);
      state.index += 1;
      continue;
    }
    if (!blank && next.indent < blockIndent) {
      if (indicator) throw lessThanIndicated(next, blockIndent, header);
      break;
    }
    // Whatever a line holds past the block's indentation is content, spaces included, so a
    // line of nothing but spaces is a more indented line too where it has some to spare.
    content.push(next.raw.slice(blockIndent));
    state.content.add(next.n);
    state.index += 1;
  }

  // Chomping drops the trailing empty lines, and a line is empty only when nothing of it is
  // left past the block's indentation: one that holds spaces beyond it holds them as content,
  // which neither the clip nor the strip indicator takes away.
  // Those lines are space between the scalar and the entry below it, not lines of the scalar.
  while (content.length > 0 && content[content.length - 1] === "") {
    content.pop();
    const dropped = state.lines[first + content.length];
    if (dropped !== undefined) state.content.delete(dropped.n);
  }
  if (content.length === 0) return "";

  if (style === ">") state.folds.push({ pointer: state.at, style: ">", lines: [...content] });
  const text = style === "|" ? content.join("\n") : fold(content);
  return chomping === "-" ? text : `${text}\n`;
}

/**
 * A line inside a block scalar indented less than its indentation indicator says, which YAML
 * 1.2 section 8.1.1.1 calls an error ("The text is less indented than the indicated level")
 * rather than the end of the block: the line is still indented under the key.
 */
function lessThanIndicated(line: Line, blockIndent: number, header: string): YamlError {
  return new YamlError(
    line.n,
    `a line inside a block scalar indented less (${line.indent}) than its header ${JSON.stringify(header)} says its content is (${blockIndent}); indent the line further, or lower the indentation indicator`,
  );
}

/**
 * A block scalar takes its indentation from its first line of content, and YAML 1.2 section
 * 8.1.1.1 calls it "an error for any of the leading empty lines to contain more spaces than
 * the first non-empty line". Such a line is ambiguous about where the content starts, so it is
 * refused rather than read one of the two ways.
 */
function rejectDeepLeadingEmpty(leadingEmpty: readonly Line[], blockIndent: number): void {
  for (const empty of leadingEmpty) {
    if (empty.raw.length > blockIndent) {
      throw new YamlError(
        empty.n,
        `a blank line inside a block scalar holding more spaces (${empty.raw.length}) than the block's first line of content is indented (${blockIndent}); leave it empty`,
      );
    }
  }
}

/**
 * Folding, as `>` and a plain scalar spread over lines both define it: the single line break
 * between two lines becomes a space, and a run of breaks becomes one fewer newline, so one
 * blank line separates two paragraphs by one.
 *
 * A line that still begins with a space once the block's indentation is off is a *more
 * indented* line, which YAML 1.2 section 8.1.3 leaves unfolded: "folding does not apply to
 * line breaks surrounding text lines that contain leading white space", so the break on either
 * side of one is kept as a newline and the blank lines beside it each add one more. That is
 * how a list or an indented example written inside a `>` description survives folding. A plain
 * scalar has no such line, because every line of one gives up its indentation, so the rule
 * costs it nothing.
 */
function fold(content: readonly string[]): string {
  let folded = "";
  let breaks = 0;
  let started = false;
  let previousIndented = false;
  for (const current of content) {
    if (current === "") {
      breaks += 1;
      continue;
    }
    const indented = current.startsWith(" ");
    if (!started) folded += "\n".repeat(breaks);
    else if (indented || previousIndented) folded += "\n".repeat(breaks + 1);
    else folded += breaks > 0 ? "\n".repeat(breaks) : " ";
    folded += current;
    breaks = 0;
    started = true;
    previousIndented = indented;
  }
  return folded;
}

/** Everything written on one line: a scalar, or a flow collection and what is nested in it. */
function parseInline(text: string, line: Line): unknown {
  const scanner: Scanner = { text, pos: 0, line };
  const value = parseFlowNode(scanner, false);
  skipSpaces(scanner);
  if (scanner.pos < scanner.text.length) {
    throw new YamlError(line.n, `unexpected ${JSON.stringify(scanner.text.slice(scanner.pos))} after the value`);
  }
  return value;
}

/**
 * A node inside a flow collection, or one that starts on a line of its own. Given `at`, the JSON
 * Pointer of a node written in block context, the collections it opens are recorded there, and
 * given `key`, the key it is the value of, how far below that key one sits.
 */
function parseFlowNode(scanner: Scanner, inFlow: boolean, at?: string, key?: FlowKey): unknown {
  if (inFlow) skipSeparation(scanner);
  else skipSpaces(scanner);
  switch (scanner.text[scanner.pos]) {
    case undefined:
      return null;
    case "[":
      return recordFlow(scanner, "sequence", at, key, (shape) => parseFlowSequence(scanner, at, shape));
    case "{":
      return recordFlow(scanner, "mapping", at, key, (shape) => parseFlowMapping(scanner, at, shape));
    case '"':
    case "'":
      return readQuotedOver(scanner, at);
    default:
      return resolvePlain(readPlain(scanner, inFlow, at), scanner.line);
  }
}

/**
 * A quoted scalar inside a flow collection or starting a line of its own, which inside a flow
 * collection written in block context runs on over the lines below to its closing quote. One
 * that does is recorded at `at` with the lines it was written on, read off the raw text as one in
 * block context is, for a rewrite to wrap where the file did, when its lines below the first line
 * up.
 */
function readQuotedOver(scanner: Scanner, at: string | undefined): string {
  const opened = scanner.line;
  const start = scanner.pos;
  const written = scanner.text.slice(start);
  const { more } = scanner;
  const below = more?.state.index ?? 0;
  const value = readQuoted(scanner, more);
  if (more === undefined || at === undefined) return value;
  if (scanner.line === opened) {
    noteQuote(more.state, scanner.text.slice(start, scanner.pos), false, at);
    return value;
  }
  const between = more.state.lines.slice(below, more.state.index - 1);
  const middle = between.map(({ raw }) => raw.replace(/^[ \t]+/, "").replace(/^[ \t]*$/, ""));
  const lines = [written, ...middle, scanner.text.slice(0, scanner.pos)];
  noteQuote(more.state, lines.join("\n"), false, at);
  const indents = new Set([...between.filter(({ raw }) => raw.trim() !== "").map(({ indent }) => indent), scanner.line.indent]);
  const indent = [...indents][0]! - baseOf(more.opened);
  if (indents.size > 1 || indent <= 0) return value;
  const width = foldWidth(opened, lines, baseOf(more.opened), indent);
  more.state.folds.push({ pointer: at, style: written[0] === '"' ? '"' : "'", lines, indent, width });
  more.state.held.add(at);
  return value;
}

/**
 * The key a flow collection is the value of: the line it is on, unless that is a block mapping's
 * key on a line above the collection, and the column it starts at.
 */
interface FlowKey {
  line?: Line;
  column: number;
}

/**
 * Where the entries of a flow collection and its closing bracket are: each entry by the lines it
 * starts and ends on, and the entries and the bracket by their column where they are the first
 * thing on their line and undefined where they are not, and whether a comma follows its last entry.
 * An entry is `held` where a rewrite can write it on the lines the file did: one on a single line,
 * and a collection wrapped over lines or a plain or quoted scalar spread over them that opens on
 * the line the entry starts on, recorded as such. Each entry has the JSON Pointer of its value
 * where the collection has one, says whether that value is a collection with something in it, and
 * when it `started` and `ended` among the flow entries of the document, nested ones included.
 */
interface FlowShape {
  entries: Array<{
    column: number | undefined;
    from: Line;
    to: Line;
    held: boolean;
    pointer?: string;
    collection: boolean;
    started: number;
    ended: number;
  }>;
  close?: number;
  /** The line its closing bracket is on. */
  closed?: Line;
  trailing: boolean;
}

/**
 * A flow collection read by `read`, recorded at `at` for a rewrite to keep on its lines when it
 * has something in it and closes on the line it opens on, is spread one entry to a line, each
 * entry and the closing bracket starting a line of its own at the same column, or is wrapped
 * over lines with each entry held on the lines it is on and every line that starts with an entry
 * starting it at the same column. A collection spread over lines any other way is left out,
 * since a rewrite has no way to write it where the file wrote it.
 */
function recordFlow<T extends object>(
  scanner: Scanner,
  kind: YamlFlow["kind"],
  at: string | undefined,
  key: FlowKey | undefined,
  read: (shape: FlowShape) => T,
): T {
  const { line } = scanner;
  const padded = scanner.text[scanner.pos + 1] === " ";
  const below = key !== undefined && key.line !== line && startsLine(scanner) ? line.indent - key.column : undefined;
  const state = scanner.more?.state;
  const flows = state?.flows;
  const index = flows?.length ?? 0;
  const shape: FlowShape = { entries: [], trailing: false };
  const value = read(shape);
  if (flows === undefined || at === undefined || Object.keys(value).length === 0) return value;
  const spread = scanner.line === line ? undefined : spreadOf(shape, line);
  const wrap = scanner.line === line || spread !== undefined ? undefined : wrapOf(shape, line, scanner.more?.opened ?? line);
  if (scanner.line !== line && spread === undefined && wrap === undefined) return value;
  const flow: YamlFlow = { pointer: at, kind, padded: padded && spread === undefined, width: line.indent + line.text.length };
  if (below !== undefined && below > 0) flow.below = below;
  if (spread !== undefined) {
    flow.spread = spread;
    if (state !== undefined) slotComments(shape, line, state);
  }
  if (wrap !== undefined) {
    flow.wrap = wrap;
    state?.held.add(at);
    state?.wrapped.push({ pointer: at, opened: line, entries: shape.entries });
  }
  // Ahead of the collections nested in it, which were recorded as they closed, so the list
  // keeps the order the file writes them in.
  flows.splice(index, 0, flow);
  return value;
}

/**
 * Where a comment inside a collection spread one entry to a line, which opened on `opened`, belongs
 * to one of its entries: on a line of its own, to the entry below it, and after an entry, to that
 * entry, where it follows the entry's value on the line that value ends on, or for a collection,
 * on the line it starts on, which a rewrite writes as the entry's first. The slots of a collection
 * nested in it, recorded as that one closed, stay its own. A comment anywhere else, such as one
 * below the last entry or after the closing bracket of a collection that is an entry, has no slot,
 * and stays with the block entry the collection sits in.
 */
function slotComments(shape: FlowShape, opened: Line, state: State): void {
  const slot = (n: number, pointer: string, trailing: boolean): void => {
    if (!state.slots.has(n)) state.slots.set(n, { pointer, trailing });
  };
  let previous = opened.n;
  for (const { from, to, pointer, collection } of shape.entries) {
    if (pointer === undefined) return;
    for (let n = previous + 1; n < from.n; n += 1) slot(n, pointer, false);
    slot(collection ? from.n : to.n, pointer, true);
    previous = to.n;
  }
}

/**
 * Where a comment inside a collection wrapped over lines belongs to one of its entries, once every
 * collection has been read: on a line of its own, to the entry that starts the line below it, and
 * after a line, to the entry that ends last on that line, at whatever depth, where no entry opens
 * after it there to run on below. A rewrite writes such a comment at the end of the line its entry
 * ends on, and starts the next entry on a line of its own. A comment after an opening bracket that
 * ends its line, such as the `enum: [` PyYAML leaves at the end of a line, belongs to the
 * collection the bracket opens, which a rewrite opens at the end of a line again, unless a block
 * entry starts on that line and so has the comment for its own. A comment after a closing bracket
 * on a line of its own has no slot, and neither has one in a collection wrapped inside a
 * collection spread one entry to a line, which keeps the slots it has: they stay with the block
 * entry the collection sits in.
 */
function slotWrapped(state: State): void {
  const spread = state.flows.filter(({ spread }) => spread !== undefined).map(({ pointer }) => `${pointer}/`);
  const wrapped = state.wrapped.filter(({ pointer }) => !spread.some((outer) => pointer.startsWith(outer)));
  const slot = (n: number, pointer: string, trailing: boolean, bracket?: YamlComment["bracket"]): void => {
    if (!state.slots.has(n)) state.slots.set(n, { pointer, trailing, ...(bracket === undefined ? {} : { bracket }) });
  };
  for (const { pointer: at, opened, entries } of wrapped) {
    // Its first entry starts below the line it opens on, so its opening bracket ends that line.
    const opens = entries[0] !== undefined && entries[0].from.n > opened.n;
    if (opens && !state.entries.has(opened.n)) slot(opened.n, at, true, "opening");
    let previous = opened.n;
    for (const { from, to, pointer } of entries) {
      if (pointer === undefined) break;
      for (let n = previous + 1; n < from.n; n += 1) slot(n, pointer, false);
      previous = to.n;
    }
  }
  const entries = wrapped.flatMap(({ entries }) => entries);
  const last = new Map<number, FlowShape["entries"][number]>();
  for (const entry of entries) {
    if ((last.get(entry.to.n)?.ended ?? 0) < entry.ended) last.set(entry.to.n, entry);
  }
  for (const [n, { pointer, ended }] of last) {
    const opens = entries.some(({ from, started }) => from.n === n && started > ended);
    if (pointer !== undefined && !opens) slot(n, pointer, true);
  }
}

/** The next step in the order the flow entries of the document start and end in. */
function tick(scanner: Scanner): number {
  const state = scanner.more?.state;
  if (state === undefined) return 0;
  state.events += 1;
  return state.events;
}

/** Whether a value is a collection with something in it, which an empty `[]` or `{}` is not. */
function isCollection(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

/**
 * Whether the node just read at `pointer`, spread over lines, was recorded as a collection
 * wrapped over lines or as a plain or quoted scalar spread over them inside a flow collection,
 * which a rewrite writes on those lines again.
 */
function heldOver(scanner: Scanner, pointer: string | undefined): boolean {
  return pointer !== undefined && (scanner.more?.state.held.has(pointer) ?? false);
}

/** Whether the scanner is at the first thing written on its line. */
function startsLine(scanner: Scanner): boolean {
  return scanner.pos === 0 && scanner.text === scanner.line.text;
}

/**
 * How a collection is spread one entry to a line, measured from where its opening line starts:
 * past the dash of a sequence item, whose content YAML reads at the column it starts in. Undefined
 * for a collection whose entries do not each start a line at one column, or whose closing bracket
 * does not start one.
 */
function spreadOf(shape: FlowShape, opened: Line): YamlSpread | undefined {
  const [first, ...rest] = shape.entries.map(({ column }) => column);
  if (first === undefined || shape.close === undefined || rest.some((start) => start !== first)) return undefined;
  const base = baseOf(opened);
  const entries = first - base;
  const close = shape.close - base;
  return entries > 0 && close >= 0 ? { entries, close, trailing: shape.trailing } : undefined;
}

/**
 * How a collection that opened on `opened` is wrapped over lines, measured from where `frame`
 * starts, the line the outermost flow collection holding it opens on. Undefined for one with an
 * entry spread over lines in a way a rewrite cannot write again, a line that starts inside it with
 * no entry, two lines starting with an entry at different columns, or such a line no further in
 * than `frame`, and for a closing bracket that neither starts a line nor follows the last entry,
 * as a comma at the start of a line would leave it.
 */
function wrapOf(shape: FlowShape, opened: Line, frame: Line): YamlWrap | undefined {
  const { entries, closed } = shape;
  if (closed === undefined || entries.some(({ held }) => !held)) return undefined;
  const lines: number[] = [];
  // The line the last entry ended on, which the next one follows it on unless it starts a line.
  let line = opened;
  let count = 0;
  let column: number | undefined;
  for (const entry of entries) {
    if (entry.from === line) count += 1;
    else {
      if (entry.column === undefined || (column !== undefined && entry.column !== column)) return undefined;
      lines.push(count);
      count = 1;
      column = entry.column;
    }
    line = entry.to;
  }
  lines.push(count);
  const base = baseOf(frame);
  // A collection none of whose entries starts a line is spread over lines only by an entry inside it.
  if (column === undefined ? entries.every(({ from, to }) => from === to) : column <= base) return undefined;
  if (shape.close === undefined ? closed !== line : shape.close < base) return undefined;
  const width = Math.max(...[opened, ...entries.map(({ from }) => from), closed].map(({ indent, text }) => indent + text.length)) - base;
  const wrap: YamlWrap = { lines, trailing: shape.trailing, width };
  if (column !== undefined) wrap.entries = column - base;
  if (shape.close !== undefined) wrap.close = shape.close - base;
  return wrap;
}

/** The column the line a collection opens on starts at, past the dash of a sequence item. */
function baseOf(opened: Line): number {
  return opened.indent + (/^(?:-[ ]+)*/.exec(opened.text)?.[0].length ?? 0);
}

/** Notes where the closing bracket the scanner is at starts, and whether a comma came before it. */
function closeShape(shape: FlowShape | undefined, scanner: Scanner, trailing: boolean): void {
  if (shape === undefined) return;
  shape.close = startsLine(scanner) ? scanner.line.indent : undefined;
  shape.closed = scanner.line;
  shape.trailing = trailing;
}

function parseFlowSequence(scanner: Scanner, at?: string, shape?: FlowShape): unknown[] {
  scanner.pos += 1;
  const items: unknown[] = [];
  skipSeparation(scanner);
  if (scanner.text[scanner.pos] === "]") {
    scanner.pos += 1;
    return items;
  }
  for (;;) {
    const from = scanner.line;
    const column = startsLine(scanner) ? from.indent : undefined;
    const pointer = at === undefined ? undefined : joinPointer(at, items.length);
    const started = tick(scanner);
    const item = parseFlowNode(scanner, true, pointer);
    items.push(item);
    const before = scanner.line;
    const held = before === from || heldOver(scanner, pointer);
    const collection = isCollection(item);
    shape?.entries.push({ column, from, to: before, held, ...(pointer === undefined ? {} : { pointer }), collection, started, ended: tick(scanner) });
    skipSeparation(scanner);
    const char = scanner.text[scanner.pos];
    if (char === "]") closeShape(shape, scanner, false);
    scanner.pos += 1;
    if (char === "]") return items;
    if (char !== ",") throw flowError(scanner, '"," or "]"', "]", before);
    noteSeparator(scanner);
    skipSeparation(scanner);
    // A trailing comma, which YAML allows and JSON does not.
    if (scanner.text[scanner.pos] === "]") {
      closeShape(shape, scanner, true);
      scanner.pos += 1;
      return items;
    }
  }
}

function parseFlowMapping(scanner: Scanner, at?: string, shape?: FlowShape): Record<string, unknown> {
  scanner.pos += 1;
  const mapping: Record<string, unknown> = {};
  skipSeparation(scanner);
  if (scanner.text[scanner.pos] === "}") {
    scanner.pos += 1;
    return mapping;
  }
  for (;;) {
    skipSeparation(scanner);
    const from = scanner.line;
    const start = startsLine(scanner) ? { line: from, column: from.indent } : undefined;
    const started = tick(scanner);
    const keyStart = scanner.pos;
    const key = parseFlowKey(scanner);
    noteSeparator(scanner);
    if (Object.prototype.hasOwnProperty.call(mapping, key)) {
      throw new YamlError(scanner.line.n, `duplicate key ${JSON.stringify(key)}`);
    }
    const pointer = at === undefined ? undefined : joinPointer(at, key);
    const state = scanner.more?.state;
    if (state !== undefined && pointer !== undefined) noteQuote(state, scanner.text.slice(keyStart, scanner.pos), true, pointer);
    // Where the value starts, which for one written on the line below its key is not where the entry does.
    skipSeparation(scanner);
    const opens = scanner.line;
    const item = parseFlowNode(scanner, true, pointer, start);
    mapping[key] = item;
    const before = scanner.line;
    const held = before === from || (opens === from && heldOver(scanner, pointer));
    const collection = isCollection(item);
    shape?.entries.push({ column: start?.column, from, to: before, held, ...(pointer === undefined ? {} : { pointer }), collection, started, ended: tick(scanner) });
    skipSeparation(scanner);
    const char = scanner.text[scanner.pos];
    if (char === "}") closeShape(shape, scanner, false);
    scanner.pos += 1;
    if (char === "}") return mapping;
    if (char !== ",") throw flowError(scanner, '"," or "}"', "}", before);
    noteSeparator(scanner);
    skipSeparation(scanner);
    if (scanner.text[scanner.pos] === "}") {
      closeShape(shape, scanner, true);
      scanner.pos += 1;
      return mapping;
    }
  }
}

/** A flow mapping's key, which ends at its colon. */
function parseFlowKey(scanner: Scanner): string {
  const start = scanner.pos;
  const char = scanner.text[scanner.pos];
  let key: unknown;
  if (char === '"' || char === "'") key = readQuoted(scanner);
  else {
    // A key that starts with a ":" runs on to the colon after it, for the error to name it.
    const indicator = FLOW_INDICATOR_START.test(scanner.text.slice(scanner.pos));
    let end = scanner.pos + (indicator ? 1 : 0);
    while (end < scanner.text.length && scanner.text[end] !== ":") end += 1;
    const text = scanner.text.slice(scanner.pos, end).trim();
    if (indicator) throw flowIndicatorError(scanner.line, text);
    key = resolvePlain(text, scanner.line);
    scanner.pos = end;
  }
  skipSpaces(scanner);
  if (scanner.text[scanner.pos] !== ":") {
    throw new YamlError(scanner.line.n, `expected ":" after the key ${JSON.stringify(scanner.text.slice(start, scanner.pos))} of a flow mapping`);
  }
  scanner.pos += 1;
  if (typeof key !== "string") {
    throw new YamlError(scanner.line.n, `the key ${JSON.stringify(scanner.text.slice(start, scanner.pos - 1).trim())} is not a string; quote it to use it as a property name`);
  }
  return key;
}

/**
 * Counts the comma or the key's colon the scanner has just passed as `tight` or `spaced`, as
 * `YamlLayout.tight` reads them, where something follows it on its line.
 */
function noteSeparator(scanner: Scanner): void {
  const separators = scanner.more?.state.separators;
  const next = scanner.text[scanner.pos];
  if (separators === undefined || next === undefined) return;
  if (next === " " || next === "\t") separators.spaced += 1;
  else separators.tight += 1;
}

/**
 * Why a flow collection stopped making sense: unterminated, or something else where a comma
 * was. Something on a line below the entry it follows, which a plain scalar would have run on
 * to, is most likely an entry whose comma was left off, so the error says where to put one.
 */
function flowError(scanner: Scanner, expected: string, close: string, entryLine: Line): YamlError {
  if (scanner.pos > scanner.text.length) {
    const opened = scanner.more?.opened ?? scanner.line;
    return new YamlError(opened.n, `a flow collection with no closing "${close}"`);
  }
  const found = JSON.stringify(scanner.text.slice(scanner.pos - 1));
  if (scanner.line !== entryLine) {
    return new YamlError(
      scanner.line.n,
      `expected ${expected} in a flow collection, found ${found} on the line below the entry before it; put a comma after the entry above if they are two`,
    );
  }
  return new YamlError(scanner.line.n, `expected ${expected} in a flow collection, found ${found}`);
}

function skipSpaces(scanner: Scanner): void {
  while (scanner.pos < scanner.text.length && /\s/.test(scanner.text[scanner.pos] ?? "")) scanner.pos += 1;
}

/**
 * The white space between two tokens of a flow collection, which for one written in block
 * context takes in the line breaks, the empty lines, and the comments, up to the next line
 * that holds content (`s-separate(n,c)`, production 80). A line indented less than the block
 * the collection sits in is an error rather than the end of it, because only the closing
 * bracket ends one, and the likeliest reason for such a line is a bracket left open above it.
 */
function skipSeparation(scanner: Scanner): void {
  for (;;) {
    skipSpaces(scanner);
    const { text, pos } = scanner;
    // A line a quoted scalar ran on to is read as written, comment and all.
    if (text[pos] === "#" && (pos === 0 || /\s/.test(text[pos - 1] ?? ""))) {
      scanner.more?.state.comments.set(scanner.line.n, text.slice(pos).trimEnd());
      scanner.pos = text.length;
    }
    if (scanner.pos < scanner.text.length || scanner.more === undefined) return;
    const { state, minIndent, opened } = scanner.more;
    const skipped = state.index;
    const next = peek(state);
    // A comment on a line of its own between two entries of the collection is a comment on
    // the value the collection is, like one after an entry, not on the key below it.
    for (const line of state.lines.slice(skipped, state.index)) {
      if (line.remark !== "") state.comments.set(line.n, line.remark);
      else state.content.add(line.n);
    }
    if (next === undefined) return;
    if (next.indent === 0 && isDocumentMarker(next.text)) {
      throw new YamlError(next.n, `a document marker inside the flow collection opened on line ${opened.n}; close the collection above it`);
    }
    const close = next.text[0];
    if (next.indent < minIndent && (close === "]" || close === "}")) {
      throw new YamlError(
        next.n,
        `the closing "${close}" of the flow collection opened on line ${opened.n} is not indented further than the block the collection sits in, which YAML asks of every line of it; indent it further`,
      );
    }
    if (next.indent < minIndent) {
      throw new YamlError(
        next.n,
        `a line inside the flow collection opened on line ${opened.n} indented less than the collection's block; close the collection on the line it belongs to, or indent this line further`,
      );
    }
    state.index += 1;
    const inside = reread(state, next, "flow");
    scanner.text = inside.text;
    scanner.pos = 0;
    scanner.line = inside;
  }
}

/**
 * A plain scalar: everything up to what ends it, which inside a flow collection is more. Inside a
 * flow collection written over lines it runs on over the lines below that continue it, and they
 * are folded into it as they are outside one. A scalar carrying a colon followed by a space is a
 * mapping written where YAML cannot read it as such, and it is refused rather than read as the
 * text it is not.
 */
function readPlain(scanner: Scanner, inFlow: boolean, at?: string): string {
  const opened = scanner.line;
  const content = [readPlainLine(scanner, inFlow)];
  const more = inFlow ? scanner.more : undefined;
  if (more === undefined) return content[0] ?? "";
  const indents = new Set<number>();
  // Only a scalar that runs to the end of its line can carry on below it.
  while (scanner.pos === scanner.text.length) {
    const empty = nextPlainLine(scanner, more);
    if (empty === undefined) break;
    indents.add(scanner.line.indent);
    content.push(...Array.from({ length: empty }, () => ""), readPlainLine(scanner, inFlow, opened));
  }
  // Recorded for a rewrite to wrap where the file did, when its lines below the first line up.
  const [column] = indents;
  const indent = column === undefined ? 0 : column - baseOf(more.opened);
  if (at !== undefined && indents.size === 1 && indent > 0) {
    const width = foldWidth(opened, content, baseOf(more.opened), indent);
    more.state.folds.push({ pointer: at, style: "plain", lines: [...content], indent, width });
    more.state.held.add(at);
  }
  return fold(content);
}

/**
 * How many columns past `base` the longest line of a scalar spread over lines inside a flow
 * collection ends: the first, which runs on to the end of `opened`, the line it opens on, since
 * only a scalar that does carries on below it, or one of the lines below, which all start
 * `indent` columns past `base`.
 */
function foldWidth(opened: Line, lines: readonly string[], base: number, indent: number): number {
  return Math.max(opened.indent + opened.text.length - base, ...lines.slice(1).map((line) => indent + line.trimEnd().length));
}

/**
 * The part of a plain scalar written on the scanner's line, from where the scanner is. Given
 * `opened`, the line the scalar started on above it, a colon followed by a space is more likely
 * the key of an entry whose comma was left off the line above than text, so the error says so.
 */
function readPlainLine(scanner: Scanner, inFlow: boolean, opened?: Line): string {
  let end = scanner.pos;
  while (end < scanner.text.length) {
    const char = scanner.text[end] ?? "";
    if (inFlow && ",[]{}".includes(char)) break;
    if (char === "#" && /\s/.test(scanner.text[end - 1] ?? "")) break;
    end += 1;
  }
  const text = scanner.text.slice(scanner.pos, end).trimEnd();
  scanner.pos = end;
  if (opened === undefined && inFlow && FLOW_INDICATOR_START.test(text)) throw flowIndicatorError(scanner.line, text);
  if (opened === undefined) rejectPlainColon(scanner.line, text);
  else if (/:(\s|$)/.test(text)) {
    throw new YamlError(
      scanner.line.n,
      `the plain scalar from line ${opened.n} runs on to this line inside a flow collection, and ${JSON.stringify(text)} holds a colon followed by a space; put a comma after the entry above if this line starts an entry of its own, or quote the scalar if it is text`,
    );
  }
  return text;
}

/**
 * A plain scalar inside a flow collection that starts with a `?` or `:` (`FLOW_INDICATOR_START`),
 * which this reader would read as the text YAML 1.2 makes of it and PyYAML as a mapping or not at
 * all. A file that holds one means something else to the tool that wrote it, and a misread schema
 * is worse than an error.
 */
function flowIndicatorError(line: Line, text: string): YamlError {
  const reading = text[0] === "?" ? "a mapping key" : "a mapping value";
  return new YamlError(
    line.n,
    `the plain scalar ${JSON.stringify(text)} starts with "${text[0]}" inside a flow collection, where YAML 1.2 reads it as text and PyYAML and libyaml as ${reading}; quote it if it is text`,
  );
}

/**
 * Moves the scanner on to the next line of a plain scalar inside a flow collection, and returns
 * how many empty lines came before it, or undefined where the scalar ends with its line. YAML 1.2
 * reads a plain scalar in a flow collection over as many lines as it needs (production 135,
 * `ns-plain-multi-line(n,c)`, in the flow context): a line below continues it when it starts with
 * a character the scalar may hold there (production 130, `ns-plain-char(c)`), which leaves out a
 * comma, a bracket, and a colon followed by a space or by one of those, and clears the
 * indentation of the collection's block. That is how `yaml.safe_dump` writes a description too
 * long for its line inside a flow mapping. The folding between two lines (production 74,
 * `s-flow-folded(n)`) takes in empty lines and no comment, so a comment before a line that would
 * continue the scalar is refused rather than read past.
 */
function nextPlainLine(scanner: Scanner, more: Continuation): number | undefined {
  const { state, minIndent } = more;
  // A line a quoted scalar ran on to is read off its raw text, so a comment there stopped the scalar already.
  let comment = scanner.line.comment && !state.content.has(scanner.line.n) ? scanner.line : undefined;
  const empty: Line[] = [];
  for (let index = state.index; index < state.lines.length; index += 1) {
    const next = state.lines[index];
    if (next === undefined) break;
    if (next.raw.trim() === "") {
      empty.push(next);
      continue;
    }
    if (next.text === "") {
      comment ??= next;
      continue;
    }
    // What does not continue the scalar is left to the collection, which reads or refuses it.
    if (next.indent < minIndent || (next.indent === 0 && isDocumentMarker(next.text))) return undefined;
    if (!continuesPlain(next.raw.slice(next.indent))) return undefined;
    if (comment !== undefined) throw commentInsideFlowPlain(comment);
    state.index = index + 1;
    for (const line of empty) state.content.add(line.n);
    const inside = reread(state, next, "plain in flow");
    scanner.text = inside.text;
    scanner.pos = 0;
    scanner.line = inside;
    return empty.length;
  }
  return undefined;
}

/** Whether a line inside a flow collection starts with what a plain scalar there may hold. */
function continuesPlain(content: string): boolean {
  const first = content[0] ?? "";
  const second = content[1] ?? "";
  if (",[]{}".includes(first)) return false;
  return first !== ":" || (second !== "" && !/\s/.test(second) && !",[]{}".includes(second));
}

/**
 * A comment between a plain scalar inside a flow collection and a line that would continue it,
 * which YAML folds into no scalar. Where the line was meant as an entry of its own, a comma is
 * what is missing, so the error names both.
 */
function commentInsideFlowPlain(line: Line): YamlError {
  return new YamlError(
    line.n,
    "a comment inside a plain scalar spread over lines of a flow collection; YAML folds no comment into a scalar, so move the comment out of the collection if the lines are one scalar, or put a comma after the entry above the comment if they are two",
  );
}

/** What the YAML 1.2 core schema makes of a plain scalar, where JSON can hold it. */
function resolvePlain(text: string, line: Line): unknown {
  rejectIndicators(line, text);
  if (NULLS.has(text)) return null;
  if (TRUES.has(text)) return true;
  if (FALSES.has(text)) return false;
  if (SPECIAL_FLOAT.test(text)) {
    throw new YamlError(line.n, `${JSON.stringify(text)} has no JSON equivalent; JSON has neither infinity nor NaN`);
  }
  if (INTEGER.test(text) || FLOAT.test(text)) return Number(text);
  if (HEX.test(text)) return Number.parseInt(text.slice(2), 16);
  if (OCTAL.test(text)) return Number.parseInt(text.slice(2), 8);
  return text;
}

/** Refuses the YAML this reader does not cover, naming the feature the text starts with. */
function rejectIndicators(line: Line, text: string): void {
  for (const [pattern, what] of INDICATORS) {
    if (pattern.test(text)) {
      throw new YamlError(line.n, `${what} is not supported; write it out by hand, or convert the file to JSON`);
    }
  }
}

/**
 * A quoted scalar. Without `more` it has to close on the line it opens on; with it, it runs on
 * over the lines below, which fold into it the way YAML 1.2 section 7.3.1 and 7.3.2 say: the
 * white space at either end of a line is not content, a single line break becomes a space, and
 * the empty lines after a break become one newline each. The white space just inside the quotes
 * is content, so `" one` keeps its leading space.
 */
function readQuoted(scanner: Scanner, more?: Continuation): string {
  return scanner.text[scanner.pos] === '"' ? readDoubleQuoted(scanner, more) : readSingleQuoted(scanner, more);
}

function readDoubleQuoted(scanner: Scanner, more?: Continuation): string {
  let out = "";
  // How much of `out` is safe from the trailing white space a line break discards: an escaped
  // tab or space is content wherever it sits.
  let kept = 0;
  scanner.pos += 1;
  for (;;) {
    const { text, line } = scanner;
    if (scanner.pos >= text.length) {
      if (more === undefined) throw unterminatedQuote(line, '"');
      out = out.slice(0, kept) + nextQuotedLine(scanner, more, '"', " ");
      kept = out.length;
      continue;
    }
    const char = text[scanner.pos] ?? "";
    if (char === '"') {
      scanner.pos += 1;
      return out;
    }
    if (char !== "\\") {
      out += char;
      scanner.pos += 1;
      if (char !== " " && char !== "\t") kept = out.length;
      continue;
    }
    const escape = text[scanner.pos + 1] ?? "";
    if (escape === "" && more !== undefined) {
      // An escaped line break (production 112, `s-double-escaped(n)`) is no content at all, and
      // the white space before it stays, which is how a line is broken inside a word.
      out += nextQuotedLine(scanner, more, '"', "");
      kept = out.length;
      continue;
    }
    const width = HEX_ESCAPES[escape];
    if (width !== undefined) {
      const digits = text.slice(scanner.pos + 2, scanner.pos + 2 + width);
      if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(digits)) {
        throw new YamlError(line.n, `the escape "\\${escape}" needs ${width} hexadecimal digits`);
      }
      out += String.fromCodePoint(Number.parseInt(digits, 16));
      scanner.pos += 2 + width;
      kept = out.length;
      continue;
    }
    const literal = ESCAPES[escape];
    if (literal === undefined) {
      throw new YamlError(line.n, `unsupported escape "\\${escape}" in a double-quoted string`);
    }
    out += literal;
    scanner.pos += 2;
    kept = out.length;
  }
}

function readSingleQuoted(scanner: Scanner, more?: Continuation): string {
  let out = "";
  let kept = 0;
  scanner.pos += 1;
  for (;;) {
    const { text, line } = scanner;
    if (scanner.pos >= text.length) {
      if (more === undefined) throw unterminatedQuote(line, "'");
      out = out.slice(0, kept) + nextQuotedLine(scanner, more, "'", " ");
      kept = out.length;
      continue;
    }
    const char = text[scanner.pos] ?? "";
    if (char === "'") {
      // `''` is how a single-quoted scalar spells one quote.
      if (text[scanner.pos + 1] !== "'") {
        scanner.pos += 1;
        return out;
      }
      scanner.pos += 1;
    }
    out += char;
    scanner.pos += 1;
    if (char !== " " && char !== "\t") kept = out.length;
  }
}

/**
 * Moves the scanner to the next line of a quoted scalar that holds anything, past its leading
 * white space, and returns what the line break folds into: `single` when no empty line came
 * between, and a newline for each one that did. A line indented less than the scalar's block
 * is an error rather than the end of the scalar, because only the closing quote ends one, and
 * the likeliest reason for such a line is a quote left open on a line above it.
 */
function nextQuotedLine(scanner: Scanner, more: Continuation, quote: string, single: string): string {
  const { state, minIndent, opened } = more;
  let empty = 0;
  while (state.index < state.lines.length) {
    const next = state.lines[state.index];
    if (next === undefined) break;
    state.index += 1;
    state.content.add(next.n);
    if (/^[ \t]*$/.test(next.raw)) {
      empty += 1;
      continue;
    }
    const spaces = /^ */.exec(next.raw)?.[0].length ?? 0;
    if (spaces < minIndent || (spaces === 0 && isDocumentMarker(next.text))) {
      throw new YamlError(
        next.n,
        `a line inside the quoted scalar opened on line ${opened.n} indented less than the scalar's block; close the ${quote} on the line it belongs to, or indent this line further`,
      );
    }
    scanner.text = next.raw.replace(/^[ \t]+/, "");
    scanner.pos = 0;
    scanner.line = next;
    return empty > 0 ? "\n".repeat(empty) : single;
  }
  throw unterminatedQuote(opened, quote);
}

function unterminatedQuote(line: Line, quote: string): YamlError {
  return new YamlError(line.n, `a string with no closing ${quote}`);
}
