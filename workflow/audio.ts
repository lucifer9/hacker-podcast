import type { Env, WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { PronunciationFix } from './tts/annotations'
import type { ColabEngine, ColabEpisodeOptions } from './tts/colab-episode'
import type { HomophoneMode, SpokenParagraph } from './tts/spoken'
import type { Gender } from './tts/types'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { audioPath, writeFileAtomic } from '@/lib/storage'
import { annotatePronunciation } from './annotate'
import { stepNames } from './names'
import { raceWithFallback } from './race'
import { normalizeProvider, synthesize } from './tts'
import { readRefText, synthesizeEpisodeOnColab } from './tts/colab-episode'
import { qwenColabEngine } from './tts/qwen-colab'
import { joinSentenceAudio, splitSentences } from './tts/sentences'
import { toSpokenParagraphs } from './tts/spoken'
import { voxcpm2Engine } from './tts/voxcpm2'
import { concatAudioFiles } from './utils'

// 单人播报，主播冰冰，所有段落都用女声
const hostGender: Gender = '女'

// 段间补的静音。qwen 男声段内逗号停顿约 0.3s、句号约 0.6～0.8s，分段首尾自带约 0.16s，
// 补 0.6s 后段间约 0.76s，略长于句号，听起来像讲完一段话
const paragraphGapSeconds = 0.6

const segmentStepConfig: StepConfig = {
  retries: 5,
  delayMs: 10_000,
  timeoutMs: 5 * 60_000,
}

// Colab 拿不到 GPU 时每 10 分钟再试一轮，3 轮后让兜底引擎（本机 qwen）同时开跑；
// qwen 先跑完而 Colab 已在合成时最多再等 20 分钟，优先用 Colab 的结果。最坏约 1 小时 20 分钟，systemd 单元超时 3 小时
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

// 逐句合成时句与句之间补的静音（对照试听比较过 0.3s 和 0.4s）
const sentenceGapSeconds = 0.4

// 在 Colab 上整期批量合成的提供商。参考音的文本放在同名 .txt 里
interface ColabProvider {
  engine: ColabEngine
  refAudio: (env: Env) => string
  homophones: HomophoneMode
  // 按句末标点拆开逐句合成，再按 sentenceGapSeconds 拼回段落
  splitSentences: boolean
}

const colabProviders = new Map<string, ColabProvider>([
  // 参考音仍是阿迪的男声（Edge Yunyang），换成冰冰要配 VOXCPM2_REF_AUDIO
  ['voxcpm2', {
    engine: voxcpm2Engine,
    refAudio: env => env.VOXCPM2_REF_AUDIO || 'deploy/voxcpm2/host-ref.wav',
    homophones: 'off',
    splitSentences: false,
  }],
  // 参考音为冰冰的新闻朗读片段；整段合成时常把句号连着念过去，所以逐句合成
  ['qwen-colab', {
    engine: qwenColabEngine,
    refAudio: env => env.QWEN_COLAB_REF_AUDIO || 'deploy/qwen-colab/host-ref.wav',
    homophones: 'quoted',
    splitSentences: true,
  }],
])

// 逐段合成的提供商：本机 qwen 与 qwen-colab 同为 Qwen3-TTS，同样加引号
function homophoneMode(provider: string): HomophoneMode {
  return provider === 'qwen' ? 'quoted' : 'plain'
}

const mergeStepConfig: StepConfig = {
  retries: 2,
  delayMs: 5_000,
  timeoutMs: 3 * 60_000,
}

// 旧的双人台本格式，单人台本里出现说明模型没按要求输出
const speakerLabel = /^(?:男|女|阿迪|莓莓|冰冰)[:：]/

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
async function synthesizeEachSegment(provider: string, paragraphs: string[], fixes: PronunciationFix[], step: Step, ctx: WorkflowContext, signal?: AbortSignal): Promise<string[]> {
  const spoken = toSpokenParagraphs(paragraphs, { homophones: homophoneMode(provider), fixes })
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

// 整期一次送去 Colab；拆句时送的是全部句子，取回后按段拼回，返回值始终是每段一个音频
async function synthesizeParagraphsOnColab(
  colab: ColabProvider,
  texts: string[],
  options: ColabEpisodeOptions,
  signal: AbortSignal,
  onStarted: () => void,
): Promise<string[]> {
  if (!colab.splitSentences)
    return await synthesizeEpisodeOnColab(colab.engine, texts, options, signal, onStarted)

  const groups = texts.map(splitSentences)
  const files = await synthesizeEpisodeOnColab(colab.engine, groups.flat(), options, signal, onStarted)
  const paragraphs: string[] = []
  let start = 0
  for (const [index, group] of groups.entries()) {
    const output = path.join(options.outDir, `paragraph-${String(index).padStart(3, '0')}.wav`)
    await joinSentenceAudio(files.slice(start, start + group.length), output, sentenceGapSeconds)
    paragraphs.push(output)
    start += group.length
  }
  console.info(`[audio] ${groups.flat().length} 句按 ${sentenceGapSeconds}s 间隔拼回 ${paragraphs.length} 段`)
  return paragraphs
}

// 在 Colab 上整期合成，与兜底引擎竞速；选中的结果整体存一个 checkpoint，重跑时直接复用
async function synthesizeOnColab(provider: string, colab: ColabProvider, paragraphs: string[], fixes: PronunciationFix[], step: Step, ctx: WorkflowContext): Promise<string[]> {
  const { env } = ctx
  const fallbackProvider = env.TTS_FALLBACK_PROVIDER ? normalizeProvider(env.TTS_FALLBACK_PROVIDER) : undefined
  if (fallbackProvider && colabProviders.has(fallbackProvider))
    throw new Error(`TTS_FALLBACK_PROVIDER 不能是 Colab 提供商 ${fallbackProvider}`)

  const spoken = toSpokenParagraphs(paragraphs, { homophones: colab.homophones, fixes })
  spoken.forEach(logRewrites)
  const refAudio = path.resolve(colab.refAudio(env))
  const options = {
    sessionName: `hn-${ctx.runEnv}-${ctx.today}`,
    gpus: (env.COLAB_GPUS || defaultColabGpus).split(',').map(gpu => gpu.trim()).filter(Boolean),
    refAudio,
    refText: await readRefText(refAudio),
    outDir: path.join(ctx.runDir, 'segments', provider),
  }

  return await step.do(stepNames.audioSegments(provider), raceStepConfig, async () => {
    const { winner, value } = await raceWithFallback(
      (signal, onStarted) => synthesizeParagraphsOnColab(colab, spoken.map(paragraph => paragraph.text), options, signal, onStarted),
      fallbackProvider ? signal => synthesizeEachSegment(fallbackProvider, paragraphs, fixes, step, ctx, signal) : undefined,
      colabRace,
    )
    console.info(`[audio] 采用 ${winner === 'preferred' ? provider : fallbackProvider} 的分段`)
    return value
  })
}

// 返回合并后音频的字节数
export async function processAudio(podcastContent: string, audioKey: string, step: Step, ctx: WorkflowContext): Promise<number> {
  const paragraphs = parseParagraphs(podcastContent)
  const provider = normalizeProvider(ctx.env.TTS_PROVIDER)
  console.info('TTS_PROVIDER', provider)
  const colab = colabProviders.get(provider)
  // 标注只跑一次，Colab 与兜底引擎共用；主提供商不换字（voxcpm2）时不调用，兜底也就没有标注
  const homophones = colab ? colab.homophones : homophoneMode(provider)
  const fixes = homophones === 'off' ? [] : await annotatePronunciation(paragraphs, step, ctx)
  const segments = colab
    ? await synthesizeOnColab(provider, colab, paragraphs, fixes, step, ctx)
    : await synthesizeEachSegment(provider, paragraphs, fixes, step, ctx)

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
