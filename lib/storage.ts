import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

// 目录结构：
// {DATA_DIR}/articles/{runEnv}/{date}.json  节目内容
// {DATA_DIR}/audio/{audioKey}               节目音频，由 nginx 以 /hn-daily/static/ 直接提供
// {DATA_DIR}/runs/{runEnv}/{date}/           workflow checkpoint 与临时分段音频
// {DATA_DIR}/run-archives/{runEnv}/{date}/   成功运行后移出的 runs 目录，供排查内容
const dataDir = path.resolve(process.env.DATA_DIR || 'data')
const audioDir = path.join(dataDir, 'audio')
const runRoots = ['runs', 'run-archives'] as const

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

// 移出 runs/ 后，再跑同一天不会复用这些 checkpoint；同一天已有归档时用新的覆盖
export async function archiveRunDir(runEnv: string, date: string): Promise<string> {
  const archive = path.join(dataDir, 'run-archives', runEnv, date)
  await rm(archive, { recursive: true, force: true })
  await mkdir(path.dirname(archive), { recursive: true })
  await rename(runDir(runEnv, date), archive)
  return archive
}

async function listDateDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter(isValidDate)
  }
  catch (error) {
    if (isNotFound(error)) {
      return []
    }
    throw error
  }
}

// 删除 runs/ 与 run-archives/ 下日期早于 oldestKept 的目录（含失败后没再重跑的 runs），返回被删的路径
export async function pruneRunDirs(runEnv: string, oldestKept: string): Promise<string[]> {
  assertDate(oldestKept)
  const pruned: string[] = []
  for (const root of runRoots) {
    const envDir = path.join(dataDir, root, runEnv)
    const staleDates = (await listDateDirs(envDir)).filter(date => date < oldestKept)
    for (const date of staleDates) {
      const dir = path.join(envDir, date)
      await rm(dir, { recursive: true, force: true })
      pruned.push(dir)
    }
  }
  return pruned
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
