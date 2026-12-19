import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

// 本机 Colab CLI（uv tool install google-colab-cli，0.8.1）。keyring 不可用，用 gcloud 的 Application Default Credentials：
// gcloud auth application-default login 生成 ~/.config/gcloud/application_default_credentials.json
const execFileAsync = promisify(execFile)
const baseArgs = ['--auth=adc']

// colab new 失败一律退出码 1，只能按输出（colab_cli/commands/session.py 的 assign_runtime）区分：
// - capacity：配额或容量拒绝、后端 50x、分配超时，过一会儿可能就有了
// - rejected：账号没有这种 GPU 的权限，跳过它试下一种
// - fatal：鉴权失效、参数错误等，换哪种 GPU 都一样
export type NewSessionFailure = 'capacity' | 'rejected' | 'fatal'

export function classifyNewSessionFailure(output: string): NewSessionFailure {
  if (/Allocation refused|returned HTTP 50[234] while allocating|Allocation request for .+ timed out/.test(output))
    return 'capacity'
  if (output.includes('Backend rejected accelerator'))
    return 'rejected'
  return 'fatal'
}

export class GpuUnavailableError extends Error {
  override name = 'GpuUnavailableError'
}

interface RunOptions {
  timeoutMs: number
  signal?: AbortSignal
}

async function colab(args: string[], { timeoutMs, signal }: RunOptions): Promise<string> {
  const { stdout, stderr } = await execFileAsync('colab', [...baseArgs, ...args], {
    timeout: timeoutMs,
    signal,
    maxBuffer: 16 * 1024 * 1024,
  })
  return `${stdout}${stderr}`
}

function commandOutput(error: unknown): string {
  if (typeof error !== 'object' || error === null)
    return String(error)
  const stdout = 'stdout' in error ? String(error.stdout) : ''
  const stderr = 'stderr' in error ? String(error.stderr) : ''
  return `${stdout}${stderr}`.trim()
}

export interface ColabSession {
  name: string
  gpu: string
}

// 每种 GPU 用各自的会话名并发申请：hn-production-2026-12-20-a100
export function gpuSessionName(baseName: string, gpu: string): string {
  return `${baseName}-${gpu.toLowerCase()}`
}

type NewSessionOutcome = { gpu: string, kind: 'ok' | 'aborted' } | { gpu: string, kind: NewSessionFailure, output: string }

async function tryNewSession(baseName: string, gpu: string, signal: AbortSignal): Promise<NewSessionOutcome> {
  try {
    await colab(['new', '-s', gpuSessionName(baseName, gpu), '--gpu', gpu], { timeoutMs: 5 * 60_000, signal })
    return { gpu, kind: 'ok' }
  }
  catch (error) {
    if (signal.aborted)
      return { gpu, kind: 'aborted' }
    const output = commandOutput(error)
    return { gpu, kind: classifyNewSessionFailure(output), output }
  }
}

// gpus 同时申请，用最先拿到的（同时拿到时按 gpus 顺序取前面的），其余请求取消、已拿到的会话释放。
// 有 GPU 只是暂时没空闲时抛 GpuUnavailableError，可以稍后重试；鉴权等错误或所有 GPU 都无权限时抛普通错误
export async function createSession(baseName: string, gpus: string[], signal: AbortSignal): Promise<ColabSession> {
  await rememberForeignAssignments()
  const losers = new AbortController()
  const outcomes = await Promise.all(gpus.map(gpu =>
    tryNewSession(baseName, gpu, AbortSignal.any([signal, losers.signal])).then((outcome) => {
      if (outcome.kind === 'ok')
        losers.abort()
      return outcome
    }),
  ))
  const winner = outcomes.find(outcome => outcome.kind === 'ok')
  for (const outcome of outcomes) {
    if (outcome !== winner)
      stopSession(gpuSessionName(baseName, outcome.gpu))
  }
  // 被取消或超时的 colab new 可能已在服务端分到了机器，本机却没记下会话名
  await stopOrphanedSessions(gpus)
  signal.throwIfAborted()
  if (winner)
    return { name: gpuSessionName(baseName, winner.gpu), gpu: winner.gpu }

  for (const outcome of outcomes) {
    if (outcome.kind === 'fatal')
      throw new Error(`colab new 失败：${outcome.output}`)
    if (outcome.kind === 'rejected')
      console.warn(`[colab] 账号没有 ${outcome.gpu} 的使用权限`)
    if (outcome.kind === 'capacity')
      console.info(`[colab] 没有空闲的 ${outcome.gpu}`)
  }
  if (outcomes.every(outcome => outcome.kind === 'rejected'))
    throw new Error(`账号没有这些 GPU 的使用权限：${gpus.join(', ')}`)
  throw new GpuUnavailableError(`没有空闲的 GPU：${gpus.join(', ')}`)
}

interface Assignment {
  // 本机没记下会话名的分配为 ?
  name: string
  endpoint: string
  hardware: string
}

// colab sessions 每行：[name] endpoint | Hardware: X | Shape: Y | Variant: Z
export function parseAssignments(output: string): Assignment[] {
  return [...output.matchAll(/^\[(.+?)\] (\S+) \| Hardware: (\S+)/gm)]
    .map(([, name, endpoint, hardware]) => ({ name, endpoint, hardware }))
}

async function listAssignments(): Promise<Assignment[]> {
  return parseAssignments(await colab(['sessions'], { timeoutMs: 60_000 }))
}

// 本进程第一次申请前就存在的无名分配（比如在浏览器里开的笔记本）不归 workflow 管，清理孤儿时跳过
let foreignEndpoints: Set<string> | undefined

async function rememberForeignAssignments(): Promise<void> {
  if (foreignEndpoints)
    return
  const assignments = await listAssignments()
  foreignEndpoints = new Set(assignments.filter(assignment => assignment.name === '?').map(assignment => assignment.endpoint))
}

// 释放本进程申请过程中留下的无名分配：型号在 gpus 里、且不是本进程开始前就有的。
// 和 stopSession 一样不抛错，失败只打日志
export async function stopOrphanedSessions(gpus: string[]): Promise<void> {
  const hardware = new Set(gpus.map(gpu => gpu.toUpperCase()))
  try {
    const orphans = (await listAssignments()).filter(assignment =>
      assignment.name === '?' && hardware.has(assignment.hardware) && !foreignEndpoints?.has(assignment.endpoint))
    for (const orphan of orphans) {
      console.warn(`[colab] 释放申请中途留下的 ${orphan.hardware} 会话 ${orphan.endpoint}`)
      stopSession(orphan.endpoint)
    }
  }
  catch (error) {
    console.error(`[colab] 检查残留会话失败，请用 colab --auth=adc sessions 查看`, commandOutput(error))
  }
}

// 释放会话，name 可以是会话名或 endpoint。也用在进程收到 SIGTERM 时，所以是同步调用；会话不存在时 CLI 退出码为 1，属于正常情况
// 不抛错：它在 finally 里运行，不能盖掉原来的错误；释放失败会持续消耗计算单元，打 error 日志
export function stopSession(name: string): void {
  try {
    execFileSync('colab', [...baseArgs, 'stop', '-s', name], { timeout: 60_000, encoding: 'utf8', stdio: 'pipe' })
    console.info(`[colab] 已释放会话 ${name}`)
  }
  catch (error) {
    const output = commandOutput(error)
    if (output.includes('not found'))
      return
    console.error(`[colab] 释放会话 ${name} 失败，请手动执行 colab --auth=adc stop -s ${name}`, output)
  }
}

export async function upload(name: string, local: string, remote: string, signal: AbortSignal): Promise<void> {
  await colab(['upload', '-s', name, local, remote], { timeoutMs: 5 * 60_000, signal })
}

export async function download(name: string, remote: string, local: string, signal: AbortSignal): Promise<void> {
  await colab(['download', '-s', name, remote, local], { timeoutMs: 10 * 60_000, signal })
}

// 在会话里执行 shell 命令，返回合并后的输出。command 由调用方拼好，不能包含外部输入
export async function runRemote(name: string, command: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
  try {
    return await colab(['ssh', '-s', name, '--', command], { timeoutMs, signal })
  }
  catch (error) {
    throw new Error(`Colab 远程命令失败：${commandOutput(error).slice(-4000)}`, { cause: error })
  }
}
