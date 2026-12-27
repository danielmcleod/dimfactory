// JSON in a model's answer: the fenced blocks of its text, and the value one of them (or the text itself) holds. Linear
// in the length of the text: the answer is a model's, and this runs on the core's one thread.

export function tryJson(s: string): unknown {
  try {
    return JSON.parse(s) as unknown
  } catch {
    return undefined
  }
}

/** A fenced block of an answer: the word after its opening fence, and its text. */
export interface FencedBlock {
  info: string
  body: string
}

/**
 * The fenced blocks of a text (LF endings), in order: from three or more backticks or tildes, anywhere in a line, to
 * the first line that starts with a fence as long. A fence with no closing line as long opens with as many of its
 * marks as the longest later one has. Each line is read once: as one expression, an unclosed run of two thousand
 * backticks took ten seconds.
 */
export function fencedBlocks(text: string): FencedBlock[] {
  // Every line that starts with a fence: where the line before it ends, where the fence starts, and its length.
  const closers = [...text.matchAll(/\n[ \t]*(`{3,}|~{3,})/g)].map((m) => {
    const marks = m[1] ?? ''
    return { mark: marks[0], lineEnd: m.index, at: m.index + m[0].length - marks.length, size: marks.length }
  })
  // The longest fence of each kind from this closer to the last.
  const longest: { '`': number; '~': number }[] = []
  let seen = { '`': 0, '~': 0 }
  for (let i = closers.length - 1; i >= 0; i--) {
    const c = closers[i]
    if (c?.mark === '`') seen = { ...seen, '`': Math.max(seen['`'], c.size) }
    else if (c !== undefined) seen = { ...seen, '~': Math.max(seen['~'], c.size) }
    longest[i] = seen
  }

  const out: FencedBlock[] = []
  const open = /`{3,}|~{3,}/g
  let next = 0
  let lineEnd = -1
  for (let m = open.exec(text); m !== null; m = open.exec(text)) {
    const marks = m[0]
    const mark = marks.startsWith('~') ? '~' : '`'
    if (lineEnd < open.lastIndex) lineEnd = text.indexOf('\n', open.lastIndex)
    if (lineEnd === -1) break
    while (next < closers.length && (closers[next]?.lineEnd ?? 0) <= lineEnd) next++
    const size = Math.min(marks.length, longest[next]?.[mark] ?? 0)
    if (size < 3) continue
    let closer = closers[next]
    while (closer !== undefined && (closer.mark !== mark || closer.size < size)) closer = closers[++next]
    if (closer === undefined) break
    const info = text.slice(m.index + size, lineEnd)
    out.push({
      info: /^[ \t]*([\w-]*)/.exec(info)?.[1] ?? '',
      body: text.slice(lineEnd + 1, closer.lineEnd),
    })
    open.lastIndex = closer.at + size
  }
  return out
}

/** The first of an answer's blocks that is JSON (one marked json first), else the text itself, else its `{…}`. */
export function jsonOf(text: string, blocks: readonly FencedBlock[] = fencedBlocks(text)): unknown {
  const isJson = (b: FencedBlock): boolean => b.info.toLowerCase() === 'json'
  for (const b of [...blocks.filter(isJson), ...blocks.filter((x) => !isJson(x))]) {
    const v = tryJson(b.body)
    if (v !== undefined) return v
  }
  const whole = tryJson(text.trim())
  if (whole !== undefined) return whole
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  return start >= 0 && end > start ? tryJson(text.slice(start, end + 1)) : undefined
}
