import type { WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { Gender } from './tts/types'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { audioPath, writeFileAtomic } from '@/lib/storage'
import { stepNames } from './names'
import { synthesize } from './tts'
import { toSpokenParagraphs } from './tts/spoken'
import { concatAudioFiles } from './utils'

// 单人播报，所有段落都用男声
const hostGender: Gender = '男'

// 段间补的静音。qwen 男声段内逗号停顿约 0.3s、句号约 0.6～0.8s，分段首尾自带约 0.16s，
// 补 0.6s 后段间约 0.76s，略长于句号，听起来像讲完一段话
const paragraphGapSeconds = 0.6

const segmentStepConfig: StepConfig = {
  retries: 5,
  delayMs: 10_000,
  timeoutMs: 5 * 60_000,
}

const mergeStepConfig: StepConfig = {
  retries: 2,
  delayMs: 5_000,
  timeoutMs: 3 * 60_000,
}

// 旧的双人台本格式，单人台本里出现说明模型没按要求输出
const speakerLabel = /^(?:男|女|阿迪|莓莓)[:：]/

// 台本每个非空行是一段，各自合成一个音频分段
export function parseParagraphs(podcastContent: string): string[] {
  const paragraphs = podcastContent.split('\n').map(line => line.trim()).filter(Boolean)
  if (!paragraphs.length)
    throw new Error('播客台本至少需要一段')

  const labeled = paragraphs.findIndex(paragraph => speakerLabel.test(paragraph))
  if (labeled !== -1)
    throw new Error(`播客台本第 ${labeled + 1} 段带有说话人标记，会被念出来`)

  return paragraphs
}

// 返回合并后音频的字节数
export async function processAudio(podcastContent: string, audioKey: string, step: Step, ctx: WorkflowContext): Promise<number> {
  const paragraphs = toSpokenParagraphs(parseParagraphs(podcastContent))
  const segmentsDir = path.join(ctx.runDir, 'segments')

  const segments: string[] = []
  for (const [index, paragraph] of paragraphs.entries()) {
    const segment = await step.do(stepNames.audioSegment(index), segmentStepConfig, async () => {
      console.info('create paragraph audio', paragraph.text)
      if (paragraph.changes.length)
        console.info('spoken rewrites', paragraph.changes.map(({ from, to }) => `${from}→${to}`).join(' '))
      const audio = await synthesize(paragraph.text, hostGender, ctx.env)

      if (!audio.size)
        throw new Error('podcast audio size is 0')

      const file = path.join(segmentsDir, `${index}.mp3`)
      await writeFileAtomic(file, new Uint8Array(await audio.arrayBuffer()))
      return file
    })
    segments.push(segment)
  }

  return await step.do(stepNames.mergeAudioSegments, mergeStepConfig, async () => {
    const output = audioPath(audioKey)
    await concatAudioFiles(segments, output, paragraphGapSeconds)

    const { size } = await stat(output)
    if (!size)
      throw new Error('merged podcast audio size is 0')

    console.info('podcast audio saved', output)
    return size
  })
}
