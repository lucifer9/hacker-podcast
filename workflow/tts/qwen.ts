import type { Env } from '../context'
import type { Gender } from './types'
import { $fetch } from 'ofetch'
import { createAudioBlob, parseAudioSpeed } from './config'

interface QwenVoice {
  defaultURL: string
  // 1.7B 模型的风格指令；克隆女声在疑问、感叹句上起伏过大，用它压住语调
  instruct?: string
}

const voices: Record<Gender, QwenVoice> = {
  男: { defaultURL: 'http://127.0.0.1:18090' },
  女: {
    defaultURL: 'http://127.0.0.1:18091',
    instruct: 'Speak in a calm, even, conversational podcast-host tone. Keep the intonation gentle; questions rise only slightly at the end and exclamations stay understated, with no exaggerated emotion.',
  },
}

// 本机 qwen_tts --serve：每个进程启动时加载一种克隆声音，因此声音 ID 即该进程的服务地址
export async function qwenTTS(text: string, gender: Gender, env: Env): Promise<Blob> {
  const voice = voices[gender]
  const baseURL = (gender === '男' ? env.MAN_VOICE_ID : env.WOMAN_VOICE_ID) || voice.defaultURL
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
      ...(voice.instruct ? { instruct: voice.instruct } : {}),
      ...(rate ? { rate } : {}),
    }),
  })

  return createAudioBlob(body)
}
