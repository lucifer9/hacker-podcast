import type { PronunciationFix } from './annotations'
import { literalRules, quotedTerms, regexRules, spelledAcronyms, yixingContext, yixingNames } from './pronunciation'

// 把台本段落改写成送去合成的文本：多音词按规则表和 LLM 标注换同音字（可关，可加引号）、形似单词的全大写缩写改成首字母大写、“〇”写成“零”、去掉书名号。
// 网站显示的台本不变。所有替换都与原文等长，所以可以在原文的分词结果上定位，并锁住已替换的位置，
// 先匹配的规则（更长、更具体）优先

export interface SpokenChange {
  from: string
  to: string
}

export interface SpokenParagraph {
  text: string
  changes: SpokenChange[]
}

interface Replacement {
  start: number
  end: number
  spoken: string
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function wordBoundaries(text: string): Set<number> {
  const boundaries = new Set([text.length])
  for (const { index } of segmenter.segment(text))
    boundaries.add(index)
  return boundaries
}

// 单独出现的“一行”在提到僧一行的节目里指人；后接文字类名词的“一行代码”等已由前面的规则锁定
const yixingBare: [word: string, spoken: string] = ['一行', '一形']

function* literalMatches(text: string, [word, spoken]: [string, string]): Generator<Replacement> {
  for (let start = text.indexOf(word); start !== -1; start = text.indexOf(word, start + 1))
    yield { start, end: start + word.length, spoken }
}

function* regexMatches(text: string, rule: (typeof regexRules)[number]): Generator<Replacement> {
  for (const match of text.matchAll(rule.pattern))
    yield { start: match.index, end: match.index + match[0].length, spoken: rule.spoken(match[0]) }
}

function quote(replacement: Replacement): Replacement {
  return { ...replacement, spoken: `“${replacement.spoken}”` }
}

// 规则表的匹配要落在分词边界上；LLM 标注自带定位，不受分词限制（“软着陆”是一个词）。
// 规则都经过试听，重叠时优先。quoted 模式只给规则表的替换加引号：LLM 标注多是“那行”这类非词片段，
// 试听里“那航”加引号后两三次有两次把重音放在“航”上，不加引号好一些
function collectReplacements(text: string, notes: Replacement[], yixingIsPerson: boolean, homophones: 'plain' | 'quoted'): Replacement[] {
  const boundaries = wordBoundaries(text)
  const taken = Array.from<boolean>({ length: text.length }).fill(false)
  const accepted: Replacement[] = []

  const ruleMatches = [
    ...(homophones === 'quoted' ? quotedTerms.flatMap(term => [...literalMatches(text, [term, term])]) : []),
    ...yixingNames.flatMap(rule => [...literalMatches(text, rule)]),
    ...regexRules.flatMap(rule => [...regexMatches(text, rule)]),
    ...[...literalRules].sort(([a], [b]) => b.length - a.length).flatMap(rule => [...literalMatches(text, rule)]),
    ...(yixingIsPerson ? [...literalMatches(text, yixingBare)] : []),
  ]
    .filter(({ start, end }) => boundaries.has(start) && boundaries.has(end))
    .map(match => homophones === 'quoted' ? quote(match) : match)

  for (const candidate of [...ruleMatches, ...notes]) {
    const { start, end } = candidate
    if (taken.slice(start, end).some(Boolean))
      continue
    taken.fill(true, start, end)
    accepted.push(candidate)
  }
  return accepted
}

// 4 个字母以上、元音辅音都有、没有三个连续辅音、不以两个元音开头的全大写词按单词念。
// Y 不在词首时算元音（SYNC），在词首算辅音（YAML）
function readsAsWord(acronym: string): boolean {
  if (spelledAcronyms.has(acronym))
    return false
  const shape = [...acronym].map((char, index) => 'AEIOU'.includes(char) || (char === 'Y' && index > 0) ? 'v' : 'c').join('')
  return shape.includes('v') && shape.includes('c') && !shape.includes('ccc') && !shape.startsWith('vv')
}

function* acronymMatches(text: string): Generator<Replacement> {
  for (const match of text.matchAll(/(?<![A-Za-z])[A-Z]{4,}(?![A-Za-z])/g)) {
    const word = match[0]
    if (readsAsWord(word))
      yield { start: match.index, end: match.index + word.length, spoken: word[0] + word.slice(1).toLowerCase() }
  }
}

function rewriteParagraph(text: string, notes: Replacement[], yixingIsPerson: boolean, homophones: HomophoneMode): SpokenParagraph {
  const homophoneReplacements = homophones === 'off' ? [] : collectReplacements(text, notes, yixingIsPerson, homophones)
  const replacements = [...homophoneReplacements, ...acronymMatches(text)]
    .sort((a, b) => a.start - b.start)

  let spoken = ''
  let cursor = 0
  for (const { start, end, spoken: piece } of replacements) {
    spoken += text.slice(cursor, start) + piece
    cursor = end
  }
  spoken += text.slice(cursor)

  return {
    // Qwen3-TTS 常读错“〇”：2026-12-23 一期的“二〇〇〇年九月”念成了“二郎郎连九月”
    text: spoken.replaceAll('〇', '零').replace(/[《》]/g, ''),
    changes: [
      ...replacements.map(({ start, end, spoken: to }) => ({ from: text.slice(start, end), to })),
      ...Array.from(text.matchAll(/〇+/g), ([from]) => ({ from, to: '零'.repeat(from.length) })),
    ],
  }
}

// 多音词换同音字：
// - off：不换。VoxCPM2 按上下文能读对原文，换字后反而会读错或断错词
// - quoted：换字后把整个原词用中文引号包起来，如“音乐”→“音越”。Qwen3-TTS 读换过字的词常断错，
//   试听里加引号后能当成一个词来读（“音越”明显改善，其余与不加引号相当），ASCII 引号略差；
//   另外给 quotedTerms 里会被拆开念的词（大语言模型）加引号，不换字；LLM 标注不加引号
// - plain：只换字，其余提供商
export type HomophoneMode = 'off' | 'plain' | 'quoted'

export interface SpokenOptions {
  homophones: HomophoneMode
  // LLM 按上下文标注的多音字（tts/annotations.ts），homophones 为 off 时不用
  fixes: PronunciationFix[]
}

// 按整期处理：是否提到僧一行要看全部台本，后面的段落常只写简称
export function toSpokenParagraphs(paragraphs: string[], { homophones, fixes }: SpokenOptions): SpokenParagraph[] {
  const yixingIsPerson = paragraphs.some(paragraph => yixingContext.test(paragraph))
  return paragraphs.map((paragraph, index) => {
    const notes = fixes.filter(fix => fix.paragraph === index)
    return rewriteParagraph(paragraph, notes, yixingIsPerson, homophones)
  })
}
