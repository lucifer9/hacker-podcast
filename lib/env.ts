import process from 'node:process'

export function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`环境变量 ${name} 未设置`)
  }
  return value
}

export function getRunEnv(): string {
  return process.env.NODE_ENV || 'production'
}
