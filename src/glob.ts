import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";

/**
 * Expansion of the file patterns a shell leaves alone. cmd.exe and PowerShell pass `*.json` to
 * the program as written, and so does a POSIX shell when the pattern is quoted, so the CLI
 * expands what reaches it itself. The syntax is the shell's: `*` and `?` within one path
 * segment, `[abc]` / `[a-z]` / `[!a]` for one character, and `**` as a segment of its own for
 * any number of directories. A name that starts with `.` is matched only by a segment that
 * starts with `.` too, as in a shell. Braces come first, as in bash and zsh: `{a,b}` stands
 * for each of its comma-separated alternatives in turn, and `{1..3}` for each term of its
 * sequence, and each one is then matched on its own; a `${`, which bash leaves to parameter
 * expansion, opens no group.
 */
export interface GlobOptions {
  /**
   * Read the pattern the way Windows does: `\` separates segments rather than escaping the
   * character after it, and names match without regard to case. Defaults to the platform's.
   */
  windows?: boolean;
}

/**
 * Whether `pattern` holds a wildcard or a brace expression, which is what makes it a pattern
 * rather than a path. Nothing is expanded to tell, so a pattern that stands for more than
 * `MAX_ALTERNATIVES` patterns is still one.
 */
export function isGlob(pattern: string, options: GlobOptions = {}): boolean {
  const windows = isWindows(options);
  return firstGroup(pattern, windows) !== undefined || hasWildcards(pattern, windows);
}

/**
 * The most patterns `expandBraces` expands one into. Bash 5.2 writes up to INT_MAX - 2 terms of a
 * sequence, over two billion, and multiplies the groups of a pattern with no limit, which is more
 * strings than a process holds. Each pattern has to match a file for the argument to be read at
 * all, so one that stands for more than this many is a mistake rather than a directory of schemas.
 */
export const MAX_ALTERNATIVES = 100_000;

/** A pattern whose brace expressions stand for more than `MAX_ALTERNATIVES` patterns. */
export class TooManyAlternativesError extends RangeError {
  readonly pattern: string;
  readonly count: bigint;

  constructor(pattern: string, count: bigint) {
    super(`${pattern} expands to ${count} patterns; schemafit expands a pattern into at most ${MAX_ALTERNATIVES}.`);
    this.name = "TooManyAlternativesError";
    this.pattern = pattern;
    this.count = count;
  }
}

/**
 * The patterns `pattern` stands for once its brace expressions are expanded, in the order bash
 * writes them: `{a,b}{1,2}` is `a1`, `a2`, `b1`, `b2`, and a group may hold another, so
 * `{a,b{c,d}}` is `a`, `bc`, `bd`. A group with no comma in it stands for the terms of the
 * sequence expression it holds, as `parseSequence` reads it, so `tool{1..3}` is `tool1`,
 * `tool2`, `tool3`. A brace whose group holds neither, or one that never closes, is a literal
 * character, and outside Windows `\` keeps the brace, comma, or dot after it from being read as
 * part of a group. A `${` opens no group, nor does a brace inside it up to the `}` that closes it,
 * as in bash, so `${a,b}` stays as it was. Escapes are left in place for the matching that
 * follows. How many patterns there are is worked out before any is written, and more than
 * `MAX_ALTERNATIVES` throws a `TooManyAlternativesError`.
 */
export function expandBraces(pattern: string, options: GlobOptions = {}): string[] {
  const windows = isWindows(options);
  const count = countAlternatives(pattern, windows);
  if (count > MAX_ALTERNATIVES) throw new TooManyAlternativesError(pattern, count);
  return expand(pattern, windows);
}

function expand(pattern: string, windows: boolean): string[] {
  const found = firstGroup(pattern, windows);
  if (found === undefined) return [pattern];
  const { start, group } = found;
  const prefix = pattern.slice(0, start);
  const suffixes = expand(pattern.slice(group.end + 1), windows);
  const alternatives = "sequence" in group ? sequenceTerms(group.sequence) : group.parts.flatMap((part) => expand(part, windows));
  return alternatives.flatMap((alternative) => suffixes.map((suffix) => prefix + alternative + suffix));
}

/** How many patterns `expand` returns for `pattern`, worked out without writing any of them. */
function countAlternatives(pattern: string, windows: boolean): bigint {
  const found = firstGroup(pattern, windows);
  if (found === undefined) return 1n;
  const { group } = found;
  const own = "sequence" in group ? group.sequence.count : group.parts.reduce((sum, part) => sum + countAlternatives(part, windows), 0n);
  return own * countAlternatives(pattern.slice(group.end + 1), windows);
}

/** A group of a brace expression: the alternatives a comma separates in it, or the sequence it holds. */
type Group = { parts: string[]; end: number } | { sequence: Sequence; end: number };

/**
 * The first brace of `pattern` that opens a group, and the group, or nothing when every brace is
 * literal. A `${` opens none, and neither does a brace inside it, up to the `}` that closes it:
 * the bash manual's "Brace Expansion" section says "the string ‘${’ is not considered eligible for
 * brace expansion, and inhibits brace expansion until the closing ‘}’", which it leaves to
 * parameter expansion. So `${a,b}` stays as it is, while the `{x,y}` of `${a}{x,y}` is a group.
 */
function firstGroup(pattern: string, windows: boolean): { start: number; group: Group } | undefined {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\" && !windows) {
      i++;
      continue;
    }
    if (pattern[i] === "$" && pattern[i + 1] === "{") {
      i = closingBrace(pattern, i + 1, windows);
      continue;
    }
    if (pattern[i] !== "{") continue;
    const group = braceGroup(pattern, i, windows);
    if (group !== undefined) return { start: i, group };
  }
  return undefined;
}

/**
 * Where the brace opened at `start` closes, counting the braces nested inside it and leaving out an
 * escaped one, or the end of `pattern` when it never does, as bash 5.2 inhibits brace expansion
 * after a `${` to the end of the word when nothing closes it.
 */
function closingBrace(pattern: string, start: number, windows: boolean): number {
  let depth = 0;
  for (let i = start; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\" && !windows) i++;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i;
  }
  return pattern.length;
}

/**
 * The group opened at `start` and where it closes, or nothing when the brace there is a literal
 * one: it never closes, or neither a comma separates alternatives in it nor does it hold a
 * sequence expression.
 */
function braceGroup(pattern: string, start: number, windows: boolean): Group | undefined {
  const commas: number[] = [];
  let depth = 0;
  for (let i = start; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\" && !windows) i++;
    else if (char === "{") depth++;
    else if (char === "," && depth === 1) commas.push(i);
    else if (char === "}" && --depth === 0) {
      if (commas.length === 0) {
        const sequence = parseSequence(pattern.slice(start + 1, i));
        return sequence === undefined ? undefined : { sequence, end: i };
      }
      const bounds = [start, ...commas, i];
      return { parts: bounds.slice(1).map((bound, k) => pattern.slice(bounds[k]! + 1, bound)), end: i };
    }
  }
  return undefined;
}

/** What bash reads a sequence expression's integers in, `intmax_t`, and what it counts the terms in, `int`. */
const INTMAX_MIN = -(2n ** 63n);
const INTMAX_MAX = 2n ** 63n - 1n;
const INT_MAX = 2n ** 31n - 1n;

const INTEGER_SEQUENCE = /^([+-]?\d+)\.\.([+-]?\d+)(?:\.\.([+-]?\d+))?$/;
const LETTER_SEQUENCE = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([+-]?\d+))?$/;

/** A sequence expression bash expands: `count` terms, `step` apart from `first` on, each as `write` spells it. */
interface Sequence {
  first: bigint;
  step: bigint;
  count: bigint;
  write: (term: bigint) => string;
}

/**
 * The sequence expression `body` is, the text between a group's braces, or nothing when it is
 * none. The bash manual's "Brace Expansion" section defines one as `x..y[..incr]`, "where x and y
 * are either integers or letters, and incr, an optional increment, is an integer", both of the
 * same type. It runs from x to y inclusive, in whichever direction leads there, by the increment,
 * 1 by default; bash reads the increment's size alone, and one of 0 as 1. "If either x or y begins
 * with a zero, each generated term will contain the same number of digits": bash pads each term
 * with zeros to the longer of the two as written, sign included, as `printf("%0*d")` does, so
 * `{01..10}` is `01` to `10` and `{-01..2}` is `-01`, `000`, `001`, `002`. Bash 5.2 pads the term
 * as an `int`, and so writes one beyond 32 bits wrapped around; this pads the whole integer, as
 * bash 5.3 does. Letters run through the characters between them in the C locale, so `{Y..b}`
 * takes in `[`, `\`, and `]`, which the matching then reads as it would have read them written
 * out, as bash's filename expansion does. A bound or increment bash cannot hold in `intmax_t`
 * makes no sequence, nor does one `termCount` refuses, and the group is left as it was.
 */
function parseSequence(body: string): Sequence | undefined {
  const integers = INTEGER_SEQUENCE.exec(body);
  const letters = integers === null ? LETTER_SEQUENCE.exec(body) : null;
  const [, from, to, by] = integers ?? letters ?? [];
  if (from === undefined || to === undefined) return undefined;
  const increment = by === undefined ? 1n : BigInt(by);
  const [first, last] = letters === null ? [BigInt(from), BigInt(to)] : [BigInt(from.charCodeAt(0)), BigInt(to.charCodeAt(0))];
  if (![first, last, increment].every((value) => value >= INTMAX_MIN && value <= INTMAX_MAX)) return undefined;
  const count = termCount(first, last, increment);
  if (count === undefined) return undefined;
  const step = (first <= last ? 1n : -1n) * (increment === 0n ? 1n : magnitude(increment));
  if (letters !== null) return { first, step, count, write: (code) => String.fromCharCode(Number(code)) };
  const width = [from, to].some(zeroPadded) ? Math.max(from.length, to.length) : 0;
  return { first, step, count, write: (term) => padded(term, width) };
}

/**
 * How many terms bash 5.2's `mkseq` in braces.c writes from `first` to `last` by `increment`, or
 * nothing where it writes none and leaves the group as it was. It will not count up by an
 * increment of INTMAX_MIN, whose size `intmax_t` cannot hold, though it counts down or stays put by
 * one; it refuses a distance between the bounds below INTMAX_MIN + 3 or above INTMAX_MAX - 2, which
 * its `SUBOVERFLOW` macro tests on the side the sign of a nonzero `first` can overflow, and not at
 * all for a `first` of 0; and it refuses more than INT_MAX - 2 terms, which it counts in an `int`.
 * So `{1..3000000000}` and `{0..9223372036854775807}` stay literal text.
 */
function termCount(first: bigint, last: bigint, increment: bigint): bigint | undefined {
  if (first < last && increment === INTMAX_MIN) return undefined;
  const distance = last - first;
  if ((first > 0n && distance < INTMAX_MIN + 3n) || (first < 0n && distance > INTMAX_MAX - 2n)) return undefined;
  const steps = magnitude(distance) / (increment === 0n ? 1n : magnitude(increment));
  return steps > INT_MAX - 3n ? undefined : steps + 1n;
}

function sequenceTerms({ first, step, count, write }: Sequence): string[] {
  const terms: string[] = [];
  for (let k = 0n; k < count; k++) terms.push(write(first + k * step));
  return terms;
}

const magnitude = (value: bigint): bigint => (value < 0n ? -value : value);

/** Whether an integer of a sequence expression, as written, begins with a zero that pads it. */
const zeroPadded = (written: string): boolean => /^-?0\d/.test(written);

/** `term` padded with zeros to `width` characters, a minus sign included, as `printf("%0*d")` pads it. */
function padded(term: bigint, width: number): string {
  const digits = magnitude(term).toString();
  return term < 0n ? `-${digits.padStart(width - 1, "0")}` : digits.padStart(width, "0");
}

/** One alternative of a pattern and the files it names. */
export interface GlobExpansion {
  /** The alternative, after brace expansion, as `expandBraces` returns it. */
  pattern: string;
  /**
   * The files it matches, sorted, and empty when it matches none. An alternative without a
   * wildcard names the one path it spells, whether or not that exists, as in a shell.
   */
  matches: string[];
}

/** Every alternative of `pattern`, in order, each with the files it matches. */
export async function expandPattern(pattern: string, options: GlobOptions = {}): Promise<GlobExpansion[]> {
  const windows = isWindows(options);
  const expanded = firstGroup(pattern, windows) !== undefined;
  const expansions: GlobExpansion[] = [];
  for (const alternative of expandBraces(pattern, options)) {
    // A pattern that had no braces is returned exactly as written, which is what it always was;
    // an alternative brace expansion produced loses the escapes the expansion left in it.
    const literal = expanded ? unescape(alternative, windows) : alternative;
    const matches = hasWildcards(alternative, windows) ? await matchGlob(alternative, windows) : [literal];
    expansions.push({ pattern: alternative, matches });
  }
  return expansions;
}

/**
 * Every file `pattern` matches: the matches of each alternative of its brace expressions in
 * turn, each sorted, and a file two alternatives match once. A pattern without a wildcard is
 * returned as it is, whether or not it exists, so reading it reports the error a path deserves.
 * Directories are never matched, because a schema is a file.
 */
export async function expandGlob(pattern: string, options: GlobOptions = {}): Promise<string[]> {
  const found = new Set<string>();
  for (const { matches } of await expandPattern(pattern, options)) for (const match of matches) found.add(match);
  return [...found];
}

function hasWildcards(pattern: string, windows: boolean): boolean {
  return splitPattern(pattern, windows).segments.some((segment) => hasWildcard(segment, windows));
}

/** The files a pattern without brace expressions matches, sorted. */
async function matchGlob(pattern: string, windows: boolean): Promise<string[]> {
  const { segments, offsets } = splitPattern(pattern, windows);
  const first = segments.findIndex((segment) => hasWildcard(segment, windows));

  // The text in front of the first wildcard is the directory the search starts in, kept exactly
  // as the user wrote it, and every match continues it with the separator they used there, so a
  // match reads as a path under the one they typed.
  const start = offsets[first]!;
  const before = pattern.slice(0, start);
  const separator = start > 0 && isSeparator(pattern[start - 1]!, windows) ? pattern[start - 1]! : windows ? "\\" : "/";
  const base = unescape(isRoot(before, windows) ? before : before.replace(windows ? /[\\/]+$/ : /\/+$/, ""), windows);
  const found = new Set<string>();
  await search(base, segments.slice(first), { windows, separator }, found);
  return [...found].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isWindows(options: GlobOptions): boolean {
  return options.windows ?? process.platform === "win32";
}

const isSeparator = (char: string, windows: boolean): boolean => char === "/" || (windows && char === "\\");

/** Whether `prefix` is where a path starts (`/`, `C:\`), which keeps its separator, rather than a directory. */
const isRoot = (prefix: string, windows: boolean): boolean =>
  /^\/+$/.test(prefix) || (windows && /^([\\/]+|[A-Za-z]:[\\/]*)$/.test(prefix));

/** The pattern's segments, each with the offset it starts at. Empty segments are dropped. */
function splitPattern(pattern: string, windows: boolean): { segments: string[]; offsets: number[] } {
  const segments: string[] = [];
  const offsets: number[] = [];
  let start = 0;
  for (let i = 0; i <= pattern.length; i++) {
    if (i < pattern.length && !isSeparator(pattern[i]!, windows)) continue;
    if (i > start) {
      segments.push(pattern.slice(start, i));
      offsets.push(start);
    }
    start = i + 1;
  }
  return { segments, offsets };
}

function hasWildcard(segment: string, windows: boolean): boolean {
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    if (char === "\\" && !windows) i++;
    else if (char === "*" || char === "?") return true;
    else if (char === "[" && classEnd(segment, i, windows) !== -1) return true;
  }
  return false;
}

/** Where the bracket expression opened at `start` closes, or -1 when it does not, and `[` is literal. */
function classEnd(segment: string, start: number, windows: boolean): number {
  let i = start + 1;
  if (segment[i] === "!" || segment[i] === "^") i++;
  // A `]` right after the opening bracket is a member of the class rather than its end.
  if (segment[i] === "]") i++;
  for (; i < segment.length; i++) {
    if (segment[i] === "\\" && !windows) i++;
    else if (segment[i] === "]") return i;
  }
  return -1;
}

function unescape(segment: string, windows: boolean): string {
  return windows ? segment : segment.replace(/\\(.)/g, "$1");
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\/-]/g;
const escapeRegex = (text: string): string => text.replace(REGEX_SPECIAL, "\\$&");

/** A wildcard segment as a regular expression over one directory entry's name. */
export function segmentRegex(segment: string, windows = process.platform === "win32"): RegExp {
  let source = "";
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]!;
    if (char === "\\" && !windows && i + 1 < segment.length) {
      source += escapeRegex(segment[++i]!);
    } else if (char === "*") {
      source += ".*";
    } else if (char === "?") {
      source += ".";
    } else if (char === "[" && classEnd(segment, i, windows) !== -1) {
      const end = classEnd(segment, i, windows);
      let body = segment.slice(i + 1, end);
      const negated = body.startsWith("!") || body.startsWith("^");
      if (negated) body = body.slice(1);
      const members = (windows ? body : body.replace(/\\(.)/g, "$1")).replace(/[\\\]^[]/g, "\\$&");
      source += `[${negated ? "^" : ""}${members}]`;
      i = end;
    } else {
      source += escapeRegex(char);
    }
  }
  return new RegExp(`^${source}$`, windows ? "is" : "s");
}

async function entries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir === "" ? "." : dir, { withFileTypes: true });
  } catch {
    // A directory that is not there, or cannot be listed, matches nothing, as in a shell.
    return [];
  }
}

async function isDirectory(dir: string, entry: Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(join(dir, entry.name))).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(dir: string, entry: Dirent): Promise<boolean> {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(join(dir, entry.name))).isFile();
  } catch {
    return false;
  }
}

interface SearchOptions {
  windows: boolean;
  /** What a match puts between a directory and the name under it. */
  separator: string;
}

function join(dir: string, name: string, separator = "/"): string {
  if (dir === "") return name;
  return /[\\/]$/.test(dir) ? `${dir}${name}` : `${dir}${separator}${name}`;
}

const hidden = (name: string, segment: string): boolean => name.startsWith(".") && !segment.startsWith(".");

async function search(dir: string, segments: readonly string[], options: SearchOptions, found: Set<string>): Promise<void> {
  const { windows, separator } = options;
  const [segment, ...rest] = segments;
  if (segment === undefined) return;

  if (segment === "**") {
    // Zero directories: the rest of the pattern applies right here.
    if (rest.length === 0) {
      await search(dir, ["*"], options, found);
    } else {
      await search(dir, rest, options, found);
    }
    for (const entry of await entries(dir)) {
      // Not through a symbolic link, which could lead back up the tree it came from.
      if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
      await search(join(dir, entry.name, separator), segments, options, found);
    }
    return;
  }

  if (!hasWildcard(segment, windows)) {
    const next = join(dir, unescape(segment, windows), separator);
    if (rest.length > 0) {
      await search(next, rest, options, found);
      return;
    }
    try {
      if ((await stat(next)).isFile()) found.add(next);
    } catch {
      // Not there: nothing to add.
    }
    return;
  }

  const regex = segmentRegex(segment, windows);
  for (const entry of await entries(dir)) {
    if (hidden(entry.name, segment) || !regex.test(entry.name)) continue;
    if (rest.length > 0) {
      if (await isDirectory(dir, entry)) await search(join(dir, entry.name, separator), rest, options, found);
    } else if (await isFile(dir, entry)) {
      found.add(join(dir, entry.name, separator));
    }
  }
}
