import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { readJsonFile, writeFileAtomic } from '@/lib/storage'

export interface StepConfig {
  // 首次失败后的最大重试次数
  retries: number
  // 首次重试前的等待时间，之后指数退避
  delayMs: number
  timeoutMs: number
}

export interface StepContext {
  // 从 1 开始
  attempt: number
}

export interface Step {
  do: <T>(name: string, config: StepConfig, fn: (ctx: StepContext) => Promise<T>) => Promise<T>
}

interface Checkpoint<T> {
  value: T
}

function checkpointFile(dir: string, name: string): string {
  return path.join(dir, 'steps', `${name.replace(/[^\w.-]+/g, '-')}.json`)
}

// AI SDK 错误带 isRetryable；ofetch 等 HTTP 错误按状态码判断：4xx（除 408/429）重试无意义，如参数错误、鉴权失败、额度不足
function isRetryable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return true
  }
  if ('isRetryable' in error && typeof error.isRetryable === 'boolean') {
    return error.isRetryable
  }
  const status = 'statusCode' in error ? error.statusCode : undefined
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return status === 408 || status === 429
  }
  return true
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, name: string): Promise<T> {
  const controller = new AbortController()
  const timeout = sleep(timeoutMs, undefined, { signal: controller.signal }).then(() => {
    throw new Error(`步骤 "${name}" 超时 (${timeoutMs}ms)`)
  })
  try {
    return await Promise.race([promise, timeout])
  }
  finally {
    controller.abort()
    timeout.catch(() => {})
  }
}

// 每个步骤成功后把结果写入 checkpoint，重跑同一天时直接复用，避免重复调用 LLM/TTS
export function createStep(dir: string): Step {
  return {
    async do<T>(name: string, config: StepConfig, fn: (ctx: StepContext) => Promise<T>): Promise<T> {
      const file = checkpointFile(dir, name)
      const checkpoint = await readJsonFile(file) as Checkpoint<T> | null
      if (checkpoint) {
        console.info(`[step] 复用 checkpoint: ${name}`)
        return checkpoint.value
      }

      for (let attempt = 1; ; attempt++) {
        try {
          console.info(`[step] 开始: ${name} (第 ${attempt} 次)`)
          const value = await withTimeout(fn({ attempt }), config.timeoutMs, name)
          await writeFileAtomic(file, JSON.stringify({ value } satisfies Checkpoint<T>))
          return value
        }
        catch (error) {
          if (attempt > config.retries || !isRetryable(error)) {
            console.error(`[step] 失败: ${name}`, error)
            throw error
          }
          const delay = config.delayMs * 2 ** (attempt - 1)
          console.warn(`[step] 第 ${attempt} 次失败，${delay}ms 后重试: ${name}`, error)
          await sleep(delay)
        }
      }
    },
  }
}
