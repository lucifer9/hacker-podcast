import { polyphonic } from 'pinyin-pro'
import { z } from 'zod'

// LLM 按上下文给出的多音字读音标注。规则表只看词面，“看着陆地”写风景读 zhe、讲飞行读 zhuó，只能靠语义判断。
// 每条标注带一小段原文定位，代码用 pinyin-pro 校验读音与替换字，不合规的丢掉，网站台本不变

const pronunciationNoteSchema = z.object({
  // 段号，从 1 开始
  paragraph: z.number().int().positive(),
  // 原样摘自该段的一小段文字，在段内只出现一次，用来定位 word
  context: z.string().min(1),
  word: z.string().min(1),
  // word 每个字在此处的拼音，带声调符号，空格分隔
  reading: z.string().min(1),
  // 与 word 等长，只换读非常见音的多音字
  spoken: z.string().min(1),
})

export interface PronunciationNote extends z.infer<typeof pronunciationNoteSchema> {}

const pronunciationNotesSchema = z.array(pronunciationNoteSchema)

// 定位到原文的替换：paragraph 从 0 开始，start/end 为段内下标
export interface PronunciationFix {
  paragraph: number
  start: number
  end: number
  spoken: string
}

// 模型偶尔会把 JSON 包在 ```json 代码块里
export function parsePronunciationNotes(text: string): PronunciationNote[] {
  const json = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
  return pronunciationNotesSchema.parse(JSON.parse(json))
}

const hanzi = /^\p{Script=Han}+$/u

// GB2312 一级字库（3755 个常用字，0xB0A1～0xD7F9）。模型会挑“鄝”“毪”这类生僻同音字，合成模型未必认得
function gb2312Level1(): Set<string> {
  const decoder = new TextDecoder('gb18030')
  const chars = new Set<string>()
  for (let high = 0xB0; high <= 0xD7; high++) {
    for (let low = 0xA1; low <= (high === 0xD7 ? 0xF9 : 0xFE); low++)
      chars.add(decoder.decode(new Uint8Array([high, low])))
  }
  return chars
}

const commonChars = gb2312Level1()

function readingsOf(char: string): string[] {
  return polyphonic(char, { type: 'array' })[0]
}

function onlyIndexOf(haystack: string, needle: string): number | undefined {
  const index = haystack.indexOf(needle)
  return index !== -1 && index === haystack.lastIndexOf(needle) ? index : undefined
}

// 每个被换掉的字：标注读音是原字的读音之一（字典不收轻声，所以“老子”的“子”只有 zǐ，换成“紫”是防它被念成轻声），
// 替换字是常用字且只有这一个读音（同音同调）
function checkSubstitutions(note: PronunciationNote): string | undefined {
  const word = [...note.word]
  const spoken = [...note.spoken]
  const readings = note.reading.trim().split(/\s+/)
  if (!hanzi.test(note.word) || !hanzi.test(note.spoken))
    return 'word/spoken 须全是汉字'
  if (spoken.length !== word.length || readings.length !== word.length)
    return 'word、spoken、reading 长度不一致'

  const changed = word.flatMap((char, index) => char === spoken[index] ? [] : [index])
  if (!changed.length)
    return '没有换字'
  for (const index of changed) {
    const original = readingsOf(word[index])
    const substitute = readingsOf(spoken[index])
    if (!original.includes(readings[index]))
      return `${word[index]} 没有 ${readings[index]} 这个读音（${original.join('/')}）`
    if (!commonChars.has(spoken[index]))
      return `替换字 ${spoken[index]} 不是常用字`
    if (substitute.length !== 1 || substitute[0] !== readings[index])
      return `替换字 ${spoken[index]} 的读音 ${substitute.join('/')} 不唯一或与 ${readings[index]} 不符`
  }
}

export type NoteCheck = { fix: PronunciationFix } | { reason: string }

export function checkPronunciationNote(paragraphs: string[], note: PronunciationNote): NoteCheck {
  const text = paragraphs[note.paragraph - 1]
  if (text === undefined)
    return { reason: `没有第 ${note.paragraph} 段` }
  const contextStart = onlyIndexOf(text, note.context)
  if (contextStart === undefined)
    return { reason: `context 在该段不是恰好出现一次` }
  const wordOffset = onlyIndexOf(note.context, note.word)
  if (wordOffset === undefined)
    return { reason: `word 在 context 里不是恰好出现一次` }
  const reason = checkSubstitutions(note)
  if (reason)
    return { reason }

  const start = contextStart + wordOffset
  return { fix: { paragraph: note.paragraph - 1, start, end: start + note.word.length, spoken: note.spoken } }
}

function describe(note: PronunciationNote): string {
  return `[${note.paragraph}] ${note.context}：${note.word}(${note.reading})→${note.spoken}`
}

// 不合规的标注丢掉并打 warn，其余转成替换
export function locatePronunciationNotes(paragraphs: string[], notes: PronunciationNote[]): PronunciationFix[] {
  const fixes: PronunciationFix[] = []
  for (const note of notes) {
    const check = checkPronunciationNote(paragraphs, note)
    if ('reason' in check) {
      console.warn('pronunciation note dropped', describe(note), check.reason)
      continue
    }
    console.info('pronunciation note', describe(note))
    fixes.push(check.fix)
  }
  return fixes
}
