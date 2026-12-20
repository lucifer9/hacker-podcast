import { access } from 'node:fs/promises'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { getRunEnv } from '@/lib/env'
import { articlePath, isValidDate } from '@/lib/storage'
import { parseEnv } from './context'
import { runHackerNewsWorkflow } from './index'

const ONE_DAY = 24 * 60 * 60 * 1000

function resolveDate(value: string): string {
  if (value === 'today' || value === 'yesterday') {
    const offset = value === 'today' ? 0 : ONE_DAY
    return new Date(Date.now() - offset).toISOString().split('T')[0]
  }
  if (!isValidDate(value)) {
    throw new Error(`--date 只接受 today、yesterday 或 YYYY-MM-DD: ${value}`)
  }
  return value
}

// 只在 UTC 日的最后几个小时生成当天：定时器在 22:00 UTC 触发，但 systemd 按上次触发时间排下一次，
// 定时器停掉再启动（不重启机器）会立刻补跑错过的那次；过了 UTC 零点再补跑，today 已是新的一天，
// 会只凭几个小时的排名提前生成，次日正点那次又因 --if-missing 跳过。窗口外跳过，交给 recover 定时器按 yesterday 补
function parseUtcHour(value: string): number {
  const hour = Number(value)
  if (!Number.isInteger(hour) || hour < 0 || hour > 23)
    throw new Error(`--today-after-utc-hour 只接受 0～23 的整数: ${value}`)
  return hour
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'date': { type: 'string', default: 'today' },
      'if-missing': { type: 'boolean', default: false },
      // 只对 --date today 生效：当前 UTC 时间早于该整点时跳过
      'today-after-utc-hour': { type: 'string' },
    },
  })

  const date = resolveDate(values.date)
  if (values.date === 'today' && values['today-after-utc-hour'] !== undefined) {
    const earliest = parseUtcHour(values['today-after-utc-hour'])
    const hour = new Date().getUTCHours()
    if (hour < earliest) {
      console.info(`现在是 ${hour}:xx UTC，早于 ${earliest}:00 UTC，不生成当天节目（定时器补跑过晚），交给 recover 定时器按 yesterday 补`, { date })
      return
    }
  }
  const file = articlePath(getRunEnv(), date)
  if (values['if-missing'] && await exists(file)) {
    console.info('episode already exists, skip', { date, file })
    return
  }

  await runHackerNewsWorkflow(parseEnv(process.env), date)
}

// TTS 等库可能残留未关闭的连接，显式退出避免进程挂起
main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error('workflow failed', error)
    process.exit(1)
  },
)
