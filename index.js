/**
 * dsh-change-model — let the Agent move itself between model presets and
 * thinking depths, automatically or on purpose.
 *
 * Three independent surfaces share one routing engine:
 *
 * - **Jev (automatic shifting)** reads the newest instruction once per turn and
 *   picks a rung. It runs on typed, validated decisions and never blocks a turn:
 *   a failed judge falls back to the deterministic rule engine.
 * - **Free routing tools** (`set_model`, `list_models`) let the model name any
 *   provider, model, and reasoning effort this deployment offers.
 * - **Preset tools** (`switch_preset`, `list_presets`) restrict switching to the
 *   rungs the deployment declared. A preset may pin a full route or only a
 *   thinking depth; an effort-only preset keeps the current model.
 *
 * A deployment that declares no presets gets the built-in `low`/`medium`/`high`
 * ladder, so the plugin is useful with no configuration at all.
 *
 * @module dsh-change-model
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'

import { resolveConfig } from './lib/config.js'
import { createEngine } from './lib/engine.js'
import { buildConfigSchema } from './lib/schema.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'change-model'

/** Services this plugin cannot work without. */
export const inject = ['tools', 'systemPrompt', 'llm']

/** Loader-facing configuration schema: documentation, defaults, and settings UI. */
export const Config = buildConfigSchema(z)

/**
 * Mount the plugin.
 *
 * @param {any} ctx Harness host context.
 * @param {unknown} config the row's validated config.
 * @returns {void}
 * @throws {Error} when the configuration is invalid.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) {
    ctx.logger?.info?.('[change-model] disabled by configuration; no routing surfaces are registered')
    return
  }
  const engine = createEngine(ctx, resolved, {
    defineTool,
    createUserMessage,
    BlockAssembler,
  })
  engine.install()
  const surfaces = [
    resolved.jev.enabled ? `jev:${resolved.jev.strategy}` : 'jev:off',
    resolved.modelTools.enabled ? 'model-tools' : 'model-tools:off',
    resolved.presetTools.enabled ? 'preset-tools' : 'preset-tools:off',
  ].join(', ')
  ctx.logger?.info?.(`[change-model] active (${surfaces}); presets: ${resolved.presets.map((preset) => preset.id).join(', ')}`)
}
