/**
 * Preset declaration, ordering, and selection mapping.
 *
 * A preset is one deployable rung on the model ladder. It may pin a full route
 * (`provider` + `model` + `reasoningEffort`) or declare only a reasoning
 * effort, in which case switching presets keeps the current route and changes
 * only the thinking depth. Nothing here imports the Harness runtime.
 *
 * @module dsh-change-model/presets
 */

import { isRecord } from './util.js'

/** Levels Jev can decide, ordered from cheapest to strongest. */
export const LEVELS = Object.freeze(['low', 'medium', 'high'])

/** Built-in rungs used when the deployment declares no presets. */
export const BUILTIN_PRESETS = Object.freeze([
  Object.freeze({
    id: 'low',
    label: 'low · 日常',
    description: 'Routine work: 改文案、跑测试、格式化、简单查询、机械式重命名。',
    reasoningEffort: 'low',
  }),
  Object.freeze({
    id: 'medium',
    label: 'medium · 标准',
    description: 'Standard work: 常规编码、写文档、一般分析、按既定计划执行。',
    reasoningEffort: 'medium',
  }),
  Object.freeze({
    id: 'high',
    label: 'high · 深推理',
    description: 'Hard work: 疑难排查、根因分析、架构权衡、复杂重构、长链路推理。',
    reasoningEffort: 'high',
  }),
])

/** Keys one preset may declare. */
const PRESET_KEYS = Object.freeze([
  'id',
  'label',
  'description',
  'provider',
  'model',
  'reasoningEffort',
])

/**
 * Rank one level.
 *
 * @param {string} level one of {@link LEVELS}.
 * @returns {number} its position, or 1 for an unknown value.
 */
export function levelRank(level) {
  const rank = LEVELS.indexOf(level)
  return rank < 0 ? 1 : rank
}

/**
 * Clamp one level into an inclusive range.
 *
 * @param {string} level candidate level.
 * @param {string} min lowest accepted level.
 * @param {string} max highest accepted level.
 * @returns {string} the clamped level.
 */
export function clampLevel(level, min, max) {
  const low = levelRank(min)
  const high = levelRank(max)
  const safe = LEVELS.includes(level) ? level : 'medium'
  const rank = levelRank(safe)
  if (high < low) return safe
  if (rank < low) return LEVELS[low]
  if (rank > high) return LEVELS[high]
  return safe
}

/**
 * Read one optional non-empty string field.
 *
 * @param {Record<string, unknown>} record source record.
 * @param {string} key field name.
 * @param {string} where diagnostic location.
 * @returns {string | undefined} the trimmed value, or undefined when absent.
 * @throws {TypeError} when the field is present but not a string.
 */
function optionalString(record, key, where) {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`${where}: \`${key}\` must be a string`)
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Validate and freeze one declared preset.
 *
 * @param {unknown} raw one entry of the deployment's `presets` list.
 * @param {number} index its position, used in diagnostics.
 * @returns {Readonly<Record<string, string>>} the normalized preset.
 * @throws {TypeError} when the entry is malformed or declares no effect.
 */
function normalizePreset(raw, index) {
  const where = `change-model: presets[${index}]`
  if (!isRecord(raw)) throw new TypeError(`${where} must be an object`)
  for (const key of Object.keys(raw)) {
    if (!PRESET_KEYS.includes(key)) {
      throw new TypeError(`${where} has unknown key(s): ${key}. Accepted keys: ${PRESET_KEYS.join(', ')}`)
    }
  }
  const id = optionalString(raw, 'id', where)
  if (id === undefined) throw new TypeError(`${where} needs a non-empty \`id\``)
  if (/\s/u.test(id)) throw new TypeError(`${where}: \`id\` must not contain whitespace`)

  const provider = optionalString(raw, 'provider', where)
  const model = optionalString(raw, 'model', where)
  const reasoningEffort = optionalString(raw, 'reasoningEffort', where)
  const label = optionalString(raw, 'label', where)
  const description = optionalString(raw, 'description', where)

  if ((provider === undefined) !== (model === undefined)) {
    throw new TypeError(`${where} (${id}): declare \`provider\` and \`model\` together, or leave both empty to keep the current route`)
  }
  if (provider === undefined && reasoningEffort === undefined) {
    throw new TypeError(`${where} (${id}) declares no effect: set \`reasoningEffort\`, or \`provider\` and \`model\``)
  }

  return Object.freeze({
    id,
    label: label ?? id,
    ...(description === undefined ? {} : { description }),
    ...(provider === undefined ? {} : { provider, model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  })
}

/**
 * Normalize the deployment's presets, falling back to the built-in ladder.
 *
 * @param {unknown} raw the configured `presets` list.
 * @returns {readonly Record<string, string>[]} frozen presets in rung order.
 * @throws {TypeError} when an entry is malformed, duplicated, or empty.
 */
export function normalizePresets(raw) {
  if (raw === undefined || raw === null) return BUILTIN_PRESETS
  if (!Array.isArray(raw)) throw new TypeError('change-model: `presets` must be a list')
  if (raw.length === 0) return BUILTIN_PRESETS
  const presets = raw.map((entry, index) => normalizePreset(entry, index))
  const seen = new Set()
  for (const preset of presets) {
    if (seen.has(preset.id)) throw new TypeError(`change-model: duplicate preset id "${preset.id}"`)
    seen.add(preset.id)
  }
  return Object.freeze(presets)
}

/**
 * Find one preset by id.
 *
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @param {string} id preset id.
 * @returns {Record<string, string> | undefined} the preset when declared.
 */
export function findPreset(presets, id) {
  return presets.find((preset) => preset.id === id)
}

/**
 * Describe one preset as a single model-facing line.
 *
 * @param {Record<string, string>} preset one preset.
 * @returns {string} id, effect, and description.
 */
export function describePreset(preset) {
  const effect = preset.provider === undefined
    ? `reasoningEffort=${preset.reasoningEffort}`
    : `provider=${preset.provider}, model=${preset.model}${preset.reasoningEffort === undefined ? '' : `, reasoningEffort=${preset.reasoningEffort}`}`
  return `- ${preset.id} (${effect})${preset.description === undefined ? '' : ` — ${preset.description}`}`
}

/**
 * Render the preset catalog for a prompt or a tool result.
 *
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @returns {string} one bullet per preset.
 */
export function describePresets(presets) {
  return presets.map((preset) => describePreset(preset)).join('\n')
}

/**
 * Resolve the preset a Jev level maps onto.
 *
 * An explicit `map` entry wins. Otherwise the level is placed by rung order:
 * `low` is the first preset, `high` the last, and `medium` the middle one.
 *
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @param {string} level Jev level.
 * @param {Record<string, string>} [map] explicit level-to-preset-id mapping.
 * @returns {Record<string, string>} the mapped preset.
 */
export function presetForLevel(presets, level, map = {}) {
  const explicit = map[level]
  if (explicit !== undefined) {
    const found = findPreset(presets, explicit)
    if (found !== undefined) return found
  }
  const index = level === 'low'
    ? 0
    : level === 'high'
      ? presets.length - 1
      : Math.floor((presets.length - 1) / 2)
  return presets[Math.max(0, Math.min(presets.length - 1, index))]
}

/**
 * Resolve the preset used while plan mode is active.
 *
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @param {string} [configured] the deployment's `jev.planPreset` id.
 * @returns {Record<string, string>} the plan-mode preset.
 */
export function planPresetFor(presets, configured) {
  if (configured !== undefined) {
    const found = findPreset(presets, configured)
    if (found !== undefined) return found
  }
  const high = findPreset(presets, 'high')
  return high ?? presets[presets.length - 1]
}

/**
 * Project one preset onto a concrete selection.
 *
 * @param {Record<string, string>} preset one preset.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} current the live selection.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }} the target selection.
 * @throws {Error} when the preset inherits a route but no current route is known.
 */
export function selectionOfPreset(preset, current) {
  const provider = preset.provider ?? current?.provider
  const model = preset.model ?? current?.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new Error(`preset "${preset.id}" inherits the current route, but this session reports no provider/model yet`)
  }
  return {
    provider,
    model,
    ...(preset.reasoningEffort === undefined ? {} : { reasoningEffort: preset.reasoningEffort }),
  }
}

/**
 * Whether two selections route identically, including thinking depth.
 *
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} [left] one selection.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} [right] another selection.
 * @returns {boolean} true when both name the same route and effort.
 */
export function sameSelection(left, right) {
  return left?.provider === right?.provider
    && left?.model === right?.model
    && left?.reasoningEffort === right?.reasoningEffort
}

/**
 * Render one selection for humans and models.
 *
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} [selection] a selection.
 * @returns {string} `provider/model`, effort, and an inheritance note.
 */
export function describeSelection(selection) {
  if (selection?.provider === undefined || selection?.model === undefined) return 'unknown'
  const effort = selection.reasoningEffort === undefined
    ? 'model default effort'
    : `effort=${selection.reasoningEffort}`
  return `${selection.provider}/${selection.model} (${effort})`
}

/**
 * Find the declared preset that a live selection currently matches.
 *
 * A route-only preset matches its route on any effort; an effort-only preset
 * matches on effort alone. The strongest match wins, and the first declared
 * preset wins a tie.
 *
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string }} [selection] live selection.
 * @returns {Record<string, string> | undefined} the matching preset.
 */
export function matchPreset(presets, selection) {
  if (selection?.provider === undefined || selection?.model === undefined) return undefined
  let best
  let bestScore = 0
  for (const preset of presets) {
    if (preset.provider !== undefined && (preset.provider !== selection.provider || preset.model !== selection.model)) continue
    if (preset.reasoningEffort !== undefined && preset.reasoningEffort !== selection.reasoningEffort) continue
    const score = (preset.provider === undefined ? 1 : 2) + (preset.reasoningEffort === undefined ? 0 : 1)
    if (score > bestScore) {
      best = preset
      bestScore = score
    }
  }
  return best
}

/**
 * Common effort aliases, so a deployment can name a depth the model does not
 * advertise without losing the intent.
 */
const EFFORT_ALIASES = Object.freeze({
  off: 'low',
  none: 'low',
  disabled: 'low',
  minimal: 'low',
  min: 'low',
  low: 'low',
  medium: 'medium',
  mid: 'medium',
  default: 'medium',
  normal: 'medium',
  high: 'high',
  max: 'high',
  maximum: 'high',
  highest: 'high',
  xhigh: 'high',
})

/**
 * Position of one advertised effort on the shared depth ladder. Unknown ids are
 * treated as a standard middle rung; `off` ranks below every thinking rung.
 */
const EFFORT_DEPTH = Object.freeze({
  off: 0,
  none: 0,
  disabled: 0,
  minimal: 1,
  min: 1,
  low: 1,
  medium: 2,
  mid: 2,
  default: 2,
  normal: 2,
  high: 3,
  max: 4,
  maximum: 4,
  highest: 4,
  xhigh: 4,
})

/**
 * Read the depth of one advertised effort id.
 *
 * @param {string} id effort id.
 * @returns {number} 0 for a disabled effort, up to 4 for the strongest.
 */
function effortDepth(id) {
  return EFFORT_DEPTH[String(id).toLowerCase()] ?? 2
}

/**
 * Choose the reasoning effort a model actually advertises for one desired level.
 *
 * A preset naming an advertised effort always gets it verbatim. Otherwise the
 * desired level is mapped across the advertised thinking ladder (ignoring
 * `off`-style rungs, which a level never means): `low` takes the cheapest
 * thinking rung, `high` the strongest, and `medium` the middle one. An unknown
 * name — `ultra`, for example — is treated as the strongest rung, because it
 * means "as deep as this model goes".
 *
 * @param {{ reasoning?: { efforts?: { id: string }[], defaultEffort?: string } }} [modelInfo] resolved model metadata.
 * @param {string} desired the effort named by the preset.
 * @returns {string | undefined} an advertised effort, or undefined to clear it.
 */
export function effortForModel(modelInfo, desired) {
  const efforts = (modelInfo?.reasoning?.efforts ?? []).map((effort) => effort.id)
  if (efforts.length === 0) return undefined
  if (efforts.includes(desired)) return desired
  const thinking = efforts.filter((id) => effortDepth(id) > 0)
  const ladder = [...(thinking.length > 0 ? thinking : efforts)]
    .map((id, index) => ({ id, index, depth: effortDepth(id) }))
    .sort((left, right) => left.depth - right.depth || left.index - right.index)
    .map((entry) => entry.id)
  const alias = EFFORT_ALIASES[String(desired).toLowerCase()] ?? 'high'
  const rank = levelRank(alias)
  const index = rank === 0 ? 0 : rank === 2 ? ladder.length - 1 : Math.floor((ladder.length - 1) / 2)
  return ladder[index] ?? modelInfo?.reasoning?.defaultEffort
}

/**
 * Validate a level-to-preset mapping against the declared presets.
 *
 * @param {unknown} raw configured `jev.map`.
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @returns {Record<string, string>} the accepted mapping (frozen).
 * @throws {TypeError} when a key or target is unknown.
 */
export function normalizeLevelMap(raw, presets) {
  if (raw === undefined || raw === null) return Object.freeze({})
  if (!isRecord(raw)) throw new TypeError('change-model: `jev.map` must be an object of level → preset id')
  const accepted = {}
  for (const [level, id] of Object.entries(raw)) {
    if (!LEVELS.includes(level)) throw new TypeError(`change-model: \`jev.map\` has unknown level "${level}"`)
    if (typeof id !== 'string' || findPreset(presets, id.trim()) === undefined) {
      throw new TypeError(`change-model: \`jev.map.${level}\` names unknown preset ${JSON.stringify(id)}`)
    }
    accepted[level] = id.trim()
  }
  return Object.freeze(accepted)
}
