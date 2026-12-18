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

// 按 gpus 顺序申请，返回拿到的型号。有 GPU 只是暂时没空闲时抛 GpuUnavailableError，可以稍后重试；
// 鉴权等错误或所有 GPU 都无权限时抛普通错误
export async function createSession(name: string, gpus: string[], signal: AbortSignal): Promise<string> {
  let rejected = 0
  for (const gpu of gpus) {
    try {
      await colab(['new', '-s', name, '--gpu', gpu], { timeoutMs: 5 * 60_000, signal })
      return gpu
    }
    catch (error) {
      const output = commandOutput(error)
      const failure = classifyNewSessionFailure(output)
      if (failure === 'fatal')
        throw new Error(`colab new 失败：${output}`, { cause: error })
      if (failure === 'rejected') {
        rejected++
        console.warn(`[colab] 账号没有 ${gpu} 的使用权限`)
      }
      else {
        console.info(`[colab] 没有空闲的 ${gpu}`)
      }
    }
  }
  if (rejected === gpus.length)
    throw new Error(`账号没有这些 GPU 的使用权限：${gpus.join(', ')}`)
  throw new GpuUnavailableError(`没有空闲的 GPU：${gpus.join(', ')}`)
}

// 释放会话。也用在进程收到 SIGTERM 时，所以是同步调用；会话不存在时 CLI 退出码为 1，属于正常情况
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
