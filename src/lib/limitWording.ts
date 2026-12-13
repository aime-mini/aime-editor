import type { UiAiEvent } from "./types";

/**
 * How AI CLIs word a used-up usage limit, for the CLIs that do not report one
 * in a structured line the way Claude Code does.
 *
 * The wording is read, not captured from a refused turn (a limit cannot be
 * provoked on cue): the strings of the Codex 0.146.0 binary - "You've hit your
 * usage limit. Upgrade to Plus ...", "... for <model>. Switch to another model
 * ..." - and of the Gemini CLI 0.73.0 package - "You have exhausted your daily
 * quota on this model.", "You have exhausted your capacity on this model. Your
 * quota will reset after 3h20m1s." The last patterns are the wording such
 * messages share, so a CLI added through providers.json is recognised as well.
 */
const LIMIT_WORDING: readonly RegExp[] = [
  /\byou(?:'|’)ve hit your usage limit\b/i,
  /\byou have exhausted your (?:daily )?(?:quota|capacity)\b/i,
  /\bquota will reset after\b/i,
  /\busage limit\b/i,
  /\bquota exceeded\b/i,
  /\bRESOURCE_EXHAUSTED\b/,
];

/** "reset after 3h20m1s": the wait Gemini names, hours and minutes optional. */
const RESET_AFTER = /reset after\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+(?:\.\d+)?)s)?/i;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;

/** What a message says about a usage limit; null when it is not about one. */
export interface LimitSaid {
  /** When the limit frees up, in epoch milliseconds, when the message names the wait. */
  resetsAt?: number;
}

/** Whether `message` says a usage limit is used up, and when it frees up if it says that. */
export function usageLimitIn(message: string, now: number = Date.now()): LimitSaid | null {
  if (!LIMIT_WORDING.some((pattern) => pattern.test(message))) return null;
  const wait = RESET_AFTER.exec(message);
  if (wait === null) return {};
  const [, hours, minutes, seconds] = wait;
  const waitSeconds =
    unitsOf(hours) * SECONDS_PER_HOUR + unitsOf(minutes) * SECONDS_PER_MINUTE + unitsOf(seconds);
  return waitSeconds > 0 ? { resetsAt: now + waitSeconds * MS_PER_SECOND } : {};
}

/**
 * What a failed turn's message becomes: the error, and - when it is about a
 * usage limit - the limit event ahead of it, as Claude Code's report is.
 */
export function failureEvents(message: string): UiAiEvent[] {
  const error: UiAiEvent = { kind: "error", message };
  const limit = usageLimitIn(message);
  if (limit === null) return [error];
  return [{ kind: "limit", ...(limit.resetsAt === undefined ? {} : { resetsAt: limit.resetsAt }) }, error];
}

/** A captured number of hours, minutes or seconds; a unit the message leaves out is none. */
function unitsOf(captured: string | undefined): number {
  return captured === undefined ? 0 : Number(captured);
}
