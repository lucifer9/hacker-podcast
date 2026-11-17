import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

// 目录结构：
// {DATA_DIR}/articles/{runEnv}/{date}.json  节目内容
// {DATA_DIR}/audio/{audioKey}               节目音频，由 nginx 以 /hn-daily/static/ 直接提供
// {DATA_DIR}/runs/{runEnv}/{date}/           workflow checkpoint 与临时分段音频
const dataDir = path.resolve(process.env.DATA_DIR || 'data')
const audioDir = path.join(dataDir, 'audio')

const datePattern = /^\d{4}-\d{2}-\d{2}$/

export function isValidDate(date: string): boolean {
  return datePattern.test(date)
}

function assertDate(date: string): void {
  if (!isValidDate(date)) {
    throw new Error(`日期格式错误: ${date}`)
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export function articlePath(runEnv: string, date: string): string {
  assertDate(date)
  return path.join(dataDir, 'articles', runEnv, `${date}.json`)
}

export function runDir(runEnv: string, date: string): string {
  assertDate(date)
  return path.join(dataDir, 'runs', runEnv, date)
}

export function audioPath(audioKey: string): string {
  const file = path.resolve(audioDir, audioKey)
  if (!file.startsWith(`${audioDir}${path.sep}`)) {
    throw new Error(`音频路径越界: ${audioKey}`)
  }
  return file
}

export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, data)
  await rename(tmp, file)
}

export async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  }
  catch (error) {
    if (isNotFound(error)) {
      return null
    }
    throw error
  }
}

export async function getAudioSize(audioKey: string): Promise<number | undefined> {
  try {
    return (await stat(audioPath(audioKey))).size
  }
  catch (error) {
    if (isNotFound(error)) {
      return undefined
    }
    throw error
  }
}

// 已有节目的日期，按新到旧排序
export async function listArticleDates(runEnv: string): Promise<string[]> {
  try {
    const files = await readdir(path.join(dataDir, 'articles', runEnv))
    return files
      .filter(file => file.endsWith('.json'))
      .map(file => file.slice(0, -'.json'.length))
      .filter(isValidDate)
      .sort()
      .reverse()
  }
  catch (error) {
    if (isNotFound(error)) {
      return []
    }
    throw error
  }
}

// 删除音频后，逐级删除变空的父目录，直到 audio/ 根目录
async function removeEmptyParents(file: string): Promise<void> {
  for (let dir = path.dirname(file); dir.startsWith(`${audioDir}${path.sep}`); dir = path.dirname(dir)) {
    try {
      await rmdir(dir)
    }
    catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST')) {
        return
      }
      throw error
    }
  }
}

export async function deleteEpisode(runEnv: string, date: string, audioKey: string): Promise<void> {
  const audio = audioPath(audioKey)
  await rm(audio, { force: true })
  await removeEmptyParents(audio)
  await rm(articlePath(runEnv, date), { force: true })
}
