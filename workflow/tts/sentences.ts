import { execFile } from 'node:child_process'
import { mkdir, rename } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// 按句末标点拆句，标点后紧跟的右引号、右括号留在前一句。
// Qwen3-TTS 整段合成时常把句号连着念过去（2026-12-19 一期段内标点 296 处只停了 146 处），
// 逐句合成再按固定间隔拼接，每个句末都有停顿；对照试听选了 0.4s
const sentenceEnd = /(?<=[。！？；][”’」』）]*)(?![”’」』）])/

export function splitSentences(text: string): string[] {
  return text.split(sentenceEnd).map(sentence => sentence.trim()).filter(Boolean)
}

// 每句先裁掉首尾静音（-40dB，保留 30ms），再在句与句之间补 gapSeconds 静音，输出 WAV
const trimEdges = [
  'silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.03',
  'areverse',
  'silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.03',
  'areverse',
].join(',')

export async function joinSentenceAudio(inputs: string[], output: string, gapSeconds: number): Promise<void> {
  const lastIndex = inputs.length - 1
  const chains = inputs.map((_, index) => `[${index}:a]${trimEdges}${index === lastIndex ? '' : `,apad=pad_dur=${gapSeconds}`}[a${index}]`)
  const labels = inputs.map((_, index) => `[a${index}]`).join('')
  const filter = `${chains.join(';')};${labels}concat=n=${inputs.length}:v=0:a=1[out]`

  await mkdir(path.dirname(output), { recursive: true })
  const tmp = `${output}.${process.pid}.tmp`
  await execFileAsync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    ...inputs.flatMap(file => ['-i', file]),
    '-filter_complex',
    filter,
    '-map',
    '[out]',
    '-c:a',
    'pcm_s16le',
    '-f',
    'wav',
    tmp,
  ])
  await rename(tmp, output)
}
