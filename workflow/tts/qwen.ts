import type { Env } from '../context'
import type { Gender } from './types'
import { $fetch } from 'ofetch'
import { createAudioBlob, parseAudioSpeed } from './config'

interface QwenVoice {
  defaultURL: string
  // 1.7B 模型的风格指令。x-vector 克隆只带音色，每句独立采样时短句容易偏低龄；
  // 写明成熟音色和正常语速能拉低基频。避免 calm/gentle 之类的词，会明显拖慢短句
  instruct?: string
}

const voices: Record<Gender, QwenVoice> = {
  男: { defaultURL: 'http://127.0.0.1:18090' },
  女: {
    defaultURL: 'http://127.0.0.1:18091',
    instruct: 'A woman in her early thirties hosting a podcast, speaking at a brisk, natural conversational pace with a mature, steady voice.',
  },
}

// talker 偶尔在句中句号处提前采样到 EOS，只念出前半段（2026-11-30 一期 71 字只出 6.56s）。
// 三期 239 句正常输出每字不少于 0.18s，截断那句约 0.09s；低于阈值就抛错，由音频分段步骤重试，
// 服务端每次请求换新的随机种子
const minSecondsPerChar = 0.12
// 太短的句子时长波动大，不做判断
const minCheckedChars = 12

// 汉字各算一个，英文单词按两个字的时长估算
function countSpokenChars(text: string): number {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = text.match(/[a-z]+/gi)?.length ?? 0
  return han + words * 2
}

function wavDurationSeconds(wav: ArrayBuffer): number {
  const view = new DataView(wav)
  const tag = (offset: number) => String.fromCharCode(...new Uint8Array(wav, offset, 4))
  if (wav.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE')
    throw new Error('qwen TTS 返回的不是 WAV')

  let byteRate = 0
  for (let offset = 12; offset + 8 <= wav.byteLength;) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    if (id === 'fmt ')
      byteRate = view.getUint32(offset + 16, true)
    if (id === 'data') {
      if (!byteRate)
        throw new Error('qwen TTS 返回的 WAV 缺少 fmt 块')
      return Math.min(size, wav.byteLength - offset - 8) / byteRate
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error('qwen TTS 返回的 WAV 缺少 data 块')
}

function assertNotTruncated(text: string, wav: ArrayBuffer, rate: number | undefined): void {
  const chars = countSpokenChars(text)
  if (chars < minCheckedChars)
    return

  const seconds = wavDurationSeconds(wav)
  const minSeconds = chars * minSecondsPerChar / (rate ?? 1)
  if (seconds < minSeconds)
    throw new Error(`qwen TTS 音频疑似提前截断：${chars} 字只有 ${seconds.toFixed(2)}s（下限 ${minSeconds.toFixed(2)}s）`)
}

// 本机 qwen_tts --serve：每个进程启动时加载一种克隆声音，因此声音 ID 即该进程的服务地址。
// qwen_tts 只接受汉字文本，多音字由 audio.ts 合成前统一换成同音字（tts/spoken.ts）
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

  assertNotTruncated(text, body, rate)
  return createAudioBlob(body)
}
