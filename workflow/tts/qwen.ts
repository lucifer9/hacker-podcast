import type { Env } from '../context'
import type { Gender } from './types'
import { $fetch } from 'ofetch'
import { createAudioBlob, parseAudioSpeed } from './config'

// 本机 qwen_tts --serve：每个进程启动时加载一种克隆声音，因此声音 ID 即该进程的服务地址
export async function qwenTTS(text: string, gender: Gender, env: Env): Promise<Blob> {
  const baseURL = gender === '男'
    ? (env.MAN_VOICE_ID || 'http://127.0.0.1:18090')
    : (env.WOMAN_VOICE_ID || 'http://127.0.0.1:18091')
  const rate = parseAudioSpeed(env.AUDIO_SPEED)

  const body = await $fetch<ArrayBuffer, 'arrayBuffer'>(`${baseURL}/v1/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    timeout: 4 * 60_000,
    responseType: 'arrayBuffer',
    body: JSON.stringify({
      text,
      language: 'Chinese',
      temperature: 0.5,
      ...(rate ? { rate } : {}),
    }),
  })

  return createAudioBlob(body)
}
