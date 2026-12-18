import type { PreferredAttempt, RaceOptions } from './race'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- no vitest here; runs on node:test via tsx
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { raceWithFallback, StopRetryingError } from './race'

const options: RaceOptions = { roundIntervalMs: 10, fallbackAfterRounds: 2, maxRounds: 50, graceMs: 100 }

function noGpu(): Promise<never> {
  return Promise.reject(new Error('no GPU'))
}

// 前 failRounds 轮拿不到 GPU，之后拿到并合成 synthMs 后返回
function preferredAfter(failRounds: number, synthMs: number, calls: { rounds: number, aborted: boolean }): PreferredAttempt<string> {
  return async (signal, onStarted) => {
    calls.rounds++
    if (calls.rounds <= failRounds)
      return noGpu()
    onStarted()
    try {
      await sleep(synthMs, undefined, { signal })
    }
    catch (error) {
      calls.aborted = true
      throw error
    }
    return 'colab'
  }
}

function fallbackAfter(ms: number, calls: { started: number, aborted: boolean }) {
  return async (signal: AbortSignal) => {
    calls.started++
    try {
      await sleep(ms, undefined, { signal })
    }
    catch (error) {
      calls.aborted = true
      throw error
    }
    return 'qwen'
  }
}

describe('raceWithFallback', () => {
  it('uses the preferred engine without starting the fallback when it succeeds early', async () => {
    const preferred = { rounds: 0, aborted: false }
    const fallback = { started: 0, aborted: false }
    const result = await raceWithFallback(preferredAfter(1, 5, preferred), fallbackAfter(1000, fallback), options)
    assert.deepEqual(result, { winner: 'preferred', value: 'colab' })
    assert.equal(fallback.started, 0)
  })

  it('starts the fallback after the configured rounds and cancels it when the preferred engine wins', async () => {
    const preferred = { rounds: 0, aborted: false }
    const fallback = { started: 0, aborted: false }
    const result = await raceWithFallback(preferredAfter(3, 5, preferred), fallbackAfter(1000, fallback), options)
    assert.deepEqual(result, { winner: 'preferred', value: 'colab' })
    assert.equal(fallback.started, 1)
    // 不等兜底退出就返回（qwen 正在合成的那一段可能还要几十秒），取消在下一个 tick 生效
    await sleep(1)
    assert.equal(fallback.aborted, true)
  })

  it('takes the fallback and stops retrying when the fallback finishes before any GPU', async () => {
    const preferred = { rounds: 0, aborted: false }
    const fallback = { started: 0, aborted: false }
    const result = await raceWithFallback(preferredAfter(Infinity, 5, preferred), fallbackAfter(30, fallback), options)
    assert.deepEqual(result, { winner: 'fallback', value: 'qwen' })
    const roundsAtFinish = preferred.rounds
    await sleep(50)
    assert.equal(preferred.rounds, roundsAtFinish)
  })

  it('waits for a running preferred synthesis within the grace period', async () => {
    const preferred = { rounds: 0, aborted: false }
    const fallback = { started: 0, aborted: false }
    // 第 3 轮拿到 GPU，合成 60ms；兜底在第 2 轮后启动、约 20ms 完成，落在合成期间
    const result = await raceWithFallback(preferredAfter(2, 60, preferred), fallbackAfter(20, fallback), options)
    assert.deepEqual(result, { winner: 'preferred', value: 'colab' })
  })

  it('aborts a running preferred synthesis that outlasts the grace period', async () => {
    const preferred = { rounds: 0, aborted: false }
    const fallback = { started: 0, aborted: false }
    const result = await raceWithFallback(preferredAfter(2, 1000, preferred), fallbackAfter(20, fallback), { ...options, graceMs: 30 })
    assert.deepEqual(result, { winner: 'fallback', value: 'qwen' })
    assert.equal(preferred.aborted, true)
  })

  it('goes straight to the fallback on errors that retrying cannot fix', async () => {
    let rounds = 0
    const preferred: PreferredAttempt<string> = async () => {
      rounds++
      throw new StopRetryingError('auth expired')
    }
    const fallback = { started: 0, aborted: false }
    const result = await raceWithFallback(preferred, fallbackAfter(5, fallback), options)
    assert.deepEqual(result, { winner: 'fallback', value: 'qwen' })
    assert.equal(rounds, 1)
  })

  it('keeps retrying the preferred engine after the fallback fails', async () => {
    const preferred = { rounds: 0, aborted: false }
    const failing = async () => {
      throw new Error('qwen down')
    }
    const result = await raceWithFallback(preferredAfter(4, 5, preferred), failing, options)
    assert.deepEqual(result, { winner: 'preferred', value: 'colab' })
  })

  it('fails with both errors when every engine fails', async () => {
    const failing = async () => {
      throw new Error('qwen down')
    }
    await assert.rejects(raceWithFallback(noGpu, failing, { ...options, maxRounds: 3 }), AggregateError)
    await assert.rejects(raceWithFallback(noGpu, undefined, { ...options, maxRounds: 2 }), AggregateError)
  })
})
