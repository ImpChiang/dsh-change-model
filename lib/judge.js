/**
 * Model-backed Jev judge.
 *
 * `jev.strategy: llm` replaces the deterministic lexicon with one small model
 * call on the session's own route. The call is auxiliary: it streams through the
 * Harness LLM seam, carries its own deadline, and answers with the closed
 * decision shape from `jev.js`. Any failure — a missing adapter, a provider
 * error, a timeout, prose instead of JSON — makes the caller fall back to the
 * rule engine instead of stalling or misrouting the turn.
 *
 * @module dsh-change-model/judge
 */

import {
  buildJudgeSystemPrompt,
  buildJudgeUserPrompt,
  extractJsonObject,
  validateJudgeDecision,
} from './jev.js'
import { deepFreeze } from './util.js'

/** Source kind recorded on every auxiliary judge message. */
export const JUDGE_SOURCE = 'change-model-jev'

/**
 * Build the model judge.
 *
 * @param {object} deps Harness primitives the judge needs.
 * @param {new () => { push: (chunk: any) => void, finish: any, blocks: () => any[] }} deps.BlockAssembler
 *   the assembly helper exported by `@deepseek-ai/dsh-llm`.
 * @param {(input: any) => any} deps.createUserMessage durable user-message factory.
 * @returns {(ctx: any, input: any) => Promise<{ level: string, confidence: number, reason: string }>} the judge.
 */
export function createModelJudge({ BlockAssembler, createUserMessage }) {
  /**
   * Ask the model which rung one instruction deserves.
   *
   * @param {any} ctx Harness host context exposing `llm`.
   * @param {object} input judge input.
   * @param {string} input.instruction newest human instruction.
   * @param {boolean} input.planActive whether plan mode is active.
   * @param {{ provider?: string, model?: string, reasoningEffort?: string }} input.selection current route.
   * @param {readonly Record<string, string>[]} input.presets declared presets.
   * @param {string} input.strategy deployment strategy text.
   * @param {AbortSignal} [input.signal] caller cancellation.
   * @param {number} input.timeoutMs deadline in milliseconds.
   * @param {number} input.maxTokens output cap.
   * @param {string} [input.modelOverride] model id for the judge itself.
   * @returns {Promise<{ level: string, confidence: number, reason: string }>} the validated decision.
   * @throws {Error} when the call cannot be prepared, fails, or answers invalid JSON.
   */
  return async function judge(ctx, input) {
    const llm = ctx.get?.('llm')
    if (llm === undefined) throw new Error('the llm service is not mounted')
    const provider = input.selection?.provider
    if (provider === undefined) throw new Error('the session reports no provider route to run the judge on')
    const model = input.modelOverride ?? input.selection?.model
    if (model === undefined) throw new Error('the session reports no model to run the judge on')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`Jev judge exceeded ${input.timeoutMs} ms`)), input.timeoutMs)
    const signal = input.signal === undefined ? controller.signal : AbortSignal.any([input.signal, controller.signal])
    try {
      const prepared = await llm.prepareCall(
        { provider, model, maxTokens: input.maxTokens },
        signal,
        (controls, boundModel) => {
          const cheapest = boundModel?.reasoning?.efforts?.[0]?.id
          return cheapest === undefined ? controls : { ...controls, reasoningEffort: cheapest }
        },
      )
      const messages = [
        createUserMessage({
          content: [{
            type: 'text',
            text: buildJudgeUserPrompt({
              instruction: input.instruction,
              planActive: input.planActive,
              selection: input.selection,
            }),
          }],
          source: { kind: JUDGE_SOURCE },
        }),
      ]
      const options = deepFreeze({
        ...prepared.config,
        system: buildJudgeSystemPrompt({ strategy: input.strategy, presets: input.presets }),
        messages,
        signal,
      })
      const assembler = new BlockAssembler()
      for await (const chunk of prepared.stream(options)) {
        assembler.push(chunk)
      }
      signal.throwIfAborted()
      const finish = assembler.finish
      if (finish?.kind === 'error' || finish?.kind === 'aborted') {
        throw new Error(finish.failure?.message ?? 'the judge request did not complete')
      }
      const text = assembler.blocks()
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
      const verdict = validateJudgeDecision(extractJsonObject(text))
      if (!verdict.ok) throw new Error(`${verdict.error}; answer was ${JSON.stringify(String(text).slice(0, 160))}`)
      return verdict.decision
    } finally {
      clearTimeout(timer)
    }
  }
}
