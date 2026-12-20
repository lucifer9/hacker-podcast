import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- no vitest here; runs on node:test via tsx
import { describe, it } from 'node:test'
import { splitSentences } from './sentences'

describe('splitSentences', () => {
  it('splits after sentence-ending punctuation', () => {
    assert.deepEqual(
      splitSentences('那么，为什么要拦呢？McCandlish 算了一笔账。假设训练成本很低；结果会怎样！'),
      ['那么，为什么要拦呢？', 'McCandlish 算了一笔账。', '假设训练成本很低；', '结果会怎样！'],
    )
  })

  it('keeps closing quotes and brackets with the sentence they end', () => {
    assert.deepEqual(
      splitSentences('他说：“最后一张就够了。”大家都笑了。'),
      ['他说：“最后一张就够了。”', '大家都笑了。'],
    )
  })

  it('leaves a paragraph without sentence-ending punctuation whole', () => {
    assert.deepEqual(splitSentences('每秒只能跑 17 “侦”，还没优化'), ['每秒只能跑 17 “侦”，还没优化'])
  })
})
