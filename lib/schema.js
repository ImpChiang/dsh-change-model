/**
 * Loader-facing configuration schema.
 *
 * The schema is built from the schemastery instance the Harness ships, passed in
 * by the entry module. Keeping it in its own module lets the schema be validated
 * against the real schemastery build outside the Harness process, and lets the
 * runtime's own stricter pass in `config.js` own every default that matters.
 *
 * @module dsh-change-model/schema
 */

import { DEFAULT_JUDGE_MAX_TOKENS, DEFAULT_JUDGE_TIMEOUT_MS, DEFAULT_STRATEGY } from './config.js'

/** Closed set of Jev levels, as a schemastery union. */
function level(z) {
  return z.union([z.const('low'), z.const('medium'), z.const('high')])
}

/**
 * Build the row schema.
 *
 * @param {any} z the `@deepseek-ai/schemastery` default export.
 * @returns {any} the schemastery object schema.
 */
export function buildConfigSchema(z) {
  return z.object({
    enabled: z.boolean()
      .default(true)
      .description('Master switch. When false the plugin registers no tools, no automatic shifting, and no runtime context.'),
    presets: z.array(z.object({
      id: z.string().required().description('Stable id the switch_preset tool accepts, for example fast or deep.'),
      label: z.string().description('Short display label for this rung.'),
      description: z.string().role('textarea').description('What this rung is for. Shown to the model in the preset catalog.'),
      provider: z.string().description('Provider route to pin. Leave empty together with model to keep the current route.'),
      model: z.string().description('Model id to pin. Must be supplied together with provider.'),
      reasoningEffort: z.string().description('Thinking depth to pin, such as low, medium, high, or max.'),
    }))
      .default([])
      .description('Deployment-declared rungs, cheapest first. Empty uses the built-in low/medium/high effort ladder.'),
    strategy: z.string()
      .role('textarea')
      .default(DEFAULT_STRATEGY)
      .description('One guidance text. It is shown to the Agent in the policy section and given to the Jev judge as its selection rule.'),
    jev: z.object({
      enabled: z.boolean().default(true).description('Automatic shifting. Independent of the two tool surfaces.'),
      strategy: z.union([z.const('rules'), z.const('llm')])
        .default('rules')
        .description('How Jev judges the turn: a zero-cost deterministic rule engine, or one small model call on the session route.'),
      defaultLevel: level(z)
        .default('medium')
        .description('Rung used when the instruction carries no decisive signal.'),
      minLevel: level(z)
        .default('low')
        .description('Lowest rung Jev may choose.'),
      maxLevel: level(z)
        .default('high')
        .description('Highest rung Jev may choose.'),
      map: z.dict(z.string())
        .default({})
        .description('Explicit level to preset-id mapping, for example { high: deep }. Omitted levels map by rung order.'),
      planPreset: z.string()
        .description('Preset used while plan mode is active. Empty picks high when declared, otherwise the strongest rung.'),
      includeSubagents: z.boolean()
        .default(false)
        .description('Also shift delegated subagent sessions. Disabled keeps their configured model.'),
      judge: z.object({
        model: z.string().description('Model id the model judge runs on. Empty reuses the session model.'),
        timeoutMs: z.number().step(1).min(1_000).max(120_000).default(DEFAULT_JUDGE_TIMEOUT_MS)
          .description('Deadline for one judge call; a timeout falls back to the rule engine.'),
        maxTokens: z.number().step(1).min(16).max(2_048).default(DEFAULT_JUDGE_MAX_TOKENS)
          .description('Output cap for one judge call.'),
      }).description('Model-judge execution policy, used only when jev.strategy is llm.'),
    }).description('Automatic shifting between rungs.'),
    modelTools: z.object({
      enabled: z.boolean()
        .default(true)
        .description('Expose set_model and list_models so the Agent can choose any route this deployment offers.'),
    }).description('Free routing tool surface.'),
    presetTools: z.object({
      enabled: z.boolean()
        .default(true)
        .description('Expose switch_preset and list_presets so the Agent stays inside the declared rungs.'),
    }).description('Preset tool surface.'),
    context: z.object({
      section: z.boolean()
        .default(true)
        .description('Add the model-routing policy section (strategy plus rung catalog) to the system prompt.'),
      status: z.boolean()
        .default(true)
        .description('Append a durable runtime-context snapshot whenever the route, the rung, or plan mode changes.'),
    }).description('Runtime-context surfaces.'),
    selector: z.object({
      enabled: z.boolean()
        .default(true)
        .description('Show two model dropdowns in the composer tool row so the user picks this session\'s planning and execution presets.'),
      plannerPreset: z.string()
        .description('Preset id the planner dropdown starts on. Omit to follow jev.planPreset.'),
      coderPreset: z.string()
        .description('Preset id the execution dropdown starts on. Omit to follow jev.map.'),
    }).description('Composer stage selector (needs at least two declared presets).'),
  })
}
