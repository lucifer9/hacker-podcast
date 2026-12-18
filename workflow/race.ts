import { setTimeout as sleep } from 'node:timers/promises'

// 优先引擎按轮重试，连续失败若干轮后让兜底引擎同时开跑，两边谁的结果被采用由下面的规则决定：
// - 优先引擎先成功：取消兜底，用优先引擎的结果
// - 兜底先成功：优先引擎已拿到资源（如 GPU）正在跑的，最多再等 graceMs；否则立刻取消，用兜底的结果
// - 优先引擎抛 StopRetryingError（如鉴权失效）：不再重试，只等兜底

// 优先引擎的一次尝试。拿到资源、开始干活时调用 onStarted；signal 触发时应尽快退出并释放资源
export type PreferredAttempt<T> = (signal: AbortSignal, onStarted: () => void) => Promise<T>
export type FallbackRun<T> = (signal: AbortSignal) => Promise<T>

export interface RaceOptions {
  // 每轮失败后等待多久再试
  roundIntervalMs: number
  // 优先引擎连续失败这么多轮后启动兜底
  fallbackAfterRounds: number
  // 优先引擎最多尝试的轮数
  maxRounds: number
  // 兜底完成时，正在合成的优先引擎最多再等多久
  graceMs: number
}

export interface RaceResult<T> {
  winner: 'preferred' | 'fallback'
  value: T
}

// 重试无意义的失败（鉴权失效、配置错误），优先引擎直接退出比赛
export class StopRetryingError extends Error {
  override name = 'StopRetryingError'
}

type Settled<T> = { ok: true, value: T } | { ok: false, error: unknown }

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(value => ({ ok: true, value }), (error: unknown) => ({ ok: false, error }))
}

const never = new Promise<never>(() => {})

export async function raceWithFallback<T>(
  preferred: PreferredAttempt<T>,
  fallback: FallbackRun<T> | undefined,
  options: RaceOptions,
): Promise<RaceResult<T>> {
  const fallbackController = new AbortController()
  let fallbackRun: Promise<Settled<T>> | undefined
  // 兜底失败后不再参与比赛，race 里换成永不完成的 promise
  let fallbackPending: Promise<Settled<T>> = never
  const errors: unknown[] = []

  function startFallback(): void {
    if (!fallback || fallbackRun)
      return
    console.info('[race] 启动兜底引擎')
    fallbackRun = settle(fallback(fallbackController.signal))
    fallbackPending = fallbackRun
  }

  function fallbackFailed(error: unknown): void {
    console.error('[race] 兜底引擎失败', error)
    errors.push(error)
    fallbackPending = never
  }

  async function finishWithFallback(): Promise<RaceResult<T>> {
    startFallback()
    if (!fallbackRun)
      throw new AggregateError(errors, '优先引擎失败，且没有配置兜底引擎')
    const result = await fallbackRun
    if (!result.ok)
      throw new AggregateError([...errors, result.error], '优先引擎与兜底引擎都失败了')
    return { winner: 'fallback', value: result.value }
  }

  try {
    for (let round = 1; round <= options.maxRounds; round++) {
      const attemptController = new AbortController()
      let started = false
      const attempt = settle(preferred(attemptController.signal, () => {
        started = true
      }))

      const first = await Promise.race([attempt, fallbackPending.then(result => ({ fallback: result }))])

      if ('fallback' in first) {
        if (!first.fallback.ok) {
          fallbackFailed(first.fallback.error)
          // 兜底没了，继续等这一轮优先引擎
        }
        else {
          if (started) {
            console.info(`[race] 兜底已完成，优先引擎正在合成，最多再等 ${options.graceMs}ms`)
            const late = await Promise.race([attempt, sleep(options.graceMs).then(() => undefined)])
            if (late?.ok)
              return { winner: 'preferred', value: late.value }
          }
          attemptController.abort()
          await attempt
          return { winner: 'fallback', value: first.fallback.value }
        }
      }

      const result = 'fallback' in first ? await attempt : first
      if (result.ok)
        return { winner: 'preferred', value: result.value }

      errors.push(result.error)
      if (result.error instanceof StopRetryingError) {
        console.error('[race] 优先引擎不再重试', result.error)
        return await finishWithFallback()
      }
      console.warn(`[race] 优先引擎第 ${round} 轮失败`, result.error)
      if (round >= options.fallbackAfterRounds)
        startFallback()
      if (round === options.maxRounds)
        break

      const waitStartedAt = Date.now()
      const waited = await Promise.race([
        sleep(options.roundIntervalMs).then(() => undefined),
        fallbackPending.then(settled => ({ fallback: settled })),
      ])
      if (!waited)
        continue
      if (waited.fallback.ok)
        return { winner: 'fallback', value: waited.fallback.value }
      // 兜底在等待期间失败：等满这一轮的间隔再试优先引擎
      fallbackFailed(waited.fallback.error)
      await sleep(Math.max(0, options.roundIntervalMs - (Date.now() - waitStartedAt)))
    }
    return await finishWithFallback()
  }
  finally {
    fallbackController.abort()
  }
}
