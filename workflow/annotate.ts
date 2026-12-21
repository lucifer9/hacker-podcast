import type { WorkflowContext } from './context'
import type { Step, StepConfig } from './runner'
import type { PronunciationFix, PronunciationNote } from './tts/annotations'
import { generateText } from 'ai'
import { assertFinished, getContentGenerationModel } from './llm'
import { stepNames } from './names'
import { pronunciationPrompt } from './prompt'
import { locatePronunciationNotes, parsePronunciationNotes } from './tts/annotations'

// 两次思考模型、一次主模型。标注只是锦上添花，不能为它把节目拖过 08:00 CST
const annotateStepConfig: StepConfig = {
  retries: 2,
  delayMs: 10_000,
  timeoutMs: 8 * 60_000,
}

// 合成前调一次 LLM，按上下文标注读非常见音的多音字。checkpoint 存原始标注，校验与定位每次重算。
// 三次都失败就只用规则表继续合成：少几处读音修正好过整期节目没出来
export async function annotatePronunciation(paragraphs: string[], step: Step, ctx: WorkflowContext): Promise<PronunciationFix[]> {
  let notes: PronunciationNote[]
  try {
    notes = await step.do(stepNames.annotatePronunciation, annotateStepConfig, async ({ attempt }) => {
      const { text, usage, finishReason } = await generateText({
        ...getContentGenerationModel(ctx, attempt),
        system: pronunciationPrompt,
        prompt: paragraphs.map((paragraph, index) => `[${index + 1}] ${paragraph}`).join('\n\n'),
        maxOutputTokens: ctx.maxTokens,
        maxRetries: 0,
      })

      console.info('annotate pronunciation success', { text, usage, finishReason })
      assertFinished('pronunciation notes', finishReason)
      return parsePronunciationNotes(text)
    })
  }
  catch (error) {
    console.warn('多音字标注失败，本期只用规则表改写读音', error)
    return []
  }

  return locatePronunciationNotes(paragraphs, notes)
}
