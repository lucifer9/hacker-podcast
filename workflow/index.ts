import type { Env, GeneratedContents, WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { Article } from '@/schemas/article'
import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { generateText } from 'ai'
import { podcastTitle } from '@/config'
import { articlePath, writeFileAtomic } from '@/lib/storage'
import { articleSchema } from '@/schemas/article'
import { processAudio } from './audio'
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

const thinkingModelRetryConfig: StepConfig = {
  ...retryConfig,
  timeoutMs: 10 * 60_000,
}

function getContentGenerationModel(ctx: WorkflowContext, attempt: number): string {
  if (ctx.env.OPENAI_THINKING_MODEL && attempt <= 2) {
    return ctx.env.OPENAI_THINKING_MODEL
  }

  return ctx.env.OPENAI_MODEL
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

async function processStories(stories: Story[], step: Step, ctx: WorkflowContext): Promise<string[]> {
  const summaries: string[] = []

  for (const story of stories) {
    const storyResponse = await step.do(stepNames.storyContent(story), retryConfig, async () => {
      return await getHackerNewsStory(story, ctx.maxTokens, ctx.env)
    })

    console.info(`get story ${story.id} content success`)

    const summary = await step.do(stepNames.storySummary(story), retryConfig, async () => {
      const { text, usage, finishReason } = await generateText({
        model: ctx.openai(ctx.env.OPENAI_MODEL),
        system: summarizeStoryPrompt,
        prompt: storyResponse,
      })

      console.info(`get story ${story.id} summary success`, { text, usage, finishReason })
      return `<story>${text}</story>`
    })

    summaries.push(summary)

    await sleep(ctx.breakTimeMs)
  }

  return summaries
}

async function generateContents(allStories: string[], stories: Story[], step: Step, ctx: WorkflowContext): Promise<GeneratedContents> {
  const podcastContent = await step.do(stepNames.generatePodcastScript, thinkingModelRetryConfig, async ({ attempt }) => {
    const { text, usage, finishReason } = await generateText({
      model: ctx.openai(getContentGenerationModel(ctx, attempt)),
      system: summarizePodcastPrompt,
      prompt: allStories.join('\n\n---\n\n'),
      maxOutputTokens: ctx.maxTokens,
      maxRetries: 0,
    })

    console.info(`create hacker podcast content success`, { text, usage, finishReason })

    return text
  })

  console.info('podcast content:\n', ctx.isDev ? podcastContent : podcastContent.slice(0, 100))

  await sleep(ctx.breakTimeMs)

  const blogContent = await step.do(stepNames.generateBlogArticle, thinkingModelRetryConfig, async ({ attempt }) => {
    const { text, usage, finishReason } = await generateText({
      model: ctx.openai(getContentGenerationModel(ctx, attempt)),
      system: summarizeBlogPrompt,
      prompt: `<stories>${JSON.stringify(stories)}</stories>\n\n---\n\n${allStories.join('\n\n---\n\n')}`,
      maxOutputTokens: ctx.maxTokens,
      maxRetries: 0,
    })

    console.info(`create hacker daily blog content success`, { text, usage, finishReason })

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

export async function runHackerNewsWorkflow(env: Env, today: string): Promise<void> {
  const ctx = buildContext(env, today)
  console.info('run HackerNewsWorkflow', { today: ctx.today, runEnv: ctx.runEnv, runDir: ctx.runDir })

  const step = createStep(ctx.runDir)
  const stories = await getTopStories(ctx.today, ctx.isDev, step, ctx.env)
  console.info('top stories', ctx.isDev ? stories : JSON.stringify(stories))

  const allStories = await processStories(stories, step, ctx)
  const contents = await generateContents(allStories, stories, step, ctx)
  const audioKey = `${ctx.today.replaceAll('-', '/')}/${ctx.runEnv}/hacker-podcast-${ctx.today}.mp3`
  const audioSize = await processAudio(contents.podcastContent, audioKey, step, ctx)

  await saveContent(audioKey, stories, contents, audioSize, step, ctx)
  await rm(ctx.runDir, { recursive: true, force: true })
}
