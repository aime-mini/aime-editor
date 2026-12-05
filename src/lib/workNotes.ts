/**
 * Work notes: the memories of kind `work`, one per piece of work in progress.
 *
 * A conversation can end without warning - a usage limit, a closed app, a
 * compaction that summarises away the detail - and "continue" in the next one
 * is only as good as what was written down. The AI keeps the notes
 * (`providers/adapter.rs`, MEMORY_PROMPT); this module is Aime's side of it:
 * handing them over when a conversation holds none of them, and noticing a
 * turn that changed files while the notes stayed as they were.
 *
 * Pure: reading the memories is `knowledgeStore.ts`.
 */

import { renderMemory, type Evidence, type Memory } from "./knowledge";

/**
 * Characters of work notes a fresh conversation carries: a few thousand tokens,
 * the newest notes first, so a project with many stale ones cannot crowd out
 * the work that is actually open.
 */
const WORK_NOTES_CHARS = 8_000;

/** Aime's own folder: a change under it is memory being kept, not work being done. */
const AIME_DIR_PREFIX = ".aime/";

/** What a turn is handed of the work notes, and what the next turn compares against. */
export interface WorkNotesTurn {
  /** Null when the turn needs no word about work notes. */
  block: string | null;
  /** Which notes exist and when each was last written; it moves when the AI keeps them. */
  signature: string;
}

/** The state the previous turn of the same conversation left behind. */
export interface PreviousTurn {
  /** The signature the turn started from. */
  signature: string;
  /** The files the turn changed, as the project itself measured them. */
  changedFiles: readonly string[];
}

export interface WorkNotesInput {
  memories: readonly Memory[];
  evidence: Evidence;
  /** The conversation holds nothing of the memory so far: new, compacted, resumed in another CLI. */
  freshConversation: boolean;
  /** Null for the first turn of a conversation. */
  previous: PreviousTurn | null;
}

/** What this turn says about work notes: the open ones for a fresh conversation, a reminder when the last turn left them behind. */
export function workNotesFor(input: WorkNotesInput): WorkNotesTurn {
  const notes = workNotes(input.memories);
  const signature = signatureOf(notes, input.evidence);
  const blocks = [
    input.freshConversation ? openWorkBlock(notes, input.evidence) : null,
    input.previous !== null && notesWereLeftBehind(input.previous, signature)
      ? reminderBlock(workFilesOf(input.previous.changedFiles).length)
      : null,
  ].filter((block): block is string => block !== null);
  return { block: blocks.length === 0 ? null : blocks.join("\n\n"), signature };
}

function workNotes(memories: readonly Memory[]): Memory[] {
  return memories.filter((memory) => memory.kind === "work");
}

function signatureOf(notes: readonly Memory[], evidence: Evidence): string {
  return notes
    .map((note) => `${note.name}@${String(evidence.written(note))}`)
    .sort()
    .join("\n");
}

function workFilesOf(changedFiles: readonly string[]): string[] {
  return changedFiles.filter((file) => !file.startsWith(AIME_DIR_PREFIX));
}

/** The last turn changed project files and no work note was written, rewritten or deleted since it began. */
function notesWereLeftBehind(previous: PreviousTurn, signature: string): boolean {
  return workFilesOf(previous.changedFiles).length > 0 && previous.signature === signature;
}

function openWorkBlock(notes: readonly Memory[], evidence: Evidence): string | null {
  const newestFirst = [...notes].sort((a, b) => evidence.written(b) - evidence.written(a));
  const kept: string[] = [];
  let left = WORK_NOTES_CHARS;
  for (const note of newestFirst) {
    const text = renderMemory(note);
    left -= text.length;
    if (left < 0) break;
    kept.push(text);
  }
  if (kept.length === 0) return null;
  return [
    "<aime_work_in_progress>",
    "Work an earlier conversation left unfinished, as its notes say. If the user asks to continue, this is where it stands. A note is a claim: check it against the code before relying on it, and keep it current as you go.",
    ...kept,
    "</aime_work_in_progress>",
  ].join("\n");
}

function reminderBlock(changedCount: number): string {
  return [
    "<aime_work_note_reminder>",
    `Your last turn changed ${String(changedCount)} file(s) and no work memory was written or updated since. If that work is not finished, record it now in its work memory - the goal, what is done, what is left, the files, the next step, and any approach that failed and why; if it is finished, delete its work memory. Do this before anything else and do not mention it in your answer.`,
    "</aime_work_note_reminder>",
  ].join("\n");
}
