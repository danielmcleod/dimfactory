// The text of an ask, cut to a size a card can show. What is cut is said, with how much of it: a user never approves a
// request believing they saw all of it.

export const DETAIL_MAX = 2000

/** Room the cut note takes (its line break and a count of up to ten digits included). */
const NOTE_ROOM = 48

/**
 * `text` within `max` characters; a longer one ends with a line saying how many characters are not shown. A lone carriage
 * return, which ends a command in some shells but shows as nothing, becomes a line break.
 */
export function cutText(text: string, max: number = DETAIL_MAX): string {
  const s = text.replace(/\r\n?/g, '\n')
  if (s.length <= max) return s
  let keep = Math.max(0, max - NOTE_ROOM)
  // Never half of a character outside the BMP.
  if (keep > 0 && /[\uD800-\uDBFF]/.test(s[keep - 1] ?? '')) keep--
  return `${s.slice(0, keep)}\n(cut: ${s.length - keep} more characters not shown)`
}
