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

async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'date': { type: 'string', default: 'today' },
      'if-missing': { type: 'boolean', default: false },
    },
  })

  const date = resolveDate(values.date)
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
