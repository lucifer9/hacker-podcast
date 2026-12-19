// 在 Colab GPU 上用 Whisper 批量转写音频，比对期望文本，检查吞字、截断。排查 TTS 问题时手动运行：
//   pnpm colab-asr manifest.json [--out report.json] [--gpus L4,A100] [--model large-v3]
// manifest.json：[{"audio": "a.wav", "text": "期望文本，可省略"}]，audio 相对 manifest 所在目录。
// 报告默认写到 manifest 同目录的 <名字>.asr.json，每条带转写和 headOk/tailOk/cer
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { parseArgs, promisify } from 'node:util'
import { z } from 'zod'
import { createSession, download, GpuUnavailableError, runRemote, stopOrphanedSessions, stopSession, upload } from '../../colab'
import { checkTranscript } from './compare'

const execFileAsync = promisify(execFile)
const remoteDir = '/content/asr'
const retryIntervalMs = 5 * 60_000
const maxAttempts = 6

const manifestSchema = z.array(z.object({ audio: z.string(), text: z.string().optional() })).min(1)
const resultsSchema = z.array(z.object({ id: z.string(), text: z.string() }))

interface Item {
  id: string
  audio: string
  text?: string
}

async function readManifest(file: string): Promise<Item[]> {
  const entries = manifestSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  return entries.map((entry, index) => ({
    id: `a${String(index).padStart(4, '0')}`,
    audio: path.resolve(path.dirname(file), entry.audio),
    text: entry.text,
  }))
}

// 音频统一改名为 id 加原扩展名，打成一个 tar 上传
async function packAudio(items: Item[], workDir: string): Promise<string> {
  const staged = path.join(workDir, 'audio')
  await execFileAsync('mkdir', ['-p', staged])
  for (const item of items)
    await execFileAsync('ln', ['-s', item.audio, path.join(staged, `${item.id}${path.extname(item.audio)}`)])
  const archive = path.join(workDir, 'audio.tar')
  await execFileAsync('tar', ['chf', archive, '-C', workDir, 'audio'])
  return archive
}

async function acquireSession(baseName: string, gpus: string[], signal: AbortSignal): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const session = await createSession(baseName, gpus, signal)
      console.info(`[colab-asr] 拿到 ${session.gpu}，会话 ${session.name}`)
      return session.name
    }
    catch (error) {
      if (!(error instanceof GpuUnavailableError) || attempt === maxAttempts)
        throw error
      console.info(`[colab-asr] ${error.message}，${retryIntervalMs / 60_000} 分钟后重试（${attempt}/${maxAttempts}）`)
      await new Promise(resolve => setTimeout(resolve, retryIntervalMs))
    }
  }
}

async function transcribe(items: Item[], options: { gpus: string[], model: string }): Promise<Map<string, string>> {
  const workDir = await mkdtemp(path.join(tmpdir(), 'colab-asr-'))
  const archive = await packAudio(items, workDir)
  const jobsFile = path.join(workDir, 'jobs.json')
  await writeFile(jobsFile, JSON.stringify(items.map(item => ({ id: item.id, file: `audio/${item.id}${path.extname(item.audio)}` }))))

  const signal = new AbortController().signal
  const sessionName = await acquireSession(`hn-asr-${Date.now()}`, options.gpus, signal)
  const release = () => {
    stopSession(sessionName)
    process.exit(130)
  }
  process.once('SIGINT', release)
  process.once('SIGTERM', release)
  try {
    const scriptsDir = import.meta.dirname
    await runRemote(sessionName, `mkdir -p ${remoteDir}`, 60_000, signal)
    for (const [local, remote] of [[path.join(scriptsDir, 'setup.sh'), 'setup.sh'], [path.join(scriptsDir, 'asr.py'), 'asr.py'], [jobsFile, 'jobs.json'], [archive, 'audio.tar']])
      await upload(sessionName, local, `${remoteDir}/${remote}`, signal)
    const output = await runRemote(
      sessionName,
      `cd ${remoteDir} && tar xf audio.tar && bash setup.sh /content/asr-venv && /content/asr-venv/bin/python asr.py jobs.json results.json '${options.model}'`,
      40 * 60_000,
      signal,
    )
    for (const line of output.split('\n').filter(line => line.startsWith('asr:')))
      console.info(`[colab-asr] ${line}`)
    const resultsFile = path.join(workDir, 'results.json')
    await download(sessionName, `${remoteDir}/results.json`, resultsFile, signal)
    const results = resultsSchema.parse(JSON.parse(await readFile(resultsFile, 'utf8')))
    return new Map(results.map(result => [result.id, result.text]))
  }
  finally {
    process.off('SIGINT', release)
    process.off('SIGTERM', release)
    stopSession(sessionName)
    await stopOrphanedSessions(options.gpus)
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      gpus: { type: 'string', default: 'L4,A100' },
      model: { type: 'string', default: 'large-v3' },
    },
  })
  if (positionals.length !== 1)
    throw new Error('用法：pnpm colab-asr manifest.json [--out report.json] [--gpus L4,A100] [--model large-v3]')
  if (!/^[\w./-]+$/.test(values.model))
    throw new Error(`--model 只能包含字母、数字和 ._/-：${values.model}`)

  const manifestFile = path.resolve(positionals[0])
  const items = await readManifest(manifestFile)
  const transcripts = await transcribe(items, { gpus: values.gpus.split(','), model: values.model })

  const report = items.map((item) => {
    const transcript = transcripts.get(item.id)
    if (transcript === undefined)
      throw new Error(`缺少转写结果：${item.audio}`)
    return { audio: item.audio, text: item.text, transcript, ...(item.text === undefined ? {} : checkTranscript(item.text, transcript)) }
  })
  const outFile = values.out ?? manifestFile.replace(/(?:\.json)?$/, '.asr.json')
  await writeFile(outFile, `${JSON.stringify(report, null, 2)}\n`)

  const flagged = report.filter(entry => 'headOk' in entry && !(entry.headOk && entry.tailOk))
  for (const entry of flagged)
    console.warn(`[colab-asr] ${entry.headOk ? '' : '开头不符 '}${entry.tailOk ? '' : '结尾不符 '}${path.basename(entry.audio)}：${entry.transcript}`)
  console.info(`[colab-asr] ${report.length} 条，开头或结尾不符 ${flagged.length} 条，报告 ${outFile}`)
}

await main()
