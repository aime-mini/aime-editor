/**
 * An earlier conversation, told to a new session of a CLI that no longer
 * holds the old one.
 *
 * Some CLIs take the prompt on their command line, so the replay is bounded:
 * the newest exchanges are kept, and a single message longer than the bound
 * keeps its end.
 */

export interface SpokenMessage {
  role: "user" | "assistant";
  text: string;
}

export const REPLAY_LIMIT = 12_000;

const HEADER =
  "This conversation continues in a new session: the CLI no longer holds the earlier one. " +
  "What was said so far, oldest first:";

const FOOTER = "The message to answer now follows.";

/** The replay to put before the next prompt; empty when nothing was said yet. */
export function conversationReplay(messages: readonly SpokenMessage[], limit = REPLAY_LIMIT): string {
  const said = messages
    .map((message) => ({ ...message, text: message.text.trim() }))
    .filter((message) => message.text !== "")
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.text}`);
  if (said.length === 0) return "";
  return [HEADER, newestWithin(said, limit), FOOTER].join("\n\n");
}

/** The newest lines whose total stays within `limit`; at least the end of the last one. */
function newestWithin(lines: readonly string[], limit: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of [...lines].reverse()) {
    const added = line.length + (kept.length > 0 ? 2 : 0);
    if (length + added > limit) break;
    kept.unshift(line);
    length += added;
  }
  if (kept.length === 0) return (lines.at(-1) ?? "").slice(-limit);
  return kept.join("\n\n");
}
