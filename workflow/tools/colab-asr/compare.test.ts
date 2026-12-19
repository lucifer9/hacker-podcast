import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- no vitest here; runs on node:test via tsx
import { describe, it } from 'node:test'
import { checkTranscript, normalizeTranscript } from './compare'

describe('checkTranscript', () => {
  it('ignores punctuation, spacing and letter case', () => {
    assert.equal(normalizeTranscript('好，今天就聊到这儿。Hacker Podcast！'), '好今天就聊到这儿hackerpodcast')
    assert.deepEqual(checkTranscript('好，今天就聊到这儿。', '好 今天就聊到这儿'), { headOk: true, tailOk: true, cer: 0 })
  })

  it('flags a swallowed opening word', () => {
    const check = checkTranscript('好，今天就聊到这儿。', '今天就聊到这儿')
    assert.equal(check.headOk, false)
    assert.equal(check.tailOk, true)
    assert.equal(check.cer, 1 / 8)
  })

  it('flags a cut-off ending', () => {
    const check = checkTranscript('我是冰冰，我们下期见。', '我是冰冰我们下期')
    assert.equal(check.tailOk, false)
    assert.equal(check.cer, 1 / 9)
  })
})
