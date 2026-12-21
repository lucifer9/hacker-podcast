import type { FinishReason } from 'ai'
import type { WorkflowContext } from './context'

// 输出达到 maxOutputTokens（思考模型的推理也算在内）时 finishReason 为 length，
// 文本停在半句，必须在这一步失败重试，不能带着残缺内容进入后续步骤
export function assertFinished(name: string, finishReason: FinishReason): void {
  if (finishReason !== 'stop') {
    throw new Error(`${name} 输出未正常结束（finishReason: ${finishReason}），内容可能被截断`)
  }
}

// 前两次用思考模型（及其 reasoning effort），之后回退主模型
export function getContentGenerationModel(ctx: WorkflowContext, attempt: number) {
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
