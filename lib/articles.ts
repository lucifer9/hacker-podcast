import type { Article } from '@/schemas/article'
import { cache } from 'react'
import { getRunEnv } from '@/lib/env'
import { articlePath, isValidDate, listArticleDates, readJsonFile } from '@/lib/storage'
import { articleSchema } from '@/schemas/article'

async function getArticleByDateUncached(date: string): Promise<Article | null> {
  if (!isValidDate(date)) {
    return null
  }

  const file = articlePath(getRunEnv(), date)
  const value = await readJsonFile(file)
  if (value === null) {
    return null
  }

  const result = articleSchema.safeParse(value)
  if (!result.success) {
    console.error('Invalid article file', { file, date, issues: result.error.issues })
    return null
  }

  return result.data
}

export const getArticleByDate = cache(getArticleByDateUncached)

export async function getArticlesByDates(dates: string[]): Promise<Article[]> {
  const articles = await Promise.all(dates.map(getArticleByDate))
  return articles.filter((article): article is Article => article !== null)
}

// 最近 limit 期已有节目的日期，按新到旧排序
export async function getRecentArticleDates(limit: number): Promise<string[]> {
  return (await listArticleDates(getRunEnv())).slice(0, limit)
}
