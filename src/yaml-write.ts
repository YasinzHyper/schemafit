/**
 * A writer for the YAML the reader in `yaml.ts` reads, so a rewrite of a `.yaml` file can go
 * back into it.
 *
 * It writes block mappings and block sequences indented by two spaces, a sequence under a key
 * at the key's own indentation instead when the file it came from wrote that sequence there,
 * or wrote its first one there for a sequence the file did not hold, a list of scalars that
 * fits on its line in flow style (`type: [string, "null"]`) unless the file wrote it one item
 * to a line, or writes every collection in block style, a flow mapping or a flow sequence that
 * holds one (`items: {type: string}`) on its line where the file wrote it on one and it still
 * fits there, spaced inside its brackets as the file spaced it, a document the file wrote as one
 * flow collection on one line on that line however long it grows, with no space after a comma
 * or a colon in a file that writes none, as minified JSON does, a flow collection the file
 * spread one entry to a line, as Prettier breaks one that outgrew its line, spread the same way,
 * and one that outgrows its line below its key and then spread, where the file does that to its
 * own, a flow collection the file wrapped over lines, as PyYAML wraps one past 80 columns,
 * wrapped where the file wrapped it, the collections and the plain or quoted scalars it wrapped
 * inside it included, as `yaml.safe_dump(schema, default_flow_style=True)` wraps a whole schema,
 * such a scalar the layout gives no lines for wrapped afresh at its words, in its quotes, one
 * those lines no longer hold, such as a plain one a fix added a comma to, wrapped afresh at the
 * column the file wrapped it at, quoted where it can no longer be plain, and a string the
 * file kept on one line inside such a collection, or one a fix adds there, wrapped afresh within
 * the collection's longest line once no line of its own holds it, and in
 * a file that wraps one, a flow collection that outgrows its line wrapped the same way,
 * where it would go into block style, or inside a collection the file wrapped, stay on one line,
 * `{}` and `[]` for the empty collections, a folded block
 * scalar (`>`) for a string
 * the file wrapped in one, a plain scalar continued on the lines below its key for one the file
 * wrapped that way, and a quoted
 * scalar continued before its closing quote for one the file wrapped in quotes, each on the
 * lines the file wrapped it on, a literal block scalar (`|`) for any other string over several
 * lines the file did not quote, a key or string the file quoted between quotes wherever it is,
 * so `"type": "object"` stays as it was, and one a fix adds the same way in a file that quotes
 * every key, or every string, as a JSON document saved as `.yaml` quotes both, and every other
 * string plain where it reads back as itself — in this reader and in a YAML 1.1 one, which
 * takes `yes` and `off` for booleans and `1_000`, `1:30`, and `2026-11-27` for numbers and dates,
 * and in PyYAML, which ends a plain scalar inside a flow collection at a `?` — and quoted where it
 * does not: between single quotes where the file wrote that key or string between them, as PyYAML
 * writes `$ref: '#/$defs/addr'`, or wrote it plain or did not hold it and prefers single quotes,
 * as `readYaml` tells from the file's own quoted ones, and they can hold it, and between double
 * quotes otherwise. A string that starts with a digit, a `+`, a `.`, a `~`, a `<`, an `=`, or
 * a `-` that no space follows is one of them, and so is one that starts with a `?` or a `:` that
 * no space follows, outside a flow collection: `1 is a question`, `-1 means no limit`, and
 * `~/.config is read first` read back as themselves, and only a whole string that reads as a
 * number, a date, or a null, or as the `<<` and `=` PyYAML cannot load, is quoted. What it writes is
 * read back before it is returned, and a value that would not come back as itself is an error
 * rather than a file that says something else.
 *
 * Comments read off a file go back to the entries they belong to: one that sat on a line of its
 * own goes on a line above its entry, at the entry's indentation, and one that sat after a value
 * goes after the line that value ends on: the entry's first line, or the last line of a plain or
 * quoted scalar that starts there and is spread over lines. An entry of a flow collection the file
 * spread one entry to a line is one like any other here, its comments on the collection's own
 * lines, and a collection inside it that holds a commented entry is spread too, to give the comment
 * a line. In a flow collection the file wrapped over lines, a comment above an entry goes on a line
 * of its own above it, the entry starting the line below, and one after an entry goes at the end of
 * the line that entry ends on, the next entry starting a line of its own, and a collection inside
 * it that holds a commented entry is wrapped too. A comment after an opening bracket that ended its
 * line there goes after that bracket again, the first entry starting the line below, and where the
 * collection goes into block style, after its key, above the dash of a sequence item, or above the
 * document, which have no bracket. Where the value there is a scalar or an empty collection now,
 * which has no bracket either, it goes after the entry. An empty line between two entries goes back above
 * the entry below it, in its place among that entry's comments. What sat above a document that
 * opens with no entry, a flow collection or a scalar, goes back above the document.
 */

import { joinPointer, resolvePointer } from "./pointer.js";
import {
  type YamlBlank,
  type YamlComment,
  type YamlFlow,
  type YamlFold,
  type YamlLayout,
  type YamlQuote,
  type YamlSequence,
  type YamlSpread,
  type YamlWrap,
  parseYaml,
  readYaml,
} from "./yaml.js";

const INDENT = 2;
/** How long a line may grow for a list of scalars to be written on it in flow style. */
const FLOW_WIDTH = 80;

/**
 * What a plain scalar cannot start with: an indicator or a quote, and a `-`, `?`, or `:` that a
 * space follows or that stands alone, which reads as a sequence entry, an explicit key, or a
 * value. YAML 1.2 lets a `-`, `?`, or `:` that any other character follows start a plain scalar
 * (ns-plain-first), and `~`, `<`, `=`, `+`, `.`, and a digit are not indicators at all, so a
 * string that starts with one of those is plain unless it reads as something other than a
 * string, which `isPlain` asks of the string as a whole.
 */
const PLAIN_START = /^(?:[,[\]{}#&*!|>'"%@`]|[-?:](?:\s|$))/;
/**
 * What a plain scalar cannot start with inside a flow collection, on top of `PLAIN_START`. YAML
 * 1.2 lets a `?` or `:` that a character other than a space follows start one there too, but
 * PyYAML does not: it reads `[?q=x]` as a mapping and refuses `[:root]`.
 */
const FLOW_START = /^[?:]/;
/**
 * The document markers, which start or end a document where a line starts with one and a space
 * or the end of the line follows, as a key written at the start of a line would: `... x: 0` is
 * an end marker to PyYAML, and not a key.
 */
const DOCUMENT_MARKER = /^(?:---|\.\.\.)(?:\s|$)/;
/** The characters YAML asks to be escaped, or a reader may take for a line break. */
const UNPRINTABLE = /[\0-\x1f\x7f-\x9f\u2028\u2029\ufeff\ud800-\udfff]/u;
/** The same, less the tab and the line break a literal block scalar holds as they are. */
const UNPRINTABLE_IN_BLOCK = /[\0-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\ufeff\ud800-\udfff]/u;
/**
 * What ends a plain scalar inside a flow collection. YAML 1.2 names only the comma and the
 * brackets, but PyYAML also ends one at a `?`, and quotes any string that holds one, so a plain
 * `Is it open?` there reads back in this reader and fails `yaml.safe_load`.
 */
const FLOW_BREAKS = /[,?[\]{}]/;
/** The plain scalars YAML 1.1 resolves to a boolean, which 1.2 left as strings. */
const YAML11_BOOLEANS = /^(y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$/;
/**
 * The plain scalars PyYAML's YAML 1.1 resolver reads as an integer, a float, or a timestamp,
 * copied from its `resolver.py`: besides what the 1.2 core schema reads as a number, `1_000`,
 * `0b101`, the octal `0755`, the base-60 `1:30`, and the dates `2026-11-27` and
 * `2026-11-27 10:30:00`, which 1.2 left as strings.
 */
const YAML11_INT = /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
const YAML11_FLOAT =
  /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const YAML11_TIMESTAMP =
  /^(?:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]|[0-9][0-9][0-9][0-9]-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9][0-9]:[0-9][0-9](?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9][0-9])?))?)$/;
/**
 * The plain scalars PyYAML's resolver reads as a null, a merge key, or a `value`, also copied
 * from its `resolver.py`. Only the whole string counts, so `~/.config` and `<= 5` are strings,
 * and `yaml.safe_load` has no constructor for the last two: `k: <<` and `k: =` fail to load.
 */
const YAML11_NULL = /^(?:~|null|Null|NULL|)$/;
const YAML11_MERGE = /^<<$/;
const YAML11_VALUE = /^=$/;

/**
 * What to write besides the value: the comments, by the JSON Pointer of the entry each one
 * belongs to, and how to indent a sequence under a key. The lines above an entry are its
 * comments and its empty lines, an empty one written as `""`.
 */
interface Layout {
  above: Map<string, string[]>;
  after: Map<string, string>;
  /** The comment that goes after the opening bracket of a flow collection, by the pointer of the collection. */
  opening: Map<string, string>;
  /** How to indent a sequence under a key that `sequences` does not name. */
  indentSequences: boolean;
  /** The sequences the file wrote in block style, by their pointers. */
  sequences: Map<string, YamlSequence>;
  /** Whether a list of scalars `sequences` does not name is written one item to a line too. */
  blockLists: boolean;
  /** How each string the file wrapped over lines was written, by the pointer of the string. */
  folds: Map<string, YamlFold>;
  /** The collections the file wrote in flow style, on one line or spread over lines, by their pointers. */
  flows: Map<string, YamlFlow>;
  /**
   * Whether a flow collection `flows` does not name, such as a list a fix adds, has a space
   * inside its brackets, as the file's first flow collection of the same kind on one line has.
   */
  padded: Record<YamlFlow["kind"], boolean>;
  /**
   * How far below its key a flow collection goes once it no longer fits after the key: as far as
   * the file's first collection below its key went. Undefined for a file that puts none there.
   */
  below: number | undefined;
  /**
   * How a collection in block context that fits on no line is spread: as the file's first
   * collection spread over lines is. Undefined for a file that spreads none, where such a
   * collection goes into block style.
   */
  spread: YamlSpread | undefined;
  /**
   * How a collection in block context that fits on no line is wrapped where the file spreads
   * none: with the lines of its entries as far in as the file's first collection wrapped over
   * lines starts the lines of its own, or two columns in where none starts any. Undefined for a
   * file that wraps none, where such a collection goes into block style.
   */
  wrap: { entries: number | undefined } | undefined;
  /** The quote the file wrote each string between, by the pointer of the string. */
  quotes: Map<string, Quote>;
  /** The quote the file wrote each key between, by the pointer of its entry. */
  keyQuotes: Map<string, Quote>;
  /** The quote a key or string the file did not quote goes between where it has to be quoted. */
  preferredQuote: Quote;
  /** Whether the file quotes every key it holds, and every string, so one it did not hold is quoted too. */
  quotesEvery: YamlLayout["quotesEvery"];
  /** Whether the file writes no space after the commas of its flow collections and the colons after their keys. */
  tight: boolean;
}

type Quote = YamlQuote["style"];

/**
 * How a key or string is quoted: between `mark` where a plain scalar would not read back as it,
 * and with `kept`, wherever it is, as the file quoted it, or quotes every one of its kind.
 */
interface Quoting {
  mark: Quote;
  kept: boolean;
}

/**
 * The lines written for a node, and the index of the one a comment after it goes on: the line
 * the value its first line starts ends on, which is the last line of a plain or quoted scalar
 * spread over lines — after the first, the comment would end a plain one there and be read as
 * part of a quoted one — and the first line for any other value.
 */
interface Written {
  lines: string[];
  trail: number;
}

/**
 * Writes a JSON value as YAML, with the `comments` and the empty lines (`blanks`) given, which
 * `readYaml` reads off a file as `attached` and `blanks`, and its sequences indented as the
 * `layout` `readYaml` reads off a file says, its lists of scalars one item to a line where that
 * layout says the file writes them all that way, and the strings it names as folded, or as plain or
 * quoted scalars spread over lines, wrapped on the lines the file wrapped them on, where the string still
 * reads that way. An empty line with no
 * entry below it is left out, since nothing follows it to keep apart. Throws a `TypeError` for a value JSON cannot hold
 * either, or for a comment or an empty line whose entry the value does not hold, and an `Error`
 * if what it wrote does not read back as the value and the comments, which would be a bug in
 * the writer.
 */
export function stringifyYaml(
  value: unknown,
  comments: readonly YamlComment[] = [],
  blanks: readonly YamlBlank[] = [],
  layout: Partial<YamlLayout> = {},
): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("stringifyYaml takes a JSON value");
  const placed: Layout = {
    above: new Map(),
    after: new Map(),
    opening: new Map(),
    indentSequences: layout.indentSequences ?? true,
    sequences: new Map((layout.sequences ?? []).map((sequence) => [sequence.pointer, sequence])),
    blockLists: layout.blockLists ?? false,
    folds: new Map((layout.folds ?? []).map((folded) => [folded.pointer, folded])),
    flows: new Map((layout.flows ?? []).map((flow) => [flow.pointer, flow])),
    padded: {
      mapping: layout.flows?.find((flow) => flow.kind === "mapping" && onOneLine(flow))?.padded ?? false,
      sequence: layout.flows?.find((flow) => flow.kind === "sequence" && onOneLine(flow))?.padded ?? false,
    },
    below: layout.flows?.find(({ below }) => below !== undefined)?.below,
    spread: layout.flows?.find(({ spread }) => spread !== undefined)?.spread,
    wrap: layout.flows?.some(({ wrap }) => wrap !== undefined)
      ? { entries: layout.flows.find(({ wrap }) => wrap?.entries !== undefined)?.wrap?.entries }
      : undefined,
    quotes: new Map((layout.quotes ?? []).filter(({ key }) => !key).map(({ pointer, style }) => [pointer, style])),
    keyQuotes: new Map((layout.quotes ?? []).filter(({ key }) => key).map(({ pointer, style }) => [pointer, style])),
    preferredQuote: layout.preferredQuote ?? '"',
    quotesEvery: layout.quotesEvery ?? { keys: false, strings: false },
    tight: layout.tight ?? false,
  };
  const end: string[] = [];
  for (const comment of comments) {
    if (!comment.text.startsWith("#") || /[\r\n]/.test(comment.text)) {
      throw new TypeError(`the comment of line ${comment.line} is not one line starting with "#"`);
    }
  }
  // What JSON would make of it — no undefined members, no functions — is what is written.
  const parsed = JSON.parse(json) as unknown;
  // An empty line goes where it was among the comments above the same entry, so both are
  // placed in the order of their lines.
  const lines: YamlComment[] = [...comments, ...blanks.map(({ line, pointer }) => ({ line, text: "", pointer, trailing: false }))];
  for (const { text, pointer, trailing, bracket } of lines.sort((a, b) => a.line - b.line)) {
    if (pointer === null) end.push(text);
    // A collection a fix replaced with a scalar or emptied has no opening bracket to put the
    // comment after, so it goes after the entry, as one after any other value does.
    else if (bracket === "opening" && isCollection(resolvePointer(parsed, pointer)) && !placed.opening.has(pointer)) {
      placed.opening.set(pointer, text);
    }
    // The document has no line of its own for a comment after it, so one on it goes above it.
    else if (trailing && pointer !== "" && !placed.after.has(pointer)) placed.after.set(pointer, text);
    else placed.above.set(pointer, [...(placed.above.get(pointer) ?? []), text]);
  }
  while (end[end.length - 1] === "") end.pop();
  const ending = end.filter((text) => text === "").length;
  // A document the file wrote as one flow collection stays on the lines the file wrote it on.
  const flow = unplacedWithin("", placed) || foldsWithin("", placed) ? undefined : rootFlow(parsed, placed);
  // In block style the document has no opening bracket, so a comment after the one it had goes above it.
  const opened = flow === undefined ? [placed.opening.get("")].filter((text) => text !== undefined) : [];
  const written = [...(placed.above.get("") ?? []), ...opened, ...(flow ?? block(parsed, 0, "", placed).lines), ...end];
  const text = `${written.join("\n")}\n`;
  const read = readYaml(text);
  if (JSON.stringify(read.value) !== json) {
    throw new Error("the YAML written for this value does not read back as the value");
  }
  if (read.comments.length !== comments.length) {
    throw new TypeError(`${comments.length - read.comments.length} of the comments belong to an entry the value does not hold`);
  }
  const placedBlanks = blanks.filter(({ pointer }) => pointer !== null).length + ending;
  if (read.blanks.length !== placedBlanks) {
    throw new TypeError(`${placedBlanks - read.blanks.length} of the empty lines belong to an entry the value does not hold`);
  }
  return text;
}

/** Whether the file wrote a flow collection on the one line it opens on. */
function onOneLine({ spread, wrap }: YamlFlow): boolean {
  return spread === undefined && wrap === undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The lines of a node that starts on a line of its own, at `indent`. */
function block(value: unknown, indent: number, pointer: string, layout: Layout): Written {
  const pad = " ".repeat(indent);
  if (Array.isArray(value) && value.length > 0) {
    return concat(
      value.map((item, index) => {
        const at = joinPointer(pointer, index);
        return commented(entry(`${pad}-`, item, indent, true, at, layout), pad, at, layout);
      }),
    );
  }
  if (isObject(value) && Object.keys(value).length > 0) {
    return concat(
      Object.entries(value).map(([key, item]) => {
        const at = joinPointer(pointer, key);
        return commented(entry(`${pad}${scalar(key, true, quoteAt(at, layout, true))}:`, item, indent, false, at, layout), pad, at, layout);
      }),
    );
  }
  return { lines: [`${pad}${inline(value, quoteAt(pointer, layout))}`], trail: 0 };
}

/** The entries of a collection one after the other, whose first line is the first entry's. */
function concat(entries: readonly Written[]): Written {
  return { lines: entries.flatMap(({ lines }) => lines), trail: entries[0]?.trail ?? 0 };
}

/**
 * The lines of an entry, at the indentation `pad`, with its comments: those above it, and the one
 * after the line its value ends on.
 */
function commented({ lines, trail }: Written, pad: string, pointer: string, layout: Layout): Written {
  const above = (layout.above.get(pointer) ?? []).map((text) => (text === "" ? "" : `${pad}${text}`));
  const after = layout.after.get(pointer);
  if (after === undefined) return { lines: [...above, ...lines], trail: above.length + trail };
  const trailed = lines.map((line, index) => (index === trail ? `${line} ${after}` : line));
  // Where the reader would take the comment into the value before it, or into a comment that line
  // already ends with, such as one on an entry of a flow collection the file wrapped over lines,
  // the comment goes on a line of its own above the entry instead, rather than be lost or change
  // the value.
  if (!takesComment(lines, trailed, pad.length)) {
    return { lines: [...above, `${pad}${after}`, ...lines], trail: above.length + 1 + trail };
  }
  return { lines: [...above, ...trailed], trail: above.length + trail };
}

/** Whether an entry's lines at `indent` read as the same value as `other`, which holds one comment more. */
function takesComment(lines: readonly string[], other: readonly string[], indent: number): boolean {
  const text = (written: readonly string[]): string => `${written.map((line) => line.slice(indent)).join("\n")}\n`;
  try {
    const before = readYaml(text(lines));
    const after = readYaml(text(other));
    return after.comments.length === before.comments.length + 1 && JSON.stringify(after.value) === JSON.stringify(before.value);
  } catch {
    return false;
  }
}

/**
 * Whether a line the writer produced is a comment or an empty line between two entries, which
 * no key or dash it writes looks like.
 */
function isLayout(line: string): boolean {
  return line === "" || line.trimStart().startsWith("#");
}

/** One mapping entry or sequence item: `prefix` is its key and colon, or its dash. */
function entry(prefix: string, value: unknown, indent: number, dash: boolean, pointer: string, layout: Layout): Written {
  const child = indent + INDENT;
  // A flow collection has no line of its own for a comment on one of its entries, or an empty
  // line between two, unless the file spread it one entry to a line, and puts a string the file
  // wrapped over lines on one. A list the file wrote one item to a line stays that way, and in a
  // file that writes every collection in block style, so does one it did not hold.
  const lined = layout.blockLists || layout.sequences.has(pointer) || unplacedWithin(pointer, layout) || foldsWithin(pointer, layout);
  const flow = lined ? undefined : flowLines(prefix, value, indent, dash, pointer, layout);
  // A comment after the entry goes after its key or dash, below any comment raised above it.
  if (flow !== undefined) return { lines: flow, trail: flow.findIndex((line) => !isLayout(line)) };
  if (isCollection(value)) {
    // A sequence under a key may sit at the key's own indentation, where its dashes count as
    // the indentation the items need.
    const indented = layout.sequences.get(pointer)?.indented ?? layout.indentSequences;
    const compact = !dash && Array.isArray(value) && !indented;
    const { lines, trail } = block(value, compact ? indent : child, pointer, layout);
    // In block style a collection has no opening bracket, so a comment after the one the file
    // wrote goes after its key, where the bracket was, or above the dash of a sequence item.
    const opening = layout.opening.get(pointer);
    // A collection in a sequence item starts on the dash's line, which YAML reads at the
    // column of its first character; under a key it starts on the line below.
    if (!dash) return { lines: [opening === undefined ? prefix : `${prefix} ${opening}`, ...lines], trail: 0 };
    // A comment above the first entry of that collection would split the dash from it, so it
    // goes above the dash.
    const above = lines.findIndex((line) => !isLayout(line));
    const hoisted = [
      ...(opening === undefined ? [] : [`${" ".repeat(indent)}${opening}`]),
      ...lines.slice(0, above).map((line) => line.slice(child - indent)),
    ];
    const [first = "", ...rest] = lines.slice(above);
    // Every line keeps its place, so a comment after the dash goes where one after the first
    // entry of the collection would: after the last line of a scalar that entry spreads over lines.
    return { lines: [...hoisted, `${prefix} ${first.slice(child)}`, ...rest], trail: trail + hoisted.length - above };
  }
  if (typeof value === "string") {
    const wrapped = layout.folds.get(pointer);
    if (wrapped !== undefined && wrapped.style !== ">") {
      const lines =
        wrapped.style === "plain"
          ? plainLines(value, wrapped.lines, prefix.length + 1, child)
          : quotedLines(value, wrapped.lines, wrapped.style, prefix.length + 1, child);
      if (lines !== undefined) {
        const [first, ...rest] = lines;
        return {
          lines: [`${prefix} ${first}`, ...rest.map((line) => (line === "" ? "" : `${" ".repeat(child)}${line}`))],
          trail: lines.length - 1,
        };
      }
    }
    // A string the file quoted stays quoted, line breaks and all, rather than become a `|` block.
    const literal = quoteAt(pointer, layout).kept ? undefined : literalBlock(value);
    const scalarBlock = (wrapped?.style === ">" ? foldedBlock(value, wrapped.lines) : undefined) ?? literal;
    if (scalarBlock !== undefined) {
      const pad = " ".repeat(child);
      return {
        lines: [`${prefix} ${scalarBlock.header}`, ...scalarBlock.lines.map((line) => (line === "" ? "" : `${pad}${line}`))],
        trail: 0,
      };
    }
  }
  return { lines: [`${prefix} ${inline(value, quoteAt(pointer, layout))}`], trail: 0 };
}

/**
 * Whether a comment belongs to an entry inside the node at `pointer`, or goes after the opening
 * bracket of the node or of a collection inside it, which one line has no room for either.
 */
function commentsWithin(pointer: string, layout: Layout): boolean {
  if (layout.opening.has(pointer)) return true;
  return [...layout.above.keys(), ...layout.after.keys(), ...layout.opening.keys()].some((at) => at.startsWith(`${pointer}/`));
}

/**
 * Whether a comment belongs to an entry inside the node at `pointer` that has no line of its own
 * there: one the file spread one entry to a line has one for each of its entries, and for each
 * entry of a collection inside it, which `flowEntry` spreads to make room, and one the file
 * wrapped over lines starts a line wherever a comment needs one, wrapping a collection inside it
 * that holds a commented entry to make room.
 */
function unplacedWithin(pointer: string, layout: Layout): boolean {
  const record = layout.flows.get(pointer);
  return commentsWithin(pointer, layout) && record?.spread === undefined && record?.wrap === undefined;
}

/** Whether a collection the file spread over lines sits inside the node at `pointer`. */
function spreadsWithin(pointer: string, layout: Layout): boolean {
  return [...layout.flows.values()].some((flow) => flow.spread !== undefined && flow.pointer.startsWith(`${pointer}/`));
}

/**
 * Whether a string the file wrapped over lines in block context sits inside the node at `pointer`.
 * One the file wrapped inside a flow collection is the collection's to keep wrapped.
 */
function foldsWithin(pointer: string, layout: Layout): boolean {
  return [...layout.folds.values()].some(({ pointer: at, indent }) => indent === undefined && at.startsWith(`${pointer}/`));
}

/** Whether a value is a collection with something in it, which an empty `[]` or `{}` is not. */
function isCollection(value: unknown): value is unknown[] | Record<string, unknown> {
  return Array.isArray(value) ? value.length > 0 : isObject(value) && Object.keys(value).length > 0;
}

/**
 * The document as the flow collection the file wrote it as: on its one line however long a fix
 * makes it, spread one entry to a line as the file spread it, and wrapped over lines as the file
 * wrapped it, or undefined for a document the file wrote in block style, and for one that would
 * not read back. A file that is one line, such as minified JSON saved as `.yaml`, sets no width
 * for that line to keep within, and block style would turn the JSON into YAML. One the file
 * wrapped that no longer reads back wrapped goes on one line while that fits `flowWidth`.
 */
function rootFlow(value: unknown, layout: Layout): string[] | undefined {
  const record = layout.flows.get("");
  if (record === undefined) return undefined;
  const { spread, wrap, padded } = record;
  if (spread !== undefined && isCollection(value)) {
    const lines = spreadLines(value, "", 0, spread, layout);
    return readsBack(`${lines.join("\n")}\n`, value) ? lines : undefined;
  }
  if (wrap !== undefined && isCollection(value)) {
    const lines = wrapLines(value, "", "", 0, wrap, padded, layout);
    if (readsBack(`${lines.join("\n")}\n`, value)) return lines;
    // One line has no room for a comment inside it.
    if (commentsWithin("", layout)) return undefined;
  }
  const flow = flowCollection(value, "", layout);
  if (flow === undefined) return undefined;
  return onOneLine(record) || flow.length <= flowWidth("", layout) ? [flow] : undefined;
}

/**
 * A mapping entry or sequence item whose value is a collection in flow style, where the file
 * wrote it that way or it is a list of scalars: spread as the file spread it, whatever its
 * length, and on the one line the file wrote it on — after its key or dash, or below the key —
 * while that line holds it. One that outgrows its line goes below its key the way the file's
 * first collection below its key went, and is spread the way the file's first collection spread
 * over lines is where it does not fit there either, which is what Prettier does to a collection
 * that outgrew its line. In a file that wraps its collections over lines instead, as PyYAML wraps
 * one past 80 columns, it is wrapped after its key, its entries filling each line before the next
 * starts. Undefined for a value to write in block style: a mapping the file did not write in flow
 * style, and a collection that fits on no line in a file that neither spreads nor wraps one.
 */
function flowLines(prefix: string, value: unknown, indent: number, dash: boolean, pointer: string, layout: Layout): string[] | undefined {
  const record = layout.flows.get(pointer);
  // Only a key has a line to go below, and a sequence item's value starts past its dash.
  const below = dash ? undefined : record?.below;
  if (record?.spread !== undefined && isCollection(value)) return spreadEntry(prefix, value, indent, dash, below, record.spread, pointer, layout);
  if (record?.wrap !== undefined && isCollection(value)) {
    // Where the wrapped lines would not read back, it is written as any other flow collection the
    // file held, and in block style where one line would have no room for a comment inside it.
    const entry = wrapEntry(prefix, value, indent, dash, below, record.wrap, record.padded, pointer, layout);
    if (entry !== undefined) return entry;
    if (commentsWithin(pointer, layout)) return undefined;
  }
  const flow = flowCollection(value, pointer, layout);
  if (flow === undefined) return undefined;
  const width = flowWidth(pointer, layout);
  if (below === undefined && prefix.length + 1 + flow.length <= width) return [`${prefix} ${flow}`];
  const under = dash ? undefined : (below ?? layout.below);
  if (under !== undefined && indent + under + flow.length <= width) return [prefix, `${" ".repeat(indent + under)}${flow}`];
  if (!isCollection(value)) return undefined;
  if (layout.spread !== undefined) return spreadEntry(prefix, value, indent, dash, under, layout.spread, pointer, layout);
  if (layout.wrap === undefined) return undefined;
  const base = indent + (dash ? INDENT : 0);
  const wrap = outgrownWrap(layout.wrap.entries, width - base);
  return wrapEntry(prefix, value, indent, dash, undefined, wrap, isPadded(value, pointer, layout), pointer, layout);
}

/**
 * A mapping entry or sequence item whose value is a collection wrapped over lines as `wrap` says,
 * opened after its key or dash, or `below` the key on a line of its own. Undefined where those
 * lines would not read back as the value.
 */
function wrapEntry(
  prefix: string,
  value: unknown[] | Record<string, unknown>,
  indent: number,
  dash: boolean,
  below: number | undefined,
  wrap: YamlWrap,
  padded: boolean,
  pointer: string,
  layout: Layout,
): string[] | undefined {
  const base = below === undefined ? indent + (dash ? INDENT : 0) : indent + below;
  const lines = wrapLines(value, pointer, below === undefined ? `${prefix} ` : " ".repeat(base), base, wrap, padded, layout);
  const entry = below === undefined ? lines : [prefix, ...lines];
  // A comment raised above the line the collection opens on goes above the key or dash it starts with.
  const raised = entry.findIndex((line) => !isLayout(line));
  return entryReadsBack(prefix, entry.slice(raised), indent, dash, value) ? entry : undefined;
}

/**
 * How to wrap a collection the file did not wrap, which a fix lengthened past its line or added:
 * with no line the file started, so each entry starts one only where the line so far cannot hold
 * it, at `entries` columns past where its columns are measured from, or two columns past the
 * lines of the collection it is in where that is undefined, as PyYAML indents each collection it
 * nests. Its lines end where they would pass `width` from there.
 */
function outgrownWrap(entries: number | undefined, width: number): YamlWrap {
  return { lines: [], ...(entries === undefined ? {} : { entries }), trailing: false, width };
}

/**
 * A mapping entry or sequence item whose value is a collection spread one entry to a line,
 * opened after its key or dash, or `below` the key on a line of its own. Undefined where those
 * lines would not read back as the value: a file may close a collection under its key, which the
 * reader takes inside a JSON document and refuses from a block mapping, so a collection a fix
 * moves out of one goes into block style.
 */
function spreadEntry(
  prefix: string,
  value: unknown[] | Record<string, unknown>,
  indent: number,
  dash: boolean,
  below: number | undefined,
  spread: YamlSpread,
  pointer: string,
  layout: Layout,
): string[] | undefined {
  const base = below === undefined ? indent + (dash ? INDENT : 0) : indent + below;
  const [open = "", ...rest] = spreadLines(value, pointer, base, spread, layout);
  const lines = below === undefined ? [`${prefix} ${open}`, ...rest] : [prefix, `${" ".repeat(base)}${open}`, ...rest];
  return entryReadsBack(prefix, lines, indent, dash, value) ? lines : undefined;
}

/** Whether the lines of a mapping entry or sequence item at `indent`, `prefix` first, read back as `value`. */
function entryReadsBack(prefix: string, lines: readonly string[], indent: number, dash: boolean, value: unknown): boolean {
  const [first = "", ...after] = lines;
  const text = [`${dash ? "-" : "k:"}${first.slice(prefix.length)}`, ...after.map((line) => line.slice(indent))];
  return readsBack(`${text.join("\n")}\n`, dash ? [value] : { k: value });
}

/**
 * A collection wrapped over lines as `wrap` says, from `base`, the column the line it opens on
 * starts at, after `opening`, what that line holds before the opening bracket.
 */
function wrapLines(
  value: unknown[] | Record<string, unknown>,
  pointer: string,
  opening: string,
  base: number,
  wrap: YamlWrap,
  padded: boolean,
  layout: Layout,
): string[] {
  const pen: Pen = { done: [], line: opening, pending: undefined, scalar: undefined };
  wrapOnto(pen, value, pointer, wrap, padded, base, base, layout);
  endLine(pen);
  return pen.done;
}

/**
 * The lines a collection wrapped over lines is written on: those already finished, and the one
 * being written, with the comment that goes after it once nothing more goes on it. Where that
 * line continues a plain or quoted scalar spread over lines, `scalar` is the index in `done` of
 * the line the scalar starts on, since a comment line between the two would end a plain one and
 * be read as part of a quoted one.
 */
interface Pen {
  done: string[];
  line: string;
  pending: string | undefined;
  scalar: number | undefined;
}

/** Finishes the pen's line, with the comment that goes after it. */
function endLine(pen: Pen): void {
  pen.done.push(pen.pending === undefined ? pen.line : `${pen.line} ${pen.pending}`);
  pen.pending = undefined;
  pen.scalar = undefined;
}

/**
 * Puts the comment that was to go after the pen's line on a line of its own above it, at its
 * indentation, or above the line a scalar it continues starts on, as another comment now ends it.
 */
function raisePending(pen: Pen): void {
  if (pen.pending === undefined) return;
  const at = pen.scalar ?? pen.done.length;
  const line = pen.done[at] ?? pen.line;
  pen.done.splice(at, 0, `${" ".repeat(line.length - line.trimStart().length)}${pen.pending}`);
  if (pen.scalar !== undefined) pen.scalar = at + 1;
  pen.pending = undefined;
}

/**
 * Writes a collection wrapped over lines as `wrap` says onto the end of the pen's line. Each
 * entry starts a new line where the file started one, and where it would carry its line past the
 * file's longest, so the entries a fix adds, such as the keys `openai/all-required` adds to a
 * `required`, fill the last line and wrap where the file wrapped. An entry the file wrapped over
 * lines itself — a collection wrapped this way, or a plain or quoted scalar spread over lines — is
 * written onto the line it starts on and the lines below as the file wrote it, and the entries
 * after it follow it on its last line, which is how
 * `yaml.safe_dump(schema, default_flow_style=True)` writes a whole schema. Its columns are measured from `frame`, the column the line the outermost
 * collection opens on starts at, wherever the line it opens on starts, so its lines start at the
 * column the file started them at, or for one whose entries the file started no line with, at
 * `held`, the column of the lines of the collection it is in, plus two, as PyYAML indents each
 * collection it nests. Spaced inside its brackets as the file spaced it, with `padded`, where an
 * entry follows the opening one or precedes the closing one on its line. An entry that is a
 * collection too long for a line of its own is wrapped onto the lines below too, rather than
 * left on one line however long it grows, since block style is no option inside a flow collection,
 * and a string that a line of its own no longer holds within the file's longest line is wrapped
 * onto them at its words.
 */
function wrapOnto(
  pen: Pen,
  value: unknown[] | Record<string, unknown>,
  pointer: string,
  wrap: YamlWrap,
  padded: boolean,
  frame: number,
  held: number,
  layout: Layout,
): void {
  const entries: Array<[string | undefined, unknown]> = Array.isArray(value) ? value.map((item) => [undefined, item]) : Object.entries(value);
  // The entries the file started a line with, by their indexes: the first of each line after the one it opens on.
  const starts = new Set<number>();
  let index = wrap.lines[0] ?? 0;
  for (const count of wrap.lines.slice(1)) {
    starts.add(index);
    index += count;
  }
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  const pad = padded ? " " : "";
  const closing = wrap.close === undefined ? `${pad}${close}` : "";
  const column = wrap.entries === undefined ? held + INDENT : frame + wrap.entries;
  const width = frame + wrap.width;
  // How long a line of its own may grow before an entry is wrapped onto the lines below, as
  // `flowWidth` lets a collection grow on its line whatever the file wrote.
  const room = Math.max(width, FLOW_WIDTH);
  pen.line += open;
  // A comment after the opening bracket ends its line, so the first entry starts the next one.
  pen.pending = layout.opening.get(pointer) ?? pen.pending;
  entries.forEach(([key, item], at) => {
    const last = at === entries.length - 1;
    const comma = last && !wrap.trailing ? "" : ",";
    const where = joinPointer(pointer, key ?? at);
    // A flow mapping's key runs to its first colon, so a key holding one is quoted.
    const head = key === undefined ? "" : `${flowScalar(key, key.includes(":"), quoteAt(where, layout, true))}: `;
    const gap = at === 0 ? pad : " ";
    // Where it goes after the line so far, which is where its lines are worked out from.
    const whole = `${head}${flowNode(item, where, layout)}${last ? closing : ""}`;
    // A collection holding a comment on one of its entries is wrapped too, to give the comment a line.
    const outgrown = column + whole.length > room || commentsWithin(where, layout);
    const inner =
      wrappedWithin(item, where, `${pen.line}${gap}${head}`.length, frame, width, column + whole.length > width, layout) ??
      (outgrown ? outgrownWithin(item, where, room - frame, frame, layout) : undefined);
    // What the entry puts on the line it starts on: all of it, or up to where it is wrapped.
    const first = inner === undefined ? whole : `${head}${inner.first}`;
    const above = layout.above.get(where) ?? [];
    // The comma is left out of the measure, so an entry that gains one as a fix adds another after
    // it stays where it was. The first entry is measured too: no entry the file wrote carries its
    // line past the file's longest, so one that does was pushed along it by what a fix added
    // before it, and starts a new line after the opening bracket, as PyYAML starts one there. One
    // with a comment above it starts a line below the comment, and a comment after the entry
    // before it, at any depth, ends that entry's line.
    if (pen.pending !== undefined || above.length > 0 || starts.has(at) || `${pen.line}${gap}${first}`.length > width) {
      endLine(pen);
      pen.done.push(...above.map((text) => (text === "" ? "" : `${" ".repeat(column)}${text}`)));
      pen.line = " ".repeat(column);
    } else {
      pen.line += gap;
    }
    pen.line += head;
    if (inner === undefined) pen.line += flowNode(item, where, layout);
    else inner.write(pen, column);
    pen.line += comma;
    // It goes after the commas and brackets that close on the line the entry ends on, and the
    // comment after an entry inside it that ends there too goes on a line of its own above.
    const after = layout.after.get(where);
    if (after !== undefined) {
      raisePending(pen);
      pen.pending = after;
    }
  });
  if (wrap.close === undefined) {
    pen.line += closing;
    return;
  }
  endLine(pen);
  pen.line = `${" ".repeat(frame + wrap.close)}${close}`;
}

/**
 * How to write an entry of a collection wrapped over lines that is a collection too long for a
 * line of its own, onto the pen: wrapped as `outgrownWrap` says, within the `width` the
 * collection it is in wraps at, measured from the same `frame`. Undefined for any other entry.
 */
function outgrownWithin(
  value: unknown,
  pointer: string,
  width: number,
  frame: number,
  layout: Layout,
): { first: string; write: (pen: Pen, held: number) => void } | undefined {
  if (!isCollection(value)) return undefined;
  const wrap = outgrownWrap(undefined, width);
  const padded = isPadded(value, pointer, layout);
  return {
    first: Array.isArray(value) ? "[" : "{",
    write: (pen, held) => wrapOnto(pen, value, pointer, wrap, padded, frame, held, layout),
  };
}

/**
 * How to write an entry of a collection wrapped over lines that the file wrapped over lines
 * itself onto the pen, given the column of the lines of the collection it is in: a collection
 * wrapped the same way, or a plain or quoted scalar spread over lines that would start at column
 * `start`, with what it puts on the line it starts on. Their columns are measured from `frame`. A
 * scalar the layout gives no lines for is wrapped afresh by `refilledWithin` within `width`, the
 * column the collection it is in wraps at. One the file's lines no longer hold, such as a plain one a
 * fix added a comma or a bracket to, which would end there and so has to be quoted, between the
 * quote the file prefers, is wrapped afresh too, at the column the file's longest line of it ends
 * at and with its lines where the file started them. A string the file kept on one line goes on one line while a line
 * of its own holds it, and once a fix lengthened it past that, which `outgrown` says, it is
 * wrapped afresh within `width` as well, plain where it can be, since the file gives no column of
 * its own to wrap it at. Undefined for any other entry, and for a scalar that would not read back
 * wrapped afresh, which goes on one line.
 */
function wrappedWithin(
  value: unknown,
  pointer: string,
  start: number,
  frame: number,
  width: number,
  outgrown: boolean,
  layout: Layout,
): { first: string; write: (pen: Pen, held: number) => void } | undefined {
  const record = layout.flows.get(pointer);
  if (record?.wrap !== undefined && isCollection(value)) {
    const { wrap, padded } = record;
    return {
      first: Array.isArray(value) ? "[" : "{",
      write: (pen, held) => wrapOnto(pen, value, pointer, wrap, padded, frame, held, layout),
    };
  }
  if (typeof value !== "string") return undefined;
  const fold = layout.folds.get(pointer);
  // A string goes between the quote the file wrote it between, and one the file wrote plain
  // between the one the file prefers where it has to be quoted.
  const quoting = quoteAt(pointer, layout);
  if (fold === undefined) return outgrown ? refilledWithin(value, "plain", start, width, quoting) : undefined;
  if (fold.style === ">" || fold.indent === undefined) return undefined;
  if (fold.lines.length === 0) return refilledWithin(value, fold.style, start, width, quoting);
  const { style } = fold;
  const column = frame + fold.indent;
  const end = fold.width === undefined ? undefined : frame + fold.width;
  const linesAt = (at: number): string[] | undefined => {
    const lines = style === "plain" ? plainLines(value, fold.lines, at, column, end) : quotedLines(value, fold.lines, style, at, column, end);
    // A plain scalar a fix added a comma or a bracket to would end there inside the collection,
    // so it is wrapped afresh, quoted, as is any string the file's lines no longer hold.
    const kept = style === "plain" && (!lines?.every(inFlowPlain) || FLOW_START.test(lines[0] ?? "")) ? undefined : lines;
    return kept ?? refilledLines(value, style, at, column, end ?? width, quoting);
  };
  const first = linesAt(start)?.[0];
  if (first === undefined) return undefined;
  return { first, write: (pen) => writeLines(pen, linesAt(pen.line.length) ?? [flowScalar(value, false, styled(style, quoting))], column) };
}

/**
 * How to write a string inside a collection wrapped over lines that `refilledLines` wraps afresh
 * within `width`, from column `start`, onto the pen: its lines below the first go two columns past
 * those of the collection it is in, as PyYAML indents a scalar it wraps. Undefined where those
 * lines would not read back, as the string then goes on one line.
 */
function refilledWithin(
  value: string,
  style: "plain" | Quote,
  start: number,
  width: number,
  quoting: Quoting,
): { first: string; write: (pen: Pen, held: number) => void } | undefined {
  // What goes on the line the string starts on does not depend on where the lines below it start.
  const first = refilledLines(value, style, start, start, width, quoting)?.[0];
  if (first === undefined) return undefined;
  return {
    first,
    write: (pen, held) => {
      const column = held + INDENT;
      writeLines(pen, refilledLines(value, style, pen.line.length, column, width, quoting) ?? [flowScalar(value, false, styled(style, quoting))], column);
    },
  };
}

/** Writes the lines of a scalar onto the pen: the first onto the end of its line, and the rest at `column`. */
function writeLines(pen: Pen, [opening = "", ...rest]: readonly string[], column: number): void {
  pen.line += opening;
  const start = pen.scalar ?? pen.done.length;
  for (const line of rest) {
    pen.done.push(pen.line);
    pen.line = line === "" ? "" : `${" ".repeat(column)}${line}`;
  }
  if (rest.length > 0) pen.scalar = start;
}

/**
 * A string inside a flow collection the file wrapped over lines, spelled as the file spelled it —
 * plain, or between double or single quotes — and wrapped afresh: its words fill the line it
 * starts on at column `start`, and each line below, at column `indent`, before the next starts,
 * up to the word that would carry the line past column `width`. That is what a string becomes
 * whose lines the file's no longer describe, as for one a fix moved deeper inside the
 * collection, where the lines the file wrapped it on would no longer fit, that those lines no
 * longer hold, as for a plain one a fix added a comma to, or that the file kept on one line and a
 * fix lengthened past a line of its own. A line is broken only at a single space
 * between two words, which is the space the break reads back as. A string the file kept on one
 * line is quoted as `quoting` says, a plain one that now has to be quoted between its `mark`, and
 * a single-quoted one that cannot be, such as one holding a line break, is double-quoted.
 * Undefined where those lines would not read back as the string.
 */
function refilledLines(text: string, style: "plain" | Quote, start: number, indent: number, width: number, quoting: Quoting): string[] | undefined {
  const spelled = flowScalar(text, false, styled(style, quoting));
  const [first = "", ...words] = spelled.split(/(?<=\S) (?=\S)/);
  const lines: string[] = [];
  let line = first;
  let column = start;
  for (const word of words) {
    if (column + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
      column = indent;
    } else {
      line = `${line} ${word}`;
    }
  }
  lines.push(line);
  // A plain scalar would end at a flow indicator or a comment, which `flowScalar` keeps out of one.
  const plain = spelled === text;
  if (plain && (!lines.every(inFlowPlain) || FLOW_START.test(lines[0] ?? ""))) return undefined;
  return plainReadsAs(lines, text) ? lines : undefined;
}

/**
 * A collection spread one entry to a line as `spread` says, from `base`, the column the line it
 * opens on starts at: its opening bracket, which the caller puts at the end of that line, then
 * a line or more for each entry, with the comments above it and the one after its first line,
 * and its closing bracket on a line of its own.
 */
function spreadLines(value: unknown[] | Record<string, unknown>, pointer: string, base: number, spread: YamlSpread, layout: Layout): string[] {
  const entries: Array<[string | undefined, unknown]> = Array.isArray(value)
    ? value.map((item) => [undefined, item])
    : Object.entries(value);
  const column = base + spread.entries;
  const lines = entries.flatMap(([key, item], index) => {
    const comma = index < entries.length - 1 || spread.trailing ? "," : "";
    const at = joinPointer(pointer, key ?? index);
    const [first = "", ...rest] = flowEntry(key, item, at, column, comma, spread, layout);
    const above = (layout.above.get(at) ?? []).map((text) => (text === "" ? "" : `${" ".repeat(column)}${text}`));
    const after = layout.after.get(at);
    // A scalar entry is on one line, and a collection's first line is where its value starts.
    return [...above, after === undefined ? first : `${first} ${after}`, ...rest];
  });
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  return [open, ...lines, `${" ".repeat(base + spread.close)}${close}`];
}

/**
 * One entry of a collection spread over lines, starting at `column` and followed by `comma`: a
 * scalar after its key, and a collection where the file wrote it — on its line or below its key,
 * on one line or spread over lines. A collection that outgrows its line, or one the file did not
 * write, such as the branch a fix adds to an `anyOf`, goes on one line after its key, or below
 * it as far as the file's first one went, while it fits there, and is spread as `around`, the
 * collection it is in, is spread when it does not, or when it holds one the file spread or a
 * comment on one of its entries, which one line has no room for. Inside a flow collection, block
 * style is no option.
 */
function flowEntry(
  key: string | undefined,
  value: unknown,
  pointer: string,
  column: number,
  comma: string,
  around: YamlSpread,
  layout: Layout,
): string[] {
  // A flow mapping's key runs to its first colon, so a key holding one is quoted.
  const name = key === undefined ? "" : flowScalar(key, key.includes(":"), quoteAt(pointer, layout, true));
  const head = `${" ".repeat(column)}${key === undefined ? "" : `${name}:`}`;
  const gap = key === undefined || tightAfter(name, layout) ? "" : " ";
  if (!isCollection(value)) return [`${head}${gap}${flowNode(value, pointer, layout)}${comma}`];
  const record = layout.flows.get(pointer);
  // One the file spread stays where it opened, and any other goes below its key once it has to.
  const below = key === undefined ? undefined : record?.spread !== undefined ? record.below : (record?.below ?? layout.below);
  if (record?.spread === undefined && !spreadsWithin(pointer, layout) && !commentsWithin(pointer, layout)) {
    const flow = flowNode(value, pointer, layout);
    const width = flowWidth(pointer, layout);
    const after = `${head}${gap}${flow}${comma}`;
    const under = below === undefined ? undefined : `${" ".repeat(column + below)}${flow}${comma}`;
    // One the file wrote below its key stays there, and any other tries after its key first.
    if (record?.below === undefined && after.length <= width) return [after];
    if (under !== undefined && under.length <= width) return [head, under];
  }
  const base = below === undefined ? column : column + below;
  const [open = "", ...rest] = spreadLines(value, pointer, base, record?.spread ?? around, layout);
  const closed = [...rest.slice(0, -1), `${rest[rest.length - 1] ?? ""}${comma}`];
  return below === undefined ? [`${head}${gap}${open}`, ...closed] : [head, `${" ".repeat(base)}${open}`, ...closed];
}

/**
 * A collection in flow style, for one the file wrote that way on one line and for any list of
 * nothing but scalars, or undefined for any other value, an empty collection, and one the flow
 * style would not read back as.
 */
function flowCollection(value: unknown, pointer: string, layout: Layout): string | undefined {
  if (!isCollection(value)) return undefined;
  const scalars = Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null);
  if (!scalars && !layout.flows.has(pointer)) return undefined;
  const flow = flowNode(value, pointer, layout);
  return readsBack(`k: ${flow}\n`, { k: value }) ? flow : undefined;
}

/**
 * How long the line a flow collection is written on may grow: as long as the line the file
 * wrote it on, and to `FLOW_WIDTH` whatever that was, so a collection a fix leaves as it was
 * stays on its line and one it lengthens moves into block style where a short one would not.
 */
function flowWidth(pointer: string, layout: Layout): number {
  return Math.max(FLOW_WIDTH, layout.flows.get(pointer)?.width ?? 0);
}

/** A node inside a flow collection, its collections spaced inside their brackets as the file spaced them. */
function flowNode(value: unknown, pointer: string, layout: Layout): string {
  const spaced = (open: string, entries: string[], close: string): string => {
    if (entries.length === 0) return `${open}${close}`;
    const pad = isPadded(value, pointer, layout) ? " " : "";
    return `${open}${pad}${entries.join(layout.tight ? "," : ", ")}${pad}${close}`;
  };
  if (Array.isArray(value)) {
    return spaced("[", value.map((item, index) => flowNode(item, joinPointer(pointer, index), layout)), "]");
  }
  if (isObject(value)) {
    // A flow mapping's key runs to its first colon, so a key holding one is quoted.
    const entries = Object.entries(value).map(([key, item]) => {
      const at = joinPointer(pointer, key);
      const name = flowScalar(key, key.includes(":"), quoteAt(at, layout, true));
      return `${name}:${tightAfter(name, layout) ? "" : " "}${flowNode(item, at, layout)}`;
    });
    return spaced("{", entries, "}");
  }
  return typeof value === "string" ? flowScalar(value, false, quoteAt(pointer, layout)) : JSON.stringify(value);
}

/**
 * Whether a collection in flow style has a space inside its brackets: as the file spaced it, or
 * for one the file did not write in flow style, as the file's first of the same kind on one line.
 */
function isPadded(value: unknown, pointer: string, layout: Layout): boolean {
  return layout.flows.get(pointer)?.padded ?? layout.padded[Array.isArray(value) ? "sequence" : "mapping"];
}

/**
 * Whether the value after a flow mapping's key, written as `name`, follows its colon with no space
 * between: in a file that writes them that way, after a quoted key, which YAML 1.2 lets a value
 * follow adjacent "to ensure JSON compatibility" (section 7.4.2), and not after a plain one, which
 * would run on through the colon to the value (`{a:1}` is the one key `a:1`).
 */
function tightAfter(name: string, layout: Layout): boolean {
  return layout.tight && (name.startsWith('"') || name.startsWith("'"));
}

/**
 * How a string at `pointer`, or with `key` the key of the entry there, is quoted. One the file
 * quoted keeps the quote the file wrote it between, wherever it is, so a `"type": "object"` stays
 * as it was. One the file did not quote, such as one a fix adds or made unfit to be plain, goes
 * between the quote the file prefers where it has to be quoted, and wherever it is in a file that
 * quotes every one of its kind, as a JSON document saved as `.yaml` quotes every key and string.
 */
function quoteAt(pointer: string, layout: Layout, key = false): Quoting {
  const mark = (key ? layout.keyQuotes : layout.quotes).get(pointer);
  return { mark: mark ?? layout.preferredQuote, kept: mark !== undefined || layout.quotesEvery[key ? "keys" : "strings"] };
}

/** How a string the file wrote in `style` is quoted: between its own quote, or as `quoting` says for a plain one. */
function styled(style: "plain" | Quote, quoting: Quoting): Quoting {
  return style === "plain" ? quoting : { mark: style, kept: true };
}

/**
 * A string inside a flow collection, plain where that reads back as the same string and
 * `quoting` keeps no quote, and quoted as `quoted` says otherwise. With `force`, quoted whatever
 * it holds.
 */
function flowScalar(text: string, force: boolean, quoting?: Quoting): string {
  const plain = !force && !quoting?.kept && isPlain(text, false) && !FLOW_BREAKS.test(text) && !FLOW_START.test(text);
  return plain ? text : quoted(text, quoting?.mark, false);
}

/**
 * A scalar, or an empty collection, written on the line it belongs to, a string quoted as
 * `scalar` says.
 */
function inline(value: unknown, quoting?: Quoting): string {
  if (typeof value === "string") return scalar(value, false, quoting);
  if (Array.isArray(value)) return "[]";
  if (isObject(value)) return "{}";
  return JSON.stringify(value);
}

/**
 * A string as a plain scalar where that reads back as the same string and `quoting` keeps no
 * quote, and quoted as `quoted` says otherwise.
 */
function scalar(text: string, key: boolean, quoting?: Quoting): string {
  return !quoting?.kept && isPlain(text, key) ? text : quoted(text, quoting?.mark, key);
}

/**
 * A string that is quoted, between the quotes the file wrote it between: single quotes
 * where `style` says so and they can hold it, and double quotes otherwise. A single-quoted
 * scalar has no escapes, so a string holding a character YAML asks to be escaped, a line break
 * among them, is double-quoted whatever the file did.
 */
function quoted(text: string, style: Quote | undefined, key: boolean): string {
  if (style !== "'" || UNPRINTABLE.test(text)) return quote(text);
  const single = `'${text.replaceAll("'", "''")}'`;
  return readsBack(key ? `${single}: 0\n` : `k: ${single}\n`, key ? { [text]: 0 } : { k: text }) ? single : quote(text);
}

function isPlain(text: string, key: boolean): boolean {
  if (!startsPlain(text) || readsAsOther(text)) return false;
  return readsBack(key ? `${text}: 0\n` : `k: ${text}\n`, key ? { [text]: 0 } : { k: text });
}

/**
 * Whether a line can be, or start, a plain scalar: nothing it starts with reads as an indicator,
 * and nothing in it as a comment or a key's colon. What the scalar then reads as is another question.
 */
function startsPlain(line: string): boolean {
  if (line === "" || line !== line.trim() || UNPRINTABLE.test(line) || PLAIN_START.test(line) || DOCUMENT_MARKER.test(line)) {
    return false;
  }
  return !line.includes(": ") && !line.includes(" #") && !line.endsWith(":");
}

/** Whether a YAML 1.1 reader takes the plain scalar `text` for something other than a string. */
function readsAsOther(text: string): boolean {
  return [YAML11_BOOLEANS, YAML11_INT, YAML11_FLOAT, YAML11_TIMESTAMP, YAML11_NULL, YAML11_MERGE, YAML11_VALUE].some(
    (pattern) => pattern.test(text),
  );
}

/**
 * A double-quoted scalar. JSON's escapes are all escapes YAML's double-quoted style has too, and
 * what JSON leaves as it is but YAML would not print is escaped the same way.
 */
function quote(text: string): string {
  return JSON.stringify(text).replace(
    /[\x7f-\x9f\u2028\u2029\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * A string over several lines as a literal block scalar, which keeps every line as the file
 * shows it. Left to a quoted scalar is what a block would need an indentation indicator or the
 * keep indicator (`+`) for: a first line that starts with a space, and more than one final
 * line break.
 */
function literalBlock(text: string): { header: string; lines: string[] } | undefined {
  if (!text.includes("\n") || UNPRINTABLE_IN_BLOCK.test(text)) return undefined;
  const clipped = text.endsWith("\n");
  const body = clipped ? text.slice(0, -1) : text;
  if (body.endsWith("\n") || body === "") return undefined;
  const lines = body.split("\n");
  const first = lines.find((line) => line.trim() !== "") ?? "";
  if (/^\s/.test(first)) return undefined;
  const header = clipped ? "|" : "|-";
  const written = `k: ${header}\n${lines.map((line) => (line === "" ? "" : `  ${line}`)).join("\n")}\n`;
  return readsBack(written, { k: text }) ? { header, lines } : undefined;
}

/**
 * A string as the folded block scalar a file wrote it in, on the lines the file wrapped it on:
 * the same lines for the same string, and for one a fix added a sentence to — what `withNote`
 * does to a `description` — those lines with the sentence after the last of them, wrapped at
 * the width of the file's longest line. A file that kept the block on one line gave no width to
 * wrap at, so the sentence goes on that line. Undefined for any other string, and for one the
 * block would not read back as, which is then written as any other string is.
 */
function foldedBlock(text: string, wrapped: readonly string[]): { header: string; lines: string[] } | undefined {
  if (UNPRINTABLE_IN_BLOCK.test(text)) return undefined;
  const clipped = text.endsWith("\n");
  const body = clipped ? text.slice(0, -1) : text;
  if (body.endsWith("\n") || body === "" || wrapped.length === 0) return undefined;
  const header = clipped ? ">" : ">-";
  const same = [...wrapped];
  if (foldsTo(header, same, text)) return { header, lines: same };
  const before = foldValue(wrapped);
  if (before === undefined || !body.startsWith(`${before} `)) return undefined;
  const sentence = body.slice(before.length + 1);
  const width = wrapped.length > 1 ? Math.max(...wrapped.map((line) => line.length)) : Infinity;
  const extended = [...wrapped.slice(0, -1), ...wrapWords(wrapped[wrapped.length - 1] ?? "", sentence, width)];
  if (foldsTo(header, extended, text)) return { header, lines: extended };
  // Words a single space does not separate cannot be wrapped apart, so they stay on the last line.
  const appended = [...wrapped.slice(0, -1), `${wrapped[wrapped.length - 1] ?? ""} ${sentence}`];
  return foldsTo(header, appended, text) ? { header, lines: appended } : undefined;
}

/**
 * A string as the plain scalar a file spread over lines, on the lines the file wrapped it on,
 * the first of them after the key at column `start` and the rest at column `indent`: the same
 * lines for the same string, and for one a fix added a sentence to, those lines with the
 * sentence after the last of them, wrapped where the file's longest line ends: at column `end`
 * where the file says where that is, as it does for a scalar inside a flow collection, since a
 * fix that drops an entry before the scalar moves its first line, and otherwise where the lines
 * end from where they now start. Undefined for any other string, and for one those lines would
 * not read back as.
 */
function plainLines(text: string, wrapped: readonly string[], start: number, indent: number, end?: number): string[] | undefined {
  const [first = ""] = wrapped;
  // What the first line starts with is read as an indicator, which `- ` would make a sequence of
  // under a dash. What the scalar reads as is the folded string's to say, not its first line's:
  // `1` over `(lowest) to 5 (highest).` is a string.
  if (wrapped.length < 2 || !startsPlain(first) || readsAsOther(text) || UNPRINTABLE_IN_BLOCK.test(text)) return undefined;
  if (plainReadsAs(wrapped, text)) return [...wrapped];
  const before = plainValue(wrapped);
  if (before === undefined || !text.startsWith(`${before} `)) return undefined;
  const sentence = text.slice(before.length + 1);
  const width = (end ?? Math.max(...wrapped.map((line, index) => (index === 0 ? start : indent) + line.length))) - indent;
  const extended = [...wrapped.slice(0, -1), ...wrapWords(wrapped[wrapped.length - 1] ?? "", sentence, width)];
  if (plainReadsAs(extended, text)) return extended;
  const appended = [...wrapped.slice(0, -1), `${wrapped[wrapped.length - 1] ?? ""} ${sentence}`];
  return plainReadsAs(appended, text) ? appended : undefined;
}

/**
 * A string as the quoted scalar a file spread over lines, on the lines the file wrapped it on,
 * spelled as the file spelled them: the same lines for the same string, and for one a fix added
 * a sentence to, those lines with the sentence before the closing quote, escaped for the quotes
 * the file used and wrapped where the file's longest line ends, at column `end` where the file
 * says where that is, as `plainLines` wraps one. A string that ends in white space,
 * as one does when its closing quote sits on a line of its own, may have had that white space
 * trimmed before the sentence was added, as a fix does, and then the lines that held only it go.
 * Undefined for any other string, and for one those lines would not read back as.
 */
function quotedLines(
  text: string,
  wrapped: readonly string[],
  mark: '"' | "'",
  start: number,
  indent: number,
  end?: number,
): string[] | undefined {
  const last = wrapped[wrapped.length - 1] ?? "";
  if (wrapped.length < 2 || !wrapped[0]?.startsWith(mark) || !last.endsWith(mark)) return undefined;
  if (plainReadsAs(wrapped, text)) return [...wrapped];
  const before = plainValue(wrapped);
  if (before === undefined) return undefined;
  // A fix trims a description before it adds its sentence, which takes off the space the line
  // break before a closing quote on a line of its own folds into, and any spaces before the quote.
  const kept = text.startsWith(`${before} `) ? before : before.trimEnd();
  if (kept === "" || !text.startsWith(`${kept} `)) return undefined;
  const added = text.slice(kept.length + 1);
  const sentence = mark === '"' ? quote(added).slice(1, -1) : added.replaceAll("'", "''");
  const width = (end ?? Math.max(...wrapped.map((line, index) => (index === 0 ? start : indent) + line.length))) - indent;
  // The lines up to the closing quote, without what the trimmed string no longer holds: a line
  // that held nothing but the quote, the empty lines above it, and the spaces that end the last.
  const body = [...wrapped.slice(0, -1), last.slice(0, -1)];
  if (kept !== before) {
    while (body.length > 1 && body[body.length - 1]!.trim() === "") body.pop();
    body[body.length - 1] = body[body.length - 1]!.trimEnd();
  }
  const open = body[body.length - 1]!;
  const lines = wrapWords(open, sentence, width);
  const extended = [...body.slice(0, -1), ...lines.slice(0, -1), `${lines[lines.length - 1] ?? ""}${mark}`];
  if (plainReadsAs(extended, text)) return extended;
  const appended = [...body.slice(0, -1), `${open === "" ? "" : `${open} `}${sentence}${mark}`];
  return plainReadsAs(appended, text) ? appended : undefined;
}

/**
 * Whether a line of a plain scalar inside a flow collection is text there: it holds nothing in
 * `FLOW_BREAKS`, which would end the scalar, and nothing that starts a comment or reads as a key's colon.
 */
function inFlowPlain(line: string): boolean {
  return !FLOW_BREAKS.test(line) && !line.startsWith("#") && !line.includes(" #") && !/:( |$)/.test(line);
}

function plainText(lines: readonly string[]): string {
  const [first = "", ...rest] = lines;
  return `k: ${first}\n${rest.map((line) => (line === "" ? "" : `  ${line}`)).join("\n")}\n`;
}

function plainReadsAs(lines: readonly string[], text: string): boolean {
  return readsBack(plainText(lines), { k: text });
}

/** The string the lines of a plain scalar spread over lines stand for. */
function plainValue(lines: readonly string[]): string | undefined {
  try {
    const value = parseYaml(plainText(lines));
    return isObject(value) && typeof value.k === "string" ? value.k : undefined;
  } catch {
    return undefined;
  }
}

/** `line` with the words of `sentence` after it, onto new lines where they would pass `width`. */
function wrapWords(line: string, sentence: string, width: number): string[] {
  const lines: string[] = [];
  let current = line;
  for (const word of sentence.split(" ")) {
    if (current !== "" && current.length + 1 + word.length > width) {
      lines.push(current);
      current = word;
    } else {
      current = current === "" ? word : `${current} ${word}`;
    }
  }
  return [...lines, current];
}

/** The string the lines of a folded block scalar stand for, with no final line break. */
function foldValue(lines: readonly string[]): string | undefined {
  try {
    const value = parseYaml(blockText(">-", lines));
    return isObject(value) && typeof value.k === "string" ? value.k : undefined;
  } catch {
    return undefined;
  }
}

function foldsTo(header: string, lines: readonly string[], text: string): boolean {
  return readsBack(blockText(header, lines), { k: text });
}

function blockText(header: string, lines: readonly string[]): string {
  return `k: ${header}\n${lines.map((line) => (line === "" ? "" : `  ${line}`)).join("\n")}\n`;
}

function readsBack(text: string, expected: unknown): boolean {
  try {
    return JSON.stringify(parseYaml(text)) === JSON.stringify(expected);
  } catch {
    return false;
  }
}
