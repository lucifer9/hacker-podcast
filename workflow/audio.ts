import type { WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { Gender } from './tts/types'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { audioPath, writeFileAtomic } from '@/lib/storage'
import { stepNames } from './names'
import { synthesize } from './tts'
import { concatAudioFiles } from './utils'

interface Conversation {
  gender: Gender
  text: string
}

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

function parseConversations(podcastContent: string): Conversation[] {
  const conversations: Conversation[] = []

  for (const [index, line] of podcastContent.split('\n').entries()) {
    if (!line.trim())
      continue

    const match = line.trim().match(/^([男女])[:：](.*)$/)
    const text = match?.[2]?.trim()
    if (!match || !text)
      throw new Error(`播客对话第 ${index + 1} 行格式错误`)

    const gender: Gender = match[1] === '男' ? '男' : '女'
    conversations.push({ gender, text })
  }

  if (!conversations.length)
    throw new Error('播客对话至少需要一行')

  return conversations
}

// 返回合并后音频的字节数
export async function processAudio(podcastContent: string, audioKey: string, step: Step, ctx: WorkflowContext): Promise<number> {
  const conversations = parseConversations(podcastContent)
  const segmentsDir = path.join(ctx.runDir, 'segments')

  const segments: string[] = []
  for (const [index, conversation] of conversations.entries()) {
    const segment = await step.do(stepNames.audioSegment(index), segmentStepConfig, async () => {
      console.info('create conversation audio', conversation.text)
      const audio = await synthesize(conversation.text, conversation.gender, ctx.env)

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
    await concatAudioFiles(segments, output, segmentsDir)

    const { size } = await stat(output)
    if (!size)
      throw new Error('merged podcast audio size is 0')

    console.info('podcast audio saved', output)
    return size
  })
}
