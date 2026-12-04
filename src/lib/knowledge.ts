/**
 * Aime's knowledge of a project: a tree of small memories, and the choice of
 * which ones a turn needs.
 *
 * One file per memory under `.aime/memory/`, each one fact - a decision the
 * person made, how this codebase does something, what a folder is for, a trap
 * someone fell into, work left unfinished - with the folder it applies to and the files it can be
 * checked against. The folders make the tree: a memory about `src/cart` is
 * inherited by every file under it, the way a stylesheet or `.gitignore` is,
 * and one scoped to `/` holds for the whole project.
 *
 * Which memories a turn needs is the AI's call, not Aime's: matching words
 * cannot see that "how prices are rounded" is about "money is integer cents",
 * and the model can. So a conversation is handed the index - one line per
 * memory, the summary being the fact itself - and the AI opens the files that
 * bear on the request, the way a person reads a table of contents. Past what
 * one turn should carry, the index is the whole project's lines and the
 * folders in view, up to a ceiling, and a page per folder for the rest.
 * Nothing is summarised and nothing is thrown away, and a memory whose
 * evidence changed since it was written is marked for checking rather than
 * trusted.
 *
 * Pure: reading the files is `knowledgeStore.ts`.
 */

import { fingerprint } from "./fingerprint";

export const MEMORY_DIR = ".aime/memory";

export type MemoryKind = "decision" | "convention" | "structure" | "pitfall" | "work";
export const KINDS: readonly MemoryKind[] = ["decision", "convention", "structure", "pitfall", "work"];

/** The whole project, as a scope. */
export const ROOT_SCOPE = "/";

export interface Memory {
  /** Kebab-case, unique; the file is `<name>.md`. */
  name: string;
  kind: MemoryKind;
  /** The folder it applies to, relative to the project root with forward slashes; `/` for all of it. */
  scope: string;
  summary: string;
  /** Where it can be checked, relative to the project root. */
  files: string[];
  /** The day it was last written, `YYYY-MM-DD`, as the writer stated it. */
  updated: string;
  body: string;
}

/** The files a turn works on, relative to the project root: which folders a large index opens on. */
export type Focus = readonly string[];

/**
 * What a memory can be checked against: when each cited file was last changed
 * (null for one that no longer exists), and when the memory's own file was
 * last written. Both are the filesystem's word, not the writer's - a date the
 * AI puts in the header is a claim like the rest of the memory.
 */
export interface Evidence {
  changed: (file: string) => number | null;
  written: (memory: Memory) => number;
}

/**
 * Characters of index lines a turn carries whole: about ten thousand tokens,
 * a fraction of any provider's context. A ceiling by characters rather than
 * by lines, because summaries run long: two hundred lines measured 71k
 * characters on a large project. Past it the index goes by folder.
 */
const INDEX_CHARS = 40_000;

/**
 * Memories a page of a large index holds before its folder is split into a
 * page per subfolder, so a page stays a read the AI can afford.
 */
const PAGE_MEMORIES = 60;

/** Reads one memory file; null when it is not a memory. */
export function parseMemory(text: string, fileName: string): Memory | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (match === null) return null;
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  const kind = fields.get("kind") as MemoryKind | undefined;
  const summary = fields.get("summary") ?? "";
  if (kind === undefined || !KINDS.includes(kind) || summary === "") return null;
  return {
    name: fields.get("name") || fileName.replace(/\.md$/i, ""),
    kind,
    scope: normalizeScope(fields.get("scope") ?? ROOT_SCOPE),
    summary,
    files: (fields.get("files") ?? "").split(",").map(citedPath).filter(Boolean),
    updated: fields.get("updated") ?? "",
    body: match[2].trim(),
  };
}

/** One memory as its file reads. */
export function renderMemory(memory: Memory): string {
  return [
    "---",
    `name: ${memory.name}`,
    `kind: ${memory.kind}`,
    `scope: ${memory.scope}`,
    `summary: ${memory.summary}`,
    `files: ${memory.files.join(", ")}`,
    `updated: ${memory.updated}`,
    "---",
    memory.body,
    "",
  ].join("\n");
}

/** A name for a memory from what it says: lowercase words joined by dashes. */
export function nameFor(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 6)
    .join("-");
}

/** One line of the index, under a key that stays put while its text changes. */
export interface IndexLine {
  key: string;
  text: string;
}

/**
 * The index a turn is handed: every memory, one line each - or past the
 * ceiling, the lines most likely to bear on the turn and a page per area that
 * lists every memory of it, so nothing is out of reach.
 */
export interface MemoryIndex {
  total: number;
  memories: IndexLine[];
  /** The pages of a large index; empty while every memory is listed. */
  areas: IndexLine[];
}

/**
 * What a conversation's CLI already holds of the index: each line's key and
 * the fingerprint of its text. Kept with the session, so a resumed
 * conversation is sent only what changed.
 */
export type HandedIndex = Readonly<Record<string, string>>;

/** The index of a project's memories for a turn on the files of `focus`; null when it remembers nothing. */
export function memoryIndex(
  memories: readonly Memory[],
  focus: Focus,
  evidence: Evidence,
): MemoryIndex | null {
  if (memories.length === 0) return null;
  const texts = new Map(memories.map((memory) => [memory, turnLine(memory, evidence)]));
  const listed = (held: readonly Memory[]): IndexLine[] =>
    inTreeOrder(held).map((memory) => ({ key: memoryKey(memory), text: texts.get(memory) ?? "" }));
  if (fitsWhole(memories)) return { total: memories.length, memories: listed(memories), areas: [] };
  const areas = areasOf(memories).map((area) => ({ key: `${AREA_KEY}${area.scope}`, text: areaLine(area) }));
  const shown = takeWithin(
    [...memories].sort(byRelevance(focus)),
    INDEX_CHARS - charsOf(areas.map((area) => area.text)),
    (memory) => texts.get(memory) ?? "",
  );
  return { total: memories.length, memories: listed(shown), areas };
}

/**
 * What a conversation is handed: the whole index, and how to use it. Null for
 * a project that remembers nothing yet - the standing instructions already say
 * where memories go.
 */
export function memoryBlock(memories: readonly Memory[], focus: Focus, evidence: Evidence): string | null {
  const index = memoryIndex(memories, focus, evidence);
  return index === null ? null : wholeBlock(index);
}

/**
 * What a turn of a conversation is handed, given what its CLI already holds:
 * the whole index the first time, then only the lines that changed - an index
 * sent again in full on every change sits in the history once per change, and
 * that is what drives a long conversation into compaction. `handed` is null
 * for a CLI that holds nothing: a new session, or one that just compacted.
 */
export function handOff(
  index: MemoryIndex | null,
  handed: HandedIndex | null,
): { block: string | null; handed: HandedIndex | null } {
  if (index === null) return { block: null, handed: null };
  const lines = [...index.memories, ...index.areas];
  const now = new Map(lines.map((line) => [line.key, fingerprint(line.text)]));
  const next = Object.fromEntries(now);
  if (handed === null) return { block: wholeBlock(index), handed: next };
  const before = new Map(Object.entries(handed));
  const changed = lines.filter((line) => before.get(line.key) !== now.get(line.key));
  const gone = [...before.keys()].filter((key) => !now.has(key));
  const block = changed.length === 0 && gone.length === 0 ? null : changesBlock(changed, gone);
  return { block, handed: next };
}

function wholeBlock(index: MemoryIndex): string {
  const paged = index.areas.length > 0;
  const scope = paged
    ? ` - ${String(index.memories.length)} listed here (the user's decisions, work in progress, the folders in view, then the newest), and every one of them on its folder's page below`
    : "";
  return [
    "<aime_memory>",
    `The index of what Aime remembers about this project: ${String(index.total)} memories in ${MEMORY_DIR}/, one line each${scope}. Before you act, decide by meaning - not by matching words - which of them bear on this request, and open those files for the detail. The user's decisions outrank your defaults. A line marked STALE cites code that changed after it was written: check it before relying on it, then update or delete it.`,
    ...index.memories.map((line) => line.text),
    ...(paged ? ["## Every memory, by folder - open the page of any folder that bears on the request"] : []),
    ...index.areas.map((line) => line.text),
    "</aime_memory>",
  ].join("\n");
}

function changesBlock(changed: readonly IndexLine[], gone: readonly string[]): string {
  const goneMemories = gone
    .filter((key) => key.startsWith(MEMORY_KEY))
    .map((key) => `\`${key.slice(MEMORY_KEY.length)}\``);
  const goneAreas = gone.filter((key) => key.startsWith(AREA_KEY)).map((key) => key.slice(AREA_KEY.length));
  return [
    "<aime_memory_changes>",
    "The memory index you hold changed since it was handed to you; the rest of it still holds.",
    ...(changed.length === 0 ? [] : ["New or changed lines:", ...changed.map((line) => line.text)]),
    ...(goneMemories.length === 0
      ? []
      : [`No longer listed - deleted, or now only on its folder's page: ${goneMemories.join(", ")}`]),
    ...(goneAreas.length === 0 ? [] : [`Pages no longer kept: ${goneAreas.join(", ")}`]),
    "</aime_memory_changes>",
  ].join("\n");
}

const MEMORY_KEY = "memory:";
const AREA_KEY = "area:";

function memoryKey(memory: Memory): string {
  return `${MEMORY_KEY}${memory.name}`;
}

/** Whether every memory's plain line fits one turn - the evidence-free test, so the pages agree with the block. */
function fitsWhole(memories: readonly Memory[]): boolean {
  return charsOf(memories.map(line)) <= INDEX_CHARS;
}

function charsOf(texts: readonly string[]): number {
  return texts.reduce((sum, text) => sum + text.length + 1, 0);
}

/** The leading items, in order, whose texts fit `budget` characters: a lower-ranked line never displaces a higher one. */
function takeWithin<T>(items: readonly T[], budget: number, textOf: (item: T) => string): T[] {
  let left = budget;
  const taken: T[] = [];
  for (const item of items) {
    left -= textOf(item).length + 1;
    if (left < 0) break;
    taken.push(item);
  }
  return taken;
}

/**
 * The order a large index fills its listed lines in: the user's decisions,
 * which outrank the AI's defaults; then unfinished work, which a "continue"
 * needs; then what applies to the files in view; then the newest of the rest.
 */
function byRelevance(focus: Focus): (a: Memory, b: Memory) => number {
  const rank = (memory: Memory) => {
    if (memory.kind === "decision") return 0;
    if (memory.kind === "work") return 1;
    return memory.scope === ROOT_SCOPE || focus.some((file) => covers(memory.scope, file)) ? 2 : 3;
  };
  return (a, b) => rank(a) - rank(b) || newestFirst(a, b);
}

/**
 * A folder's page of a large index. `below` when it holds the subfolders'
 * memories too; a folder with more than a page's worth gives each subfolder
 * a page of its own and keeps only its own memories.
 */
interface Area {
  scope: string;
  memories: Memory[];
  below: boolean;
}

/** The pages of a large index: the project split by folder until each page fits. */
function areasOf(memories: readonly Memory[]): Area[] {
  return split(ROOT_SCOPE, memories);
}

function split(scope: string, held: readonly Memory[]): Area[] {
  const own = held.filter((memory) => memory.scope === scope);
  const deeper = held.filter((memory) => memory.scope !== scope);
  if (held.length <= PAGE_MEMORIES || deeper.length === 0)
    return [{ scope, memories: [...held], below: true }];
  const children = new Map<string, Memory[]>();
  for (const memory of deeper) {
    const child = childOf(scope, memory.scope);
    children.set(child, [...(children.get(child) ?? []), memory]);
  }
  return [
    ...(own.length === 0 ? [] : [{ scope, memories: own, below: false }]),
    ...[...children.keys()].sort().flatMap((child) => split(child, children.get(child) ?? [])),
  ];
}

/** The folder directly under `scope` on the way to `descendant`. */
function childOf(scope: string, descendant: string): string {
  const rest = scope === ROOT_SCOPE ? descendant : descendant.slice(scope.length + 1);
  const next = rest.split("/")[0];
  return scope === ROOT_SCOPE ? next : `${scope}/${next}`;
}

function areaLabel(area: Area): string {
  return area.below ? `${area.scope} and its subfolders` : `${area.scope} itself`;
}

function areaLine(area: Area): string {
  return `- ${areaLabel(area)}: ${String(area.memories.length)} · ${pagePath(area.scope)}`;
}

function inTreeOrder(memories: readonly Memory[]): Memory[] {
  return treeOf(memories).flatMap((node) => node.memories);
}

/** A folder that has memories, and its own. */
interface Node {
  scope: string;
  memories: Memory[];
}

/** One page of the index: where it is written, and what it says. */
export interface IndexPage {
  path: string;
  content: string;
}

/** Where the per-folder pages of a large index live. */
export const INDEX_DIR = `${MEMORY_DIR}/index`;

/**
 * The pages a large index refers to: every memory of a folder, one line each,
 * on a page of its own. None while the index is small - the block a
 * conversation is handed already lists every memory, and a page nobody is
 * sent to is a file to keep in step for nothing.
 */
export function renderPages(memories: readonly Memory[]): IndexPage[] {
  if (fitsWhole(memories)) return [];
  return areasOf(memories).map((area) => ({
    path: pagePath(area.scope),
    content: [`# Memories for ${areaLabel(area)}`, "", ...inTreeOrder(area.memories).map(line), ""].join(
      "\n",
    ),
  }));
}

function line(memory: Memory): string {
  return `- ${memory.kind} \`${memory.name}\` (${memory.scope}) - ${memory.summary}`;
}

function pagePath(scope: string): string {
  return `${INDEX_DIR}/${scope === ROOT_SCOPE ? "_root" : scope.replace(/[^\w.-]+/g, "_")}.md`;
}

/** Every folder that has memories, with its own, the whole project first. */
export function treeOf(memories: readonly Memory[]): Node[] {
  return [...new Set(memories.map((memory) => memory.scope))]
    .sort((a, b) => (a === ROOT_SCOPE ? -1 : b === ROOT_SCOPE ? 1 : a.localeCompare(b)))
    .map((scope) => ({
      scope,
      memories: memories.filter((memory) => memory.scope === scope).sort(newestFirst),
    }));
}

/** Whether a memory cites code that is gone, or changed after the memory was written. */
export function isStale(memory: Memory, evidence: Evidence): boolean {
  return staleFiles(memory, evidence).length > 0;
}

/** The cited files that are gone, or changed after the memory's own file was last written. */
function staleFiles(memory: Memory, evidence: Evidence): string[] {
  const writtenAt = evidence.written(memory);
  return memory.files.filter((file) => {
    const at = evidence.changed(file);
    return at === null || at > writtenAt;
  });
}

/** An index line as a turn reads it: the same line, and why it may no longer hold. */
function turnLine(memory: Memory, evidence: Evidence): string {
  const stale = staleFiles(memory, evidence);
  return stale.length === 0 ? line(memory) : `${line(memory)} - STALE, changed since: ${stale.join(", ")}`;
}

function covers(scope: string, file: string): boolean {
  return scope === ROOT_SCOPE || file === scope || file.startsWith(`${scope}/`);
}

/**
 * A path a memory cites, spelled the way the evidence looks it up: forward
 * slashes, relative to the root, a folder without its trailing slash.
 */
export function citedPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** A folder as a scope: forward slashes, no leading or trailing slash, `/` for the root. */
export function normalizeScope(scope: string): string {
  const clean = scope.replace(/\\/g, "/").replace(/^\.?\/+|\/+$/g, "");
  return clean === "" || clean === "." ? ROOT_SCOPE : clean;
}

function newestFirst(a: Memory, b: Memory): number {
  return b.updated.localeCompare(a.updated);
}
