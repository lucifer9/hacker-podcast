import type { FinishReason } from 'ai'
import type { Env, GeneratedContents, WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { Article } from '@/schemas/article'
import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { generateText } from 'ai'
import { keepEpisodes, keepRunDays, podcastTitle } from '@/config'
import { archiveRunDir, articlePath, deleteEpisode, listArticleDates, pruneRunDirs, readJsonFile, writeFileAtomic } from '@/lib/storage'
import { articleSchema } from '@/schemas/article'
import { parseParagraphs, processAudio } from './audio'
import { buildContext } from './context'
import { stepNames } from './names'
import { introPrompt, summarizeBlogPrompt, summarizePodcastPrompt, summarizeStoryPrompt } from './prompt'
import { createStep } from './runner'
import { getHackerNewsStory, getHackerNewsTopStories } from './utils'

const retryConfig: StepConfig = {
  retries: 5,
  delayMs: 10_000,
  timeoutMs: 3 * 60_000,
}

// getContent 内部已依次尝试多个抓取来源，这里只需整体再试一轮
const storyContentRetryConfig: StepConfig = {
  retries: 1,
  delayMs: 10_000,
  timeoutMs: 8 * 60_000,
}

// 一篇文章的正文加完整评论可达 20 万 token，单次调用要几分钟
const storySummaryRetryConfig: StepConfig = {
  ...retryConfig,
  timeoutMs: 10 * 60_000,
}

// 台本输出加推理可达 3 万 token，慢的时候不到 30 token/s，10 分钟不够
const thinkingModelRetryConfig: StepConfig = {
  ...retryConfig,
  timeoutMs: 20 * 60_000,
}

// 输出达到 maxOutputTokens（思考模型的推理也算在内）时 finishReason 为 length，
// 文本停在半句，必须在这一步失败重试，不能带着残缺内容进入后续步骤
function assertFinished(name: string, finishReason: FinishReason): void {
  if (finishReason !== 'stop') {
    throw new Error(`${name} 输出未正常结束（finishReason: ${finishReason}），内容可能被截断`)
  }
}

// 前两次用思考模型（及其 reasoning effort），之后回退主模型
function getContentGenerationModel(ctx: WorkflowContext, attempt: number) {
  const { OPENAI_THINKING_MODEL, OPENAI_THINKING_REASONING_EFFORT } = ctx.env
  if (OPENAI_THINKING_MODEL && attempt <= 2) {
    return {
      model: ctx.openai(OPENAI_THINKING_MODEL),
      providerOptions: OPENAI_THINKING_REASONING_EFFORT
        ? { openai: { reasoningEffort: OPENAI_THINKING_REASONING_EFFORT } }
        : undefined,
    }
  }

  return { model: ctx.openai(ctx.env.OPENAI_MODEL) }
}

async function getTopStories(today: string, isDev: boolean, step: Step, env: Env): Promise<Story[]> {
  return await step.do(stepNames.topStories(today), retryConfig, async () => {
    const topStories = await getHackerNewsTopStories(today, env)

    if (!topStories.length) {
      throw new Error('no stories found')
    }

    topStories.length = Math.min(topStories.length, isDev ? 1 : 10)

    return topStories
  })
}

interface ProcessedStories {
  // 成功抓取并摘要的文章，抓取失败的会被跳过
  stories: Story[]
  summaries: string[]
}

async function processStories(stories: Story[], step: Step, ctx: WorkflowContext): Promise<ProcessedStories> {
  const processed: ProcessedStories = { stories: [], summaries: [] }

  for (const story of stories) {
    let storyResponse: string
    try {
      storyResponse = await step.do(stepNames.storyContent(story), storyContentRetryConfig, async () => {
        return await getHackerNewsStory(story, ctx.env)
      })
    }
    catch (error) {
      console.warn(`skip story ${story.id}: content unavailable`, story.url, error)
      continue
    }

    console.info(`get story ${story.id} content success`)

    const summary = await step.do(stepNames.storySummary(story), storySummaryRetryConfig, async () => {
      const { text, usage, finishReason } = await generateText({
        model: ctx.openai(ctx.env.OPENAI_MODEL),
        system: summarizeStoryPrompt,
        prompt: storyResponse,
      })

      console.info(`get story ${story.id} summary success`, { text, usage, finishReason })
      assertFinished(`story ${story.id} summary`, finishReason)
      return `<story>${text}</story>`
    })

    processed.stories.push(story)
    processed.summaries.push(summary)

    await sleep(ctx.breakTimeMs)
  }

  if (!processed.stories.length) {
    throw new Error('所有文章均抓取失败')
  }
  return processed
}

async function generateContents(allStories: string[], stories: Story[], step: Step, ctx: WorkflowContext): Promise<GeneratedContents> {
  const podcastContent = await step.do(stepNames.generatePodcastScript, thinkingModelRetryConfig, async ({ attempt }) => {
    const { text, usage, finishReason } = await generateText({
      ...getContentGenerationModel(ctx, attempt),
      system: summarizePodcastPrompt,
      prompt: allStories.join('\n\n---\n\n'),
      maxOutputTokens: ctx.maxTokens,
      maxRetries: 0,
    })

    console.info(`create hacker podcast content success`, { text, usage, finishReason })
    assertFinished('podcast script', finishReason)

    // 格式不对就在这一步抛错重新生成，避免带着坏台本进入音频合成
    parseParagraphs(text)
    return text
  })

  console.info('podcast content:\n', ctx.isDev ? podcastContent : podcastContent.slice(0, 100))

  await sleep(ctx.breakTimeMs)

  const blogContent = await step.do(stepNames.generateBlogArticle, thinkingModelRetryConfig, async ({ attempt }) => {
    const { text, usage, finishReason } = await generateText({
      ...getContentGenerationModel(ctx, attempt),
      system: summarizeBlogPrompt,
      prompt: `<stories>${JSON.stringify(stories)}</stories>\n\n---\n\n${allStories.join('\n\n---\n\n')}`,
      maxOutputTokens: ctx.maxTokens,
      maxRetries: 0,
    })

    console.info(`create hacker daily blog content success`, { text, usage, finishReason })
    assertFinished('blog article', finishReason)

    return text
  })

  console.info('blog content:\n', ctx.isDev ? blogContent : blogContent.slice(0, 100))

  await sleep(ctx.breakTimeMs)

  const introContent = await step.do(stepNames.generateIntro, retryConfig, async () => {
    const { text, usage, finishReason } = await generateText({
      model: ctx.openai(ctx.env.OPENAI_MODEL),
      system: introPrompt,
      prompt: podcastContent,
      maxRetries: 3,
    })

    console.info(`create intro content success`, { text, usage, finishReason })
    assertFinished('podcast intro', finishReason)

    return text
  })

  return { podcastContent, blogContent, introContent }
}

async function saveContent(audioKey: string, stories: Story[], contents: GeneratedContents, audioSize: number, step: Step, ctx: WorkflowContext): Promise<void> {
  await step.do(stepNames.saveEpisodeContent, retryConfig, async () => {
    const article: Article = articleSchema.parse({
      date: ctx.today,
      title: `${podcastTitle} ${ctx.today}`,
      stories,
      podcastContent: contents.podcastContent,
      blogContent: contents.blogContent,
      introContent: contents.introContent,
      audio: audioKey,
      audioSize,
      updatedAt: Date.now(),
    })

    const file = articlePath(ctx.runEnv, ctx.today)
    await writeFileAtomic(file, JSON.stringify(article))
    return file
  })

  console.info('save content success')
}

// 只保留最新 keepEpisodes 期，删除更早节目的内容与音频
async function pruneOldEpisodes(runEnv: string): Promise<void> {
  const staleDates = (await listArticleDates(runEnv)).slice(keepEpisodes)
  for (const date of staleDates) {
    const article = articleSchema.parse(await readJsonFile(articlePath(runEnv, date)))
    await deleteEpisode(runEnv, date, article.audio)
    console.info('pruned old episode', { runEnv, date })
  }
}

const ONE_DAY = 24 * 60 * 60 * 1000

// production 保留最近 keepRunDays 天的中间产物（checkpoint、各段台本与分段音频）供排查；dev 直接删除
async function finishRunDir(ctx: WorkflowContext): Promise<void> {
  if (ctx.isDev) {
    await rm(ctx.runDir, { recursive: true, force: true })
    return
  }

  const archive = await archiveRunDir(ctx.runEnv, ctx.today)
  console.info('archived run dir', archive)

  // 补跑很早的日期时也保住本次的归档
  const cutoff = new Date(Date.now() - (keepRunDays - 1) * ONE_DAY).toISOString().split('T')[0]
  const oldestKept = ctx.today < cutoff ? ctx.today : cutoff
  for (const dir of await pruneRunDirs(ctx.runEnv, oldestKept)) {
    console.info('pruned old run dir', dir)
  }
}

export async function runHackerNewsWorkflow(env: Env, today: string): Promise<void> {
  const ctx = buildContext(env, today)
  console.info('run HackerNewsWorkflow', { today: ctx.today, runEnv: ctx.runEnv, runDir: ctx.runDir })

  const step = createStep(ctx.runDir)
  const stories = await getTopStories(ctx.today, ctx.isDev, step, ctx.env)
  console.info('top stories', ctx.isDev ? stories : JSON.stringify(stories))

  const processed = await processStories(stories, step, ctx)
  console.info(`processed ${processed.stories.length}/${stories.length} stories`)
  const contents = await generateContents(processed.summaries, processed.stories, step, ctx)
  const audioKey = `${ctx.today.replaceAll('-', '/')}/${ctx.runEnv}/hacker-podcast-${ctx.today}.mp3`
  const audioSize = await processAudio(contents.podcastContent, audioKey, step, ctx)

  await saveContent(audioKey, processed.stories, contents, audioSize, step, ctx)
  await finishRunDir(ctx)
  await pruneOldEpisodes(ctx.runEnv)
}
