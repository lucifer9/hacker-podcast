import type { PronunciationNote } from './annotations'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- no vitest here; runs on node:test via tsx
import { describe, it } from 'node:test'
import { checkPronunciationNote, parsePronunciationNotes } from './annotations'

const paragraphs = ['他看着陆地慢慢靠近。', '飞机终于着陆了，乘客看着陆地欢呼。']

function note(overrides: Partial<PronunciationNote>): PronunciationNote {
  return { paragraph: 2, context: '终于着陆了', word: '着陆', reading: 'zhuó lù', spoken: '卓陆', ...overrides }
}

describe('parsePronunciationNotes', () => {
  it('accepts a bare or fenced JSON array', () => {
    assert.deepEqual(parsePronunciationNotes('[]'), [])
    assert.equal(parsePronunciationNotes('```json\n[{"paragraph":2,"context":"终于着陆了","word":"着陆","reading":"zhuó lù","spoken":"卓陆"}]\n```').length, 1)
  })

  it('rejects malformed output so the step retries', () => {
    assert.throws(() => parsePronunciationNotes('好的，以下是标注'))
    assert.throws(() => parsePronunciationNotes('[{"paragraph":"二"}]'))
  })
})

describe('checkPronunciationNote', () => {
  it('locates the word through its context', () => {
    assert.deepEqual(checkPronunciationNote(paragraphs, note({})), { fix: { paragraph: 1, start: 4, end: 6, spoken: '卓陆' } })
  })

  it('accepts a full tone where the dictionary has a single reading', () => {
    const check = checkPronunciationNote(['比如请老子讲一讲'], note({ paragraph: 1, context: '请老子讲', word: '老子', reading: 'lǎo zǐ', spoken: '老紫' }))
    assert.deepEqual(check, { fix: { paragraph: 0, start: 3, end: 5, spoken: '老紫' } })
  })

  it('drops notes it cannot place exactly once', () => {
    for (const bad of [note({ paragraph: 3 }), note({ context: '着陆' }), note({ context: '飞机终于', word: '着陆' })])
      assert.ok('reason' in checkPronunciationNote(paragraphs, bad), JSON.stringify(bad))
  })

  it('checks readings and substitutes with the dictionary', () => {
    const bad = [
      note({ reading: 'zhuó' }), // 长度不符
      note({ spoken: '着陆' }), // 没换字
      note({ reading: 'zhào lù', spoken: '赵陆' }), // 着 没有 zhào
      note({ spoken: '琢陆' }), // 琢 有 zhuó/zuó 两个读音
      note({ reading: 'zhuó lù', spoken: '桌陆' }), // 桌 读 zhuō，声调不符
      note({ reading: 'zhuó lù', spoken: '斫陆' }), // 斫 只读 zhuó，但不是常用字
      note({ paragraph: 1, context: '慢慢靠近', word: '靠近', reading: 'gào jìn', spoken: '告进' }), // 靠 没有 gào
    ]
    for (const item of bad)
      assert.ok('reason' in checkPronunciationNote(paragraphs, item), JSON.stringify(item))
  })
})
