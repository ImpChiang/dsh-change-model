/**
 * Configuration resolution for the dsh-change-model plugin.
 *
 * The Loader validates a row's `config` against the schemastery schema first;
 * this module is the runtime's own stricter pass. It owns every default, rejects
 * unknown keys with an actionable message, and freezes the result so the engine
 * never observes a half-validated value. It imports no Harness package.
 *
 * @module dsh-change-model/config
 */

import { LEVELS, findPreset, normalizeLevelMap, normalizePresets } from './presets.js'
import { isOneOf, isRecord } from './util.js'

/** The guidance both the Agent and Jev follow when they pick a rung. */
export const DEFAULT_STRATEGY = [
  'Choose the cheapest rung that can finish the task well, and escalate before starting when the instruction hides uncertainty.',
  '- low: routine edits, copy tweaks, translation, formatting, running tests, mechanical renames.',
  '- medium: ordinary implementation, documentation, review of a known plan, and routine analysis.',
  '- high: hard debugging, root causes, architecture trade-offs, risky refactors, and long reasoning chains.',
  'Stay on the current rung when the task is mechanical; moving down a rung is as valid as moving up.',
].join('\n')

/** The largest accepted judge timeout, in milliseconds. */
export const MAX_JUDGE_TIMEOUT_MS = 120_000
/** Default judge timeout. */
export const DEFAULT_JUDGE_TIMEOUT_MS = 8_000
/** Default judge output cap. */
export const DEFAULT_JUDGE_MAX_TOKENS = 96

const TOP_KEYS = Object.freeze([
  'enabled',
  'presets',
  'strategy',
  'jev',
  'modelTools',
  'presetTools',
  'context',
  'selector',
])
const JEV_KEYS = Object.freeze([
  'enabled',
  'strategy',
  'defaultLevel',
  'minLevel',
  'maxLevel',
  'map',
  'planPreset',
  'includeSubagents',
  'judge',
])
const JUDGE_KEYS = Object.freeze(['model', 'timeoutMs', 'maxTokens'])
const MODEL_TOOL_KEYS = Object.freeze(['enabled'])
const PRESET_TOOL_KEYS = Object.freeze(['enabled'])
const CONTEXT_KEYS = Object.freeze(['section', 'status'])
const SELECTOR_KEYS = Object.freeze(['enabled', 'plannerPreset', 'coderPreset'])

/**
 * Reject keys a record does not accept.
 *
 * @param {Record<string, unknown>} record source record.
 * @param {readonly string[]} accepted accepted keys.
 * @param {string} where diagnostic location.
 * @returns {void}
 */
function rejectUnknown(record, accepted, where) {
  const unknown = Object.keys(record).filter((key) => !accepted.includes(key))
  if (unknown.length > 0) {
    throw new TypeError(`${where} has unknown key(s): ${unknown.join(', ')}. Accepted keys: ${accepted.join(', ')}`)
  }
}

/**
 * Read one boolean field with a default.
 *
 * @param {Record<string, unknown>} record source record.
 * @param {string} key field name.
 * @param {boolean} fallback value when the key is absent.
 * @param {string} where diagnostic location.
 * @returns {boolean} the boolean value.
 */
function readBoolean(record, key, fallback, where) {
  const value = record[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`${where}: \`${key}\` must be a boolean`)
  return value
}

/**
 * Read one optional non-empty string field.
 *
 * @param {Record<string, unknown>} record source record.
 * @param {string} key field name.
 * @param {string} where diagnostic location.
 * @returns {string | undefined} the trimmed value, or undefined when absent.
 */
function readString(record, key, where) {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`${where}: \`${key}\` must be a string`)
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Read one integer field with a default and an inclusive bound.
 *
 * @param {Record<string, unknown>} record source record.
 * @param {string} key field name.
 * @param {number} fallback value when the key is absent.
 * @param {number} min lowest accepted value.
 * @param {number} max highest accepted value.
 * @param {string} where diagnostic location.
 * @returns {number} the integer value.
 */
function readInteger(record, key, fallback, min, max, where) {
  const value = record[key]
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${where}: \`${key}\` must be an integer between ${min} and ${max}`)
  }
  return value
}

/**
 * Read one nested record with a default.
 *
 * @param {Record<string, unknown>} record source record.
 * @param {string} key field name.
 * @param {readonly string[]} accepted accepted child keys.
 * @param {string} where diagnostic location.
 * @returns {Record<string, unknown>} the child record (possibly empty).
 */
function readRecord(record, key, accepted, where) {
  const value = record[key]
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new TypeError(`${where}: \`${key}\` must be an object`)
  rejectUnknown(value, accepted, `${where}.${key}`)
  return value
}

/**
 * Resolve the deployment's Jev settings.
 *
 * @param {Record<string, unknown>} raw the `jev` record.
 * @param {readonly Record<string, string>[]} presets declared presets.
 * @returns {Record<string, unknown>} the frozen Jev settings.
 */
function resolveJev(raw, presets) {
  const where = 'change-model: config.jev'
  const strategy = raw.strategy ?? 'rules'
  if (!isOneOf(strategy, ['rules', 'llm'])) {
    throw new TypeError(`${where}: \`strategy\` must be "rules" or "llm"`)
  }
  const defaultLevel = raw.defaultLevel ?? 'medium'
  if (!isOneOf(defaultLevel, LEVELS)) {
    throw new TypeError(`${where}: \`defaultLevel\` must be one of ${LEVELS.join(', ')}`)
  }
  const minLevel = raw.minLevel ?? 'low'
  const maxLevel = raw.maxLevel ?? 'high'
  if (!isOneOf(minLevel, LEVELS) || !isOneOf(maxLevel, LEVELS)) {
    throw new TypeError(`${where}: \`minLevel\` and \`maxLevel\` must be one of ${LEVELS.join(', ')}`)
  }
  const map = normalizeLevelMap(raw.map, presets)
  const planPreset = readString(raw, 'planPreset', where)
  if (planPreset !== undefined && findPreset(presets, planPreset) === undefined) {
    throw new TypeError(`${where}: \`planPreset\` names unknown preset "${planPreset}"`)
  }
  const judgeRecord = readRecord(raw, 'judge', JUDGE_KEYS, where)
  const judgeModel = readString(judgeRecord, 'model', `${where}.judge`)
  const judge = Object.freeze({
    ...(judgeModel === undefined ? {} : { model: judgeModel }),
    timeoutMs: readInteger(judgeRecord, 'timeoutMs', DEFAULT_JUDGE_TIMEOUT_MS, 1_000, MAX_JUDGE_TIMEOUT_MS, `${where}.judge`),
    maxTokens: readInteger(judgeRecord, 'maxTokens', DEFAULT_JUDGE_MAX_TOKENS, 16, 2_048, `${where}.judge`),
  })
  return Object.freeze({
    enabled: readBoolean(raw, 'enabled', true, where),
    strategy,
    defaultLevel,
    minLevel,
    maxLevel,
    map,
    ...(planPreset === undefined ? {} : { planPreset }),
    includeSubagents: readBoolean(raw, 'includeSubagents', false, where),
    judge,
  })
}

/**
 * Validate and normalize one plugin row's configuration.
 *
 * @param {unknown} raw the row's `config`.
 * @returns {Readonly<Record<string, any>>} the frozen effective configuration.
 * @throws {TypeError} when a field is unknown or out of range.
 */
export function resolveConfig(raw) {
  const record = raw === undefined || raw === null ? {} : raw
  if (!isRecord(record)) throw new TypeError('change-model: config must be an object')
  rejectUnknown(record, TOP_KEYS, 'change-model: config')

  const presets = normalizePresets(record.presets)
  const strategy = record.strategy === undefined ? DEFAULT_STRATEGY : record.strategy
  if (typeof strategy !== 'string' || strategy.trim() === '') {
    throw new TypeError('change-model: `strategy` must be a non-empty string')
  }

  const jevRecord = readRecord(record, 'jev', JEV_KEYS, 'change-model: config')
  const jev = resolveJev(jevRecord, presets)
  const modelTools = Object.freeze({
    enabled: readBoolean(
      readRecord(record, 'modelTools', MODEL_TOOL_KEYS, 'change-model: config'),
      'enabled',
      true,
      'change-model: config.modelTools',
    ),
  })
  const presetTools = Object.freeze({
    enabled: readBoolean(
      readRecord(record, 'presetTools', PRESET_TOOL_KEYS, 'change-model: config'),
      'enabled',
      true,
      'change-model: config.presetTools',
    ),
  })
  const contextRecord = readRecord(record, 'context', CONTEXT_KEYS, 'change-model: config')
  const context = Object.freeze({
    section: readBoolean(contextRecord, 'section', true, 'change-model: config.context'),
    status: readBoolean(contextRecord, 'status', true, 'change-model: config.context'),
  })

  // The selector is the UI half: two dropdowns that pick this session's
  // planning and execution presets. It needs at least two presets to be
  // meaningful, so it stays off unless the deployment declared a ladder.
  const selectorRecord = readRecord(record, 'selector', SELECTOR_KEYS, 'change-model: config')
  const selectorPlanner = readString(selectorRecord, 'plannerPreset', 'change-model: config.selector')
  const selectorCoder = readString(selectorRecord, 'coderPreset', 'change-model: config.selector')
  for (const [field, value] of [['plannerPreset', selectorPlanner], ['coderPreset', selectorCoder]]) {
    if (value !== undefined && findPreset(presets, value) === undefined) {
      throw new TypeError(`change-model: config.selector \`${field}\` names unknown preset "${value}"`)
    }
  }
  const selector = Object.freeze({
    enabled: readBoolean(selectorRecord, 'enabled', presets.length > 1, 'change-model: config.selector'),
    ...(selectorPlanner === undefined ? {} : { plannerPreset: selectorPlanner }),
    ...(selectorCoder === undefined ? {} : { coderPreset: selectorCoder }),
  })

  return Object.freeze({
    enabled: readBoolean(record, 'enabled', true, 'change-model: config'),
    presets,
    strategy: strategy.trim(),
    jev,
    modelTools,
    presetTools,
    context,
    selector,
  })
}
