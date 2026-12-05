/**
 * When a usage limit frees up, said the way a person reads a clock: the time
 * alone for a moment later today, with the day for any other.
 *
 * @param resetsAt epoch milliseconds.
 * @param now epoch milliseconds, the moment the sentence is read.
 */
export function formatLimitReset(resetsAt: number, now: number, locale?: string): string {
  const at = new Date(resetsAt);
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return at.toLocaleString(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(sameDay ? {} : { weekday: "short" }),
  });
}
