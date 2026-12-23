import type { ColabSession } from '../colab'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { createSession, download, gpuSessionName, GpuUnavailableError, runRemote, stopOrphanedSessions, stopSession, upload } from '../colab'
import { StopRetryingError } from '../race'

// 在 Colab GPU 上整期批量合成：每次尝试新开一个会话，上传引擎脚本、jobs.json 和参考音，
// 远端装环境并合成全部段落，把分段打包成 out.tar 取回本机后释放会话。
// 引擎脚本读 jobs.json：{"ref_audio": 路径, "ref_text": 参考音文本, "jobs": [{"id", "text", "seed"}]}，
// 输出 out/{id}.{extension} 和 manifest.json，打印的 setup:/job: 开头的行会转到本机日志
const execFileAsync = promisify(execFile)
export const remoteDir = '/content'
const remoteTimeoutMs = 30 * 60_000

export interface ColabEngine {
  // 日志前缀
  name: string
  // 引擎脚本所在目录与要上传的文件名，上传到 remoteDir 下同名
  assetsDir: string
  assets: string[]
  // 在 remoteDir 下执行，退出前须把 out 目录打包成 out.tar
  remoteScript: string
  extension: string
}

export interface ColabEpisodeOptions {
  // 会话名前缀，每种 GPU 的会话名见 gpuSessionName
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
  // 转写首尾一直对不上、保留了最接近一次的段（目前只有 qwen-colab 做转写检查）
  asr_mismatch: z.array(z.string()).optional(),
  // 末字一直过短、保留了末字最长一次的段（同上）
  short_final: z.array(z.string()).optional(),
  results: z.array(z.object({ id: z.string(), ok: z.boolean() })),
})

function segmentId(index: number): string {
  return `seg-${String(index).padStart(3, '0')}`
}

async function readSegments(engine: ColabEngine, outDir: string, count: number): Promise<string[]> {
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path.join(outDir, 'manifest.json'), 'utf8')))
  if (manifest.failed.length)
    throw new Error(`${engine.name} 有 ${manifest.failed.length} 段疑似截断：${manifest.failed.join(', ')}`)
  if (manifest.results.length !== count)
    throw new Error(`${engine.name} 返回 ${manifest.results.length} 段，应为 ${count} 段`)
  console.info(`[${engine.name}] 合成 ${manifest.audio_seconds}s 音频用时 ${manifest.synth_seconds}s`)
  if (manifest.asr_mismatch?.length)
    console.warn(`[${engine.name}] ${manifest.asr_mismatch.length} 段转写首尾与台本不符，已保留最接近的一次，请复听：${manifest.asr_mismatch.join(', ')}`)
  if (manifest.short_final?.length)
    console.warn(`[${engine.name}] ${manifest.short_final.length} 段末字过短，已保留最完整的一次，请复听：${manifest.short_final.join(', ')}`)
  return Array.from({ length: count }, (_, index) => path.join(outDir, `${segmentId(index)}.${engine.extension}`))
}

async function synthesizeInSession(engine: ColabEngine, texts: string[], sessionName: string, options: ColabEpisodeOptions, signal: AbortSignal): Promise<string[]> {
  const { outDir } = options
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
    ...engine.assets.map((file): [string, string] => [path.join(engine.assetsDir, file), file]),
    [jobsFile, 'jobs.json'],
    [options.refAudio, 'ref.wav'],
  ]
  for (const [local, remote] of uploads)
    await upload(sessionName, local, `${remoteDir}/${remote}`, signal)

  const output = await runRemote(sessionName, engine.remoteScript, remoteTimeoutMs, signal)
  for (const line of output.split('\n').filter(line => /^(?:setup|job):/.test(line)))
    console.info(`[${engine.name}] ${line}`)

  const archive = path.join(outDir, 'out.tar')
  await download(sessionName, `${remoteDir}/out.tar`, archive, signal)
  await execFileAsync('tar', ['xf', archive, '-C', outDir, '--strip-components=1'], { signal })
  return await readSegments(engine, outDir, texts.length)
}

// 一次尝试：并发申请 gpus，用最先拿到的 → 合成 → 释放。没有空闲 GPU 时抛 GpuUnavailableError，鉴权等重试无用的错误抛 StopRetryingError
export async function synthesizeEpisodeOnColab(
  engine: ColabEngine,
  texts: string[],
  options: ColabEpisodeOptions,
  signal: AbortSignal,
  onStarted: () => void,
): Promise<string[]> {
  const { sessionName: baseName, gpus } = options
  // 上次进程被杀时可能留下同名会话
  for (const gpu of gpus)
    stopSession(gpuSessionName(baseName, gpu))

  let session: ColabSession
  try {
    session = await createSession(baseName, gpus, signal)
    console.info(`[${engine.name}] 拿到 ${session.gpu}，会话 ${session.name}`)
  }
  catch (error) {
    if (error instanceof GpuUnavailableError || signal.aborted)
      throw error
    throw new StopRetryingError('无法创建 Colab 会话（gcloud ADC 授权失效或 COLAB_GPUS 写错，详见 cause）', { cause: error })
  }

  // systemd 超时或手动中断时也要释放会话，否则 GPU 会一直计费
  const releaseAndExit = (code: number) => () => {
    stopSession(session.name)
    process.exit(code)
  }
  const onTerm = releaseAndExit(143)
  const onInt = releaseAndExit(130)
  process.once('SIGTERM', onTerm)
  process.once('SIGINT', onInt)
  try {
    onStarted()
    return await synthesizeInSession(engine, texts, session.name, options, signal)
  }
  finally {
    process.off('SIGTERM', onTerm)
    process.off('SIGINT', onInt)
    stopSession(session.name)
    // 申请时被取消的请求可能在合成期间才在服务端分到机器
    await stopOrphanedSessions(gpus)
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
