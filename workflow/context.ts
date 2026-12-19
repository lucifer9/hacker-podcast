import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { z } from 'zod'
import { getRunEnv } from '@/lib/env'
import { runDir } from '@/lib/storage'

const optionalString = z.string().optional()

const envSchema = z.object({
  OPENAI_BASE_URL: z.url(),
  OPENAI_API_KEY: z.string().min(1),
  OPENAI_MODEL: z.string().min(1),
  OPENAI_HEADERS: optionalString,
  OPENAI_THINKING_MODEL: optionalString,
  OPENAI_THINKING_REASONING_EFFORT: optionalString,
  OPENAI_MAX_TOKENS: optionalString,
  JINA_KEY: optionalString,
  FIRECRAWL_KEY: optionalString,
  TTS_PROVIDER: optionalString,
  TTS_FALLBACK_PROVIDER: optionalString,
  COLAB_GPUS: optionalString,
  VOXCPM2_REF_AUDIO: optionalString,
  QWEN_COLAB_REF_AUDIO: optionalString,
  TTS_API_URL: optionalString,
  TTS_API_ID: optionalString,
  TTS_API_KEY: optionalString,
  TTS_MODEL: optionalString,
  TTS_REGION: optionalString,
  MAN_VOICE_ID: optionalString,
  WOMAN_VOICE_ID: optionalString,
  AUDIO_SPEED: optionalString,
})

export type Env = z.infer<typeof envSchema>

export interface WorkflowContext {
  runEnv: string
  isDev: boolean
  breakTimeMs: number
  today: string
  runDir: string
  openai: ReturnType<typeof createOpenAICompatible>
  maxTokens: number
  env: Env
}

export interface GeneratedContents {
  podcastContent: string
  blogContent: string
  introContent: string
}

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(source)
  if (!result.success) {
    throw new Error(`workflow 环境变量无效:\n${z.prettifyError(result.error)}`)
  }
  return result.data
}

function parseMaxTokens(value?: string): number {
  if (!value) {
    return 4096
  }

  const maxTokens = Number.parseInt(value, 10)
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new Error(`OPENAI_MAX_TOKENS 必须是正整数: ${value}`)
  }
  return maxTokens
}

function parseHeaders(value?: string): Record<string, string> {
  if (!value) {
    return {}
  }

  const result = z.record(z.string(), z.string()).safeParse(JSON.parse(value))
  if (!result.success) {
    throw new Error('OPENAI_HEADERS 必须是值为字符串的 JSON 对象')
  }
  return result.data
}

// OpenAI 已弃用 max_tokens，新模型只接受 max_completion_tokens；openai-compatible 仍发送 max_tokens
function toMaxCompletionTokens(body: Record<string, unknown>): Record<string, unknown> {
  const { max_tokens: maxTokens, ...rest } = body
  return maxTokens === undefined ? rest : { ...rest, max_completion_tokens: maxTokens }
}

export function buildContext(env: Env, today: string): WorkflowContext {
  const runEnv = getRunEnv()
  const isDev = runEnv !== 'production'
  const openai = createOpenAICompatible({
    name: 'openai',
    baseURL: env.OPENAI_BASE_URL,
    apiKey: env.OPENAI_API_KEY,
    headers: parseHeaders(env.OPENAI_HEADERS),
    transformRequestBody: toMaxCompletionTokens,
  })

  return {
    runEnv,
    isDev,
    breakTimeMs: isDev ? 2000 : 5000,
    today,
    runDir: runDir(runEnv, today),
    openai,
    maxTokens: parseMaxTokens(env.OPENAI_MAX_TOKENS),
    env,
  }
}
