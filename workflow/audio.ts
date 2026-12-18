import type { WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { SpokenParagraph } from './tts/spoken'
import type { Gender } from './tts/types'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { audioPath, writeFileAtomic } from '@/lib/storage'
import { stepNames } from './names'
import { raceWithFallback } from './race'
import { normalizeProvider, synthesize } from './tts'
import { toSpokenParagraphs } from './tts/spoken'
import { readRefText, synthesizeEpisodeOnColab } from './tts/voxcpm2'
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

// Colab 拿不到 GPU 时每 10 分钟再试一轮，3 轮后让兜底引擎（本机 qwen）同时开跑；
// qwen 先跑完而 Colab 已在合成时最多再等 20 分钟，优先用 VoxCPM2 的声音。最坏约 1 小时 20 分钟，systemd 单元超时 3 小时
const colabRace = {
  roundIntervalMs: 10 * 60_000,
  fallbackAfterRounds: 3,
  maxRounds: 12,
  graceMs: 20 * 60_000,
}

// 整期选用结果的步骤只跑一次：失败重试由 raceWithFallback 内部负责，超时与 systemd 单元一致
const raceStepConfig: StepConfig = {
  retries: 0,
  delayMs: 0,
  timeoutMs: 3 * 60 * 60_000,
}

const defaultColabGpus = 'L4,A100'
const defaultRefAudio = 'deploy/voxcpm2/host-ref.wav'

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

function logRewrites(paragraph: SpokenParagraph): void {
  if (paragraph.changes.length)
    console.info('spoken rewrites', paragraph.changes.map(({ from, to }) => `${from}→${to}`).join(' '))
}

// 逐段调用提供商合成，每段一个 checkpoint；signal 触发时在段与段之间退出
async function synthesizeEachSegment(provider: string, paragraphs: string[], step: Step, ctx: WorkflowContext, signal?: AbortSignal): Promise<string[]> {
  const spoken = toSpokenParagraphs(paragraphs, { homophones: true })
  const segmentsDir = path.join(ctx.runDir, 'segments', provider)

  const segments: string[] = []
  for (const [index, paragraph] of spoken.entries()) {
    signal?.throwIfAborted()
    const segment = await step.do(stepNames.audioSegment(provider, index), segmentStepConfig, async () => {
      console.info(`create paragraph audio (${provider})`, paragraph.text)
      logRewrites(paragraph)
      const audio = await synthesize(paragraph.text, hostGender, ctx.env, provider)

      if (!audio.size)
        throw new Error('podcast audio size is 0')

      const file = path.join(segmentsDir, `${index}.mp3`)
      await writeFileAtomic(file, new Uint8Array(await audio.arrayBuffer()))
      return file
    })
    segments.push(segment)
  }
  return segments
}

// VoxCPM2 在 Colab 上整期合成，与兜底引擎竞速；选中的结果整体存一个 checkpoint，重跑时直接复用
async function synthesizeWithVoxcpm2(paragraphs: string[], step: Step, ctx: WorkflowContext): Promise<string[]> {
  const { env } = ctx
  const fallbackProvider = env.TTS_FALLBACK_PROVIDER ? normalizeProvider(env.TTS_FALLBACK_PROVIDER) : undefined
  if (fallbackProvider === 'voxcpm2')
    throw new Error('TTS_FALLBACK_PROVIDER 不能是 voxcpm2')

  // VoxCPM2 能按上下文读对多音字，换同音字反而读错，所以只改写缩写和书名号
  const spoken = toSpokenParagraphs(paragraphs, { homophones: false })
  spoken.forEach(logRewrites)
  const refAudio = path.resolve(env.VOXCPM2_REF_AUDIO || defaultRefAudio)
  const options = {
    sessionName: `hn-${ctx.runEnv}-${ctx.today}`,
    gpus: (env.COLAB_GPUS || defaultColabGpus).split(',').map(gpu => gpu.trim()).filter(Boolean),
    refAudio,
    refText: await readRefText(refAudio),
    outDir: path.join(ctx.runDir, 'segments', 'voxcpm2'),
  }

  return await step.do(stepNames.audioSegments('voxcpm2'), raceStepConfig, async () => {
    const { winner, value } = await raceWithFallback(
      (signal, onStarted) => synthesizeEpisodeOnColab(spoken.map(paragraph => paragraph.text), options, signal, onStarted),
      fallbackProvider ? signal => synthesizeEachSegment(fallbackProvider, paragraphs, step, ctx, signal) : undefined,
      colabRace,
    )
    console.info(`[audio] 采用 ${winner === 'preferred' ? 'voxcpm2' : fallbackProvider} 的分段`)
    return value
  })
}

// 返回合并后音频的字节数
export async function processAudio(podcastContent: string, audioKey: string, step: Step, ctx: WorkflowContext): Promise<number> {
  const paragraphs = parseParagraphs(podcastContent)
  const provider = normalizeProvider(ctx.env.TTS_PROVIDER)
  console.info('TTS_PROVIDER', provider)
  const segments = provider === 'voxcpm2'
    ? await synthesizeWithVoxcpm2(paragraphs, step, ctx)
    : await synthesizeEachSegment(provider, paragraphs, step, ctx)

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
