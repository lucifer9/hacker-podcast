import process from 'node:process'
import markdownit from 'markdown-it'
import { NextResponse } from 'next/server'
import { Podcast } from 'podcast'
import { podcast, rssEpisodeCount } from '@/config'
import { getArticlesByDates, getRecentArticleDates } from '@/lib/articles'
import { requireEnv } from '@/lib/env'
import { buildAudioUrl } from '@/lib/episodes'
import { getBaseUrl } from '@/lib/seo'
import { getAudioSize } from '@/lib/storage'

const md = markdownit()

// 每次请求现读本地文件：节目生成后，下一次客户端抓取就能拿到新一期，不被 ISR 缓存延后
export const dynamic = 'force-dynamic'

export async function GET() {
  const baseUrl = getBaseUrl()
  const staticHost = requireEnv('NEXT_STATIC_HOST')
  const trackingImage = process.env.NEXT_TRACKING_IMAGE

  const feed = new Podcast({
    title: podcast.base.title,
    description: podcast.base.description,
    feedUrl: `${baseUrl}/rss.xml`,
    siteUrl: baseUrl,
    imageUrl: `${baseUrl}/logo.png`,
    language: 'zh-CN',
    pubDate: new Date(),
    ttl: 60,
    generator: podcast.base.title,
    author: podcast.base.title,
    categories: ['technology', 'news'],
    itunesImage: `${baseUrl}/logo.png`,
    itunesCategory: [{ text: 'Technology' }, { text: 'News' }],
    itunesOwner: {
      name: podcast.base.title,
      email: 'hacker-podcast@agi.li',
    },
    managingEditor: 'hacker-podcast@agi.li',
    webMaster: 'hacker-podcast@agi.li',
  })

  const posts = await getArticlesByDates(await getRecentArticleDates(rssEpisodeCount))

  const audioSizes = await Promise.all(
    posts.map(async (post) => {
      if (post.audioSize !== undefined) {
        return post.audioSize
      }

      return await getAudioSize(post.audio)
    }),
  )

  posts.forEach((post, index) => {
    const audioSize = audioSizes[index]

    const links = post.stories
      .map(s => `<li><a href="${s.hackerNewsUrl || s.url || ''}" title="${s.title || ''}">${s.title || ''}</a></li>`)
      .join('')
    const linkContent = `<p><b>相关链接：</b></p><ul>${links}</ul>`
    const blogContentHtml = md.render(post.blogContent || '')
    const finalContent = `
      <div>${blogContentHtml}<hr/>${linkContent}</div>
      ${trackingImage ? `<img src="${trackingImage}/${post.date}" alt="" width="1" height="1" loading="lazy" aria-hidden="true" style="opacity: 0;pointer-events: none;" />` : ''}
    `

    feed.addItem({
      title: post.title || '',
      description: post.introContent || post.podcastContent || '',
      content: finalContent,
      url: `${baseUrl}/episode/${post.date}`,
      guid: `/episode/${post.date}`,
      date: new Date(post.updatedAt ?? post.date),
      enclosure: {
        url: buildAudioUrl(staticHost, post.audio, post.updatedAt),
        type: 'audio/mpeg',
        size: audioSize,
      },
    })
  })

  const response = new NextResponse(feed.buildXml(), {
    headers: {
      'Content-Type': 'application/xml',
    },
  })

  return response
}
