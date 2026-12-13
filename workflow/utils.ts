import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import * as cheerio from 'cheerio'
import { $fetch } from 'ofetch'

const execFileAsync = promisify(execFile)

const hackerNewsOrigin = 'https://news.ycombinator.com/'

interface ContentSelector {
  include?: string
  exclude?: string
}

interface ContentKeys {
  JINA_KEY?: string
  FIRECRAWL_KEY?: string
}

interface ContentRequest {
  url: string
  // html 为原始页面，用于解析 HN 首页；markdown 用于正文与评论
  format: 'html' | 'markdown'
  selector?: ContentSelector
}

interface ContentSource {
  name: string
  fetch: (request: ContentRequest) => Promise<string>
}

interface FirecrawlResult {
  success: boolean
  data: Record<string, string>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function xmlBlock(tag: string, content: string): string {
  return `
<${tag}>
${content}
</${tag}>
`
}

async function getContentFromJina({ url, format, selector }: ContentRequest, JINA_KEY?: string): Promise<string> {
  const jinaHeaders: HeadersInit = {
    'X-Retain-Images': 'none',
    'X-Return-Format': format,
  }

  if (JINA_KEY) {
    jinaHeaders.Authorization = `Bearer ${JINA_KEY}`
  }

  if (selector?.include) {
    jinaHeaders['X-Target-Selector'] = selector.include
  }

  if (selector?.exclude) {
    jinaHeaders['X-Remove-Selector'] = selector.exclude
  }

  return await $fetch<string>(`https://r.jina.ai/${url}`, {
    headers: jinaHeaders,
    timeout: 30000,
    parseResponse: txt => txt,
  })
}

async function getContentFromFirecrawl({ url, format, selector }: ContentRequest, FIRECRAWL_KEY: string): Promise<string> {
  const firecrawlFormat = format === 'html' ? 'rawHtml' : 'markdown'
  const result = await $fetch<FirecrawlResult>('https://api.firecrawl.dev/v2/scrape', {
    method: 'POST',
    headers: { Authorization: `Bearer ${FIRECRAWL_KEY}` },
    timeout: 30000,
    body: {
      url,
      formats: [firecrawlFormat],
      onlyMainContent: format === 'markdown',
      maxAge: format === 'html' ? 0 : undefined,
      includeTags: selector?.include ? [selector.include] : undefined,
      excludeTags: selector?.exclude ? [selector.exclude] : undefined,
    },
  })
  if (!result.success) {
    throw new Error(`firecrawl 返回失败: ${JSON.stringify(result)}`)
  }
  return result.data[firecrawlFormat] || ''
}

// 本机 Scrapling CLI（uv tool install 'scrapling[fetchers,rag]'）：get 为模拟浏览器指纹的 HTTP 请求，fetch 为隐身浏览器
async function getContentFromScrapling({ url, format, selector }: ContentRequest, mode: 'get' | 'fetch'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scrapling-'))
  const output = path.join(dir, format === 'markdown' ? 'content.md' : 'content.html')
  const args = ['extract', mode, url, output, '--timeout', mode === 'get' ? '30' : '30000']
  if (selector?.include) {
    args.push('--css-selector', selector.include)
  }
  else if (format === 'markdown') {
    args.push('--ai-targeted')
  }

  try {
    const { stdout, stderr } = await execFileAsync('scrapling', args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
    // 非 2xx 时 CLI 仍会保存页面并返回 0，需要从日志中解析状态码
    const status = /Fetched \((\d+)\)/.exec(`${stdout}\n${stderr}`)?.[1]
    if (!status) {
      throw new Error('无法从 scrapling 输出中解析 HTTP 状态码')
    }
    if (!status.startsWith('2')) {
      throw new Error(`HTTP ${status}`)
    }
    return await readFile(output, 'utf8')
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createContentSources({ JINA_KEY, FIRECRAWL_KEY }: ContentKeys): ContentSource[] {
  return [
    ...(FIRECRAWL_KEY ? [{ name: 'firecrawl', fetch: (request: ContentRequest) => getContentFromFirecrawl(request, FIRECRAWL_KEY) }] : []),
    { name: 'jina', fetch: request => getContentFromJina(request, JINA_KEY) },
    { name: 'scrapling', fetch: request => getContentFromScrapling(request, 'get') },
    { name: 'scrapling-browser', fetch: request => getContentFromScrapling(request, 'fetch') },
  ]
}

function hasContent(content: string): boolean {
  return content.trim().length > 0
}

// 按顺序尝试各抓取来源，直到某个来源返回被 accept 接受的内容
async function getContent(request: ContentRequest, keys: ContentKeys, accept: (content: string) => boolean = hasContent): Promise<string> {
  const failures: string[] = []
  for (const source of createContentSources(keys)) {
    try {
      console.info(`get content from ${source.name}`, request.url)
      const content = await source.fetch(request)
      if (accept(content)) {
        return content
      }
      failures.push(`${source.name}: 内容为空或无效`)
    }
    catch (error) {
      failures.push(`${source.name}: ${errorMessage(error)}`)
    }
    console.warn(`get content from ${source.name} failed`, request.url, failures.at(-1))
  }

  throw new Error(`所有抓取来源均失败: ${request.url}\n${failures.join('\n')}`)
}

function parseHackerNewsStories(html: string): Story[] {
  const $ = cheerio.load(html)
  const items = $('.athing.submission')

  const stories: Story[] = []
  items.each((_, el) => {
    const id = $(el).attr('id')
    const href = $(el).find('.titleline > a').attr('href')
    if (!id || !href) {
      return
    }

    stories.push({
      id,
      title: $(el).find('.titleline > a').text(),
      // Ask HN 等站内帖子是相对链接 item?id=...
      url: new URL(href, hackerNewsOrigin).toString(),
      hackerNewsUrl: `${hackerNewsOrigin}item?id=${id}`,
    })
  })

  return stories
}

export async function getHackerNewsTopStories(today: string, keys: ContentKeys): Promise<Story[]> {
  const html = await getContent(
    { url: `${hackerNewsOrigin}front?day=${today}`, format: 'html' },
    keys,
    content => parseHackerNewsStories(content).length > 0,
  )
  return parseHackerNewsStories(html)
}

// 正文与评论分别抓取，任意一个成功即可；都失败时抛错，由调用方决定是否跳过这篇
export async function getHackerNewsStory(story: Story, maxTokens: number, keys: ContentKeys): Promise<string> {
  const [article, comments] = await Promise.allSettled([
    getContent({ url: story.url!, format: 'markdown' }, keys),
    getContent({ url: `${hackerNewsOrigin}item?id=${story.id}`, format: 'markdown', selector: { include: '.comment-tree', exclude: '.navs' } }, keys),
  ])

  if (article.status === 'rejected' && comments.status === 'rejected') {
    throw new Error(`文章 ${story.id} 的正文与评论均抓取失败:\n${errorMessage(article.reason)}\n${errorMessage(comments.reason)}`)
  }
  if (article.status === 'rejected') {
    console.warn(`story ${story.id} 正文抓取失败，仅使用评论`, errorMessage(article.reason))
  }
  if (comments.status === 'rejected') {
    console.warn(`story ${story.id} 评论抓取失败，仅使用正文`, errorMessage(comments.reason))
  }

  const articleText = article.status === 'fulfilled' ? article.value : ''
  const commentsText = comments.status === 'fulfilled' ? comments.value : ''
  const blocks = [
    story.title ? xmlBlock('title', story.title) : '',
    articleText ? xmlBlock('article', articleText.substring(0, maxTokens * 5)) : '',
    commentsText ? xmlBlock('comments', commentsText.substring(0, maxTokens * 5)) : '',
  ]

  return blocks.filter(Boolean).join('\n\n---\n\n')
}

// 使用本机 ffmpeg 合并分段音频，统一重新编码以兼容不同 TTS 提供商的输出参数。
// 各分段首尾自带的静音只有 0.1s 左右，直接相接时段间停顿比段内逗号还短，所以在段与段之间补 gapSeconds 静音
export async function concatAudioFiles(inputs: string[], output: string, gapSeconds: number): Promise<void> {
  const lastIndex = inputs.length - 1
  const padded = inputs.map((_, index) => index === lastIndex
    ? `[${index}:a]anull[a${index}]`
    : `[${index}:a]apad=pad_dur=${gapSeconds}[a${index}]`)
  const labels = inputs.map((_, index) => `[a${index}]`).join('')
  const filter = `${padded.join(';')};${labels}concat=n=${inputs.length}:v=0:a=1[out]`

  await mkdir(path.dirname(output), { recursive: true })
  const tmp = `${output}.${process.pid}.tmp`
  console.info('start concat audio files', inputs.length)
  await execFileAsync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    ...inputs.flatMap(file => ['-i', file]),
    '-filter_complex',
    filter,
    '-map',
    '[out]',
    '-c:a',
    'libmp3lame',
    '-q:a',
    '5',
    '-f',
    'mp3',
    tmp,
  ])
  await rename(tmp, output)
}
