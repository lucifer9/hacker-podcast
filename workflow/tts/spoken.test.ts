import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- no vitest here; runs on node:test via tsx
import { describe, it } from 'node:test'
import { toSpokenParagraphs } from './spoken'

function spoken(...paragraphs: string[]): string[] {
  return toSpokenParagraphs(paragraphs, { homophones: 'plain', fixes: [] }).map(paragraph => paragraph.text)
}

describe('toSpokenParagraphs', () => {
  it('rewrites polyphone words on word boundaries', () => {
    assert.deepEqual(spoken('命令行工具越来越轻量'), ['命令航工具越来越轻亮'])
    assert.deepEqual(spoken('按回车换行之后'), ['按回车换航之后'])
    assert.deepEqual(spoken('银行行长'), ['银行航长'])
    assert.deepEqual(spoken('重新启动服务'), ['崇新启动服务'])
    assert.deepEqual(spoken('该怎么做净室开发'), ['该怎么做静室开发'])
  })

  it('leaves matches that straddle word boundaries alone', () => {
    for (const text of ['很多行为', '判断行为', '应该行动', '进行内部审查', '执行长', '这一行动', '进行数据分析', '加重新的负担', '重装上阵', '干净室内'])
      assert.deepEqual(spoken(text), [text], text)
  })

  it('reads 行 as háng in line counts', () => {
    assert.deepEqual(spoken('一行代码'), ['一航代码'])
    assert.deepEqual(spoken('十万行代码'), ['十万航代码'])
    assert.deepEqual(spoken('第3行报错'), ['第3航报错'])
    assert.deepEqual(spoken('代码行号'), ['代码航号'])
  })

  it('reads 帧 as zhēn with its counting words', () => {
    assert.deepEqual(spoken('每秒只能跑 17 帧。'), ['每秒只能跑 17 侦。'])
    assert.deepEqual(spoken('帧率掉到三十以下'), ['侦率掉到三十以下'])
    assert.deepEqual(spoken('插入一个关键帧'), ['插入一个关键侦'])
    assert.deepEqual(spoken('逐帧分析每一帧画面，一帧一帧地看'), ['逐侦分析每一侦画面，一侦一侦地看'])
  })

  it('does not guess 一行 without a line noun', () => {
    assert.deepEqual(spoken('代表团一行抵达'), ['代表团一行抵达'])
    assert.deepEqual(spoken('考察团一行三人'), ['考察团一行三人'])
  })

  it('reads the monk 一行 as xíng across the episode', () => {
    assert.deepEqual(
      spoken('唐代的僧一行主持编制了大衍历。', '这一行字是一行的真迹。'),
      ['唐代的僧一形主持编制了大衍历。', '这一航字是一形的真迹。'],
    )
    assert.deepEqual(spoken('一行禅师的这一行为'), ['一形禅师的这一行为'])
  })

  it('reads word-like all-caps acronyms as words', () => {
    assert.deepEqual(spoken('这封信反对《TRACE Act》。'), ['这封信反对Trace Act。'])
    assert.deepEqual(spoken('NVIDIA 的 CUDA'), ['Nvidia 的 Cuda'])
    for (const text of ['AI 和 API', 'LLM', 'HTTPS', 'ADHD', 'IEEE', 'GPIO', 'OpenAI'])
      assert.deepEqual(spoken(text), [text], text)
  })

  it('writes 〇 as 零', () => {
    assert.deepEqual(spoken('时间拨回二〇〇〇年九月'), ['时间拨回二零零零年九月'])
    assert.deepEqual(spoken('第二〇行报错'), ['第二零航报错'])
    assert.deepEqual(toSpokenParagraphs(['二〇〇〇年'], { homophones: 'off', fixes: [] }), [
      { text: '二零零零年', changes: [{ from: '〇〇〇', to: '零零零' }] },
    ])
  })

  it('reports every change', () => {
    assert.deepEqual(toSpokenParagraphs(['命令行反对TRACE'], { homophones: 'plain', fixes: [] })[0].changes, [
      { from: '命令行', to: '命令航' },
      { from: 'TRACE', to: 'Trace' },
    ])
  })

  it('wraps each rewritten word in Chinese quotes when quoted', () => {
    const [paragraph] = toSpokenParagraphs(['重新打开命令行，NVIDIA 的显卡'], { homophones: 'quoted', fixes: [] })
    assert.equal(paragraph.text, '“崇新”打开“命令航”，Nvidia 的显卡')
    assert.deepEqual(paragraph.changes, [
      { from: '重新', to: '“崇新”' },
      { from: '命令行', to: '“命令航”' },
      { from: 'NVIDIA', to: 'Nvidia' },
    ])
  })

  it('quotes words Qwen splits apart only when quoted', () => {
    const [paragraph] = toSpokenParagraphs(['帮人研发多模态大语言模型的能力'], { homophones: 'quoted', fixes: [] })
    assert.equal(paragraph.text, '帮人研发多模态“大语言模型”的能力')
    assert.deepEqual(paragraph.changes, [{ from: '大语言模型', to: '“大语言模型”' }])
    assert.deepEqual(spoken('帮人研发大语言模型的能力'), ['帮人研发大语言模型的能力'])
  })

  it('applies LLM fixes unquoted off word boundaries, after the rule table', () => {
    const paragraphs = ['经济软着陆，命令行']
    const fixes = [
      { paragraph: 0, start: 3, end: 5, spoken: '卓陆' },
      { paragraph: 0, start: 6, end: 9, spoken: '命令形' },
    ]
    const [paragraph] = toSpokenParagraphs(paragraphs, { homophones: 'quoted', fixes })
    assert.equal(paragraph.text, '经济软卓陆，“命令航”')
    assert.deepEqual(toSpokenParagraphs(paragraphs, { homophones: 'off', fixes })[0].text, '经济软着陆，命令行')
  })

  it('keeps polyphones when homophones are off', () => {
    const [paragraph] = toSpokenParagraphs(['唐代的僧一行在命令行里反对《TRACE Act》'], { homophones: 'off', fixes: [] })
    assert.equal(paragraph.text, '唐代的僧一行在命令行里反对Trace Act')
    assert.deepEqual(paragraph.changes, [{ from: 'TRACE', to: 'Trace' }])
  })
})
