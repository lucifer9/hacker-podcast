import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { createSession, download, GpuUnavailableError, runRemote, stopSession, upload } from '../../colab'
import { StopRetryingError } from '../../race'

// VoxCPM2（openbmb/VoxCPM2，原版 BF16）在 Colab GPU 上整期批量合成：每次尝试新开一个会话，
// 装环境、下载模型、用 nano-vllm-voxcpm 并发合成全部段落，把 FLAC 分段取回本机后释放会话。
// L4 上一期约 4～5 分钟：装环境约 1 分钟、下载模型 16s、加载 50s、合成十几分钟的音频约 1 分钟（25 步）
const execFileAsync = promisify(execFile)
const assetsDir = import.meta.dirname
const remoteDir = '/content'
const remoteScript = [
  `cd ${remoteDir}`,
  `bash setup.sh ${remoteDir}/venv ${remoteDir}/VoxCPM2`,
  `${remoteDir}/venv/bin/python job.py jobs.json out ${remoteDir}/VoxCPM2; status=$?; tar cf out.tar out; exit $status`,
].join(' && ')
const remoteTimeoutMs = 30 * 60_000

export interface VoxcpmOptions {
  sessionName: string
  gpus: string[]
  refAudio: string
  // 参考音的文本，用作续写前缀
  refText: string
  // 存放取回的分段，每次尝试前清空
  outDir: string
}

const manifestSchema = z.object({
  synth_seconds: z.number(),
  audio_seconds: z.number(),
  failed: z.array(z.string()),
  results: z.array(z.object({ id: z.string(), ok: z.boolean() })),
})

function segmentId(index: number): string {
  return `seg-${String(index).padStart(3, '0')}`
}

async function readSegments(outDir: string, count: number): Promise<string[]> {
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')))
  if (manifest.failed.length)
    throw new Error(`VoxCPM2 有 ${manifest.failed.length} 段疑似截断：${manifest.failed.join(', ')}`)
  if (manifest.results.length !== count)
    throw new Error(`VoxCPM2 返回 ${manifest.results.length} 段，应为 ${count} 段`)
  console.info(`[voxcpm2] 合成 ${manifest.audio_seconds}s 音频用时 ${manifest.synth_seconds}s`)
  return Array.from({ length: count }, (_, index) => path.join(outDir, `${segmentId(index)}.flac`))
}

async function synthesizeInSession(texts: string[], options: VoxcpmOptions, signal: AbortSignal): Promise<string[]> {
  const { sessionName, outDir } = options
  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  const jobs = {
    ref_audio: `${remoteDir}/ref.wav`,
    ref_text: options.refText,
    jobs: texts.map((text, index) => ({ id: segmentId(index), text, seed: 1 })),
  }
  const jobsFile = path.join(outDir, 'jobs.json')
  await writeFile(jobsFile, JSON.stringify(jobs))

  const uploads: [local: string, remote: string][] = [
    [path.join(assetsDir, 'setup.sh'), 'setup.sh'],
    [path.join(assetsDir, 'job.py'), 'job.py'],
    [jobsFile, 'jobs.json'],
    [options.refAudio, 'ref.wav'],
  ]
  for (const [local, remote] of uploads)
    await upload(sessionName, local, `${remoteDir}/${remote}`, signal)

  const output = await runRemote(sessionName, remoteScript, remoteTimeoutMs, signal)
  for (const line of output.split('\n').filter(line => /^(?:setup|job):/.test(line)))
    console.info(`[voxcpm2] ${line}`)

  const archive = path.join(outDir, 'out.tar')
  await download(sessionName, `${remoteDir}/out.tar`, archive, signal)
  await execFileAsync('tar', ['xf', archive, '-C', outDir, '--strip-components=1'], { signal })
  return await readSegments(outDir, texts.length)
}

// 一次尝试：申请 GPU → 合成 → 释放。没有空闲 GPU 时抛 GpuUnavailableError，鉴权等重试无用的错误抛 StopRetryingError
export async function synthesizeEpisodeOnColab(
  texts: string[],
  options: VoxcpmOptions,
  signal: AbortSignal,
  onStarted: () => void,
): Promise<string[]> {
  const { sessionName } = options
  // 上次进程被杀时可能留下同名会话
  stopSession(sessionName)

  try {
    const gpu = await createSession(sessionName, options.gpus, signal)
    console.info(`[voxcpm2] 拿到 ${gpu}，会话 ${sessionName}`)
  }
  catch (error) {
    if (error instanceof GpuUnavailableError || signal.aborted)
      throw error
    throw new StopRetryingError('无法创建 Colab 会话（gcloud ADC 授权失效或 COLAB_GPUS 写错，详见 cause）', { cause: error })
  }

  // systemd 超时或手动中断时也要释放会话，否则 GPU 会一直计费
  const releaseAndExit = (code: number) => () => {
    stopSession(sessionName)
    process.exit(code)
  }
  const onTerm = releaseAndExit(143)
  const onInt = releaseAndExit(130)
  process.once('SIGTERM', onTerm)
  process.once('SIGINT', onInt)
  try {
    onStarted()
    return await synthesizeInSession(texts, options, signal)
  }
  finally {
    process.off('SIGTERM', onTerm)
    process.off('SIGINT', onInt)
    stopSession(sessionName)
  }
}

// 参考音文本放在同名 .txt 里
export async function readRefText(refAudio: string): Promise<string> {
  const file = refAudio.replace(/\.[^./]+$/, '.txt')
  const text = (await readFile(file, 'utf8')).trim()
  if (!text)
    throw new Error(`参考音文本为空：${file}`)
  return text
}
