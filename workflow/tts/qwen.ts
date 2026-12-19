import type { Env } from '../context'
import type { Gender } from './types'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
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

const execFileAsync = promisify(execFile)

// 本机引擎句间停顿随种子波动很大：同一段 130 字，一个种子有 6 处 1.0～1.7s 的停顿，另一个最长 0.5s。
// 重新合成一次要 70～86s 还未必变好，所以直接把超过 0.4s 的停顿压到约 0.4s（试听比较过 0.3/0.4/0.5s），正常的短停顿不动。
// ffmpeg 8 的 silenceremove 保留的最长静音约为 stop_duration + stop_silence
const pauseFilter = 'silenceremove=stop_periods=-1:stop_duration=0.2:stop_threshold=-40dB:stop_silence=0.2'

async function capLongPauses(wav: ArrayBuffer): Promise<ArrayBuffer> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qwen-pause-'))
  try {
    const input = path.join(dir, 'in.wav')
    const output = path.join(dir, 'out.wav')
    await writeFile(input, new Uint8Array(wav))
    await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-i', input, '-af', pauseFilter, output], { timeout: 60_000 })
    const capped = await readFile(output)
    return capped.buffer.slice(capped.byteOffset, capped.byteOffset + capped.byteLength)
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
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
  const capped = await capLongPauses(body)
  const [before, after] = [wavDurationSeconds(body), wavDurationSeconds(capped)]
  if (before - after > 0.5)
    console.info(`[qwen] 压缩长停顿 ${before.toFixed(1)}s → ${after.toFixed(1)}s`)
  return createAudioBlob(capped)
}
