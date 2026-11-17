import { keepEpisodes } from '@/config'
import { getRecentArticleDates } from '@/lib/articles'
import { getBaseUrl } from '@/lib/seo'

export const revalidate = 86400

export default async function sitemap() {
  const baseUrl = getBaseUrl()
  const dates = await getRecentArticleDates(keepEpisodes)

  return [
    {
      url: baseUrl,
      lastModified: new Date(dates[0] ?? Date.now()),
      changeFrequency: 'daily',
      priority: 1,
    },
    ...dates.map(date => ({
      url: `${baseUrl}/episode/${date}`,
      lastModified: new Date(date),
      changeFrequency: 'weekly' as const,
      priority: 0.8,
    })),
  ]
}
