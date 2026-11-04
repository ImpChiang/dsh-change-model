/**
 * Small pure helpers shared by the dsh-change-model modules.
 *
 * This module imports nothing: it stays usable in plain Node, which keeps the
 * plugin's decision and formatting logic testable without the Harness runtime.
 *
 * @module dsh-change-model/util
 */

/**
 * Render one thrown value as a single-line message.
 *
 * @param {unknown} error thrown value, usually an `Error`.
 * @returns {string} a non-empty message without trailing whitespace.
 */
export function errorMessage(error) {
  if (error instanceof Error) return error.message.trim() || error.name
  if (typeof error === 'string') return error.trim()
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * Collapse whitespace and cut a string to a hard length bound.
 *
 * @param {string} text source text.
 * @param {number} max maximum returned characters.
 * @returns {string} a single-line excerpt, with an ellipsis when truncated.
 */
export function oneLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/**
 * Join the text blocks of one message or content array.
 *
 * @param {unknown} message a durable message, a content array, or anything else.
 * @returns {string} the concatenated text blocks, or an empty string.
 */
export function textOfMessage(message) {
  const content = Array.isArray(message) ? message : message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Whether one durable message is an instruction typed by the human user.
 *
 * Plugin snapshots, notices, steering results, and tool traffic all use the
 * user role too, so the source kind — not the role — decides.
 *
 * @param {any} message a durable session message.
 * @returns {boolean} true for a human-authored user message.
 */
export function isHumanUserMessage(message) {
  if (message === null || typeof message !== 'object') return false
  if (message.role !== 'user') return false
  const source = message.source
  if (source === null || typeof source !== 'object') return false
  return source.kind === 'user'
}

/**
 * Whether one agent is a runtime root rather than a child of another agent.
 *
 * @param {any} ctx Harness host context.
 * @param {any} agent live agent.
 * @returns {boolean} true when the registry lists the agent among its roots.
 */
export function isRootAgent(ctx, agent) {
  const agents = ctx.get?.('agents')
  if (agents === undefined || typeof agents.roots !== 'function') return true
  try {
    return agents.roots().some((candidate) => candidate?.id === agent?.id)
  } catch {
    return true
  }
}

/**
 * Test one value against a closed set of string literals.
 *
 * @param {unknown} value candidate value.
 * @param {readonly string[]} allowed accepted literals.
 * @returns {boolean} true when the value is one of the literals.
 */
export function isOneOf(value, allowed) {
  return typeof value === 'string' && allowed.includes(value)
}

/**
 * Test for a plain record (not null, not an array, not a class instance).
 *
 * @param {unknown} value candidate value.
 * @returns {value is Record<string, unknown>} true for a plain record.
 */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Recursively freeze a JSON-shaped value.
 *
 * The Harness loop hands built requests to adapters deeply frozen, and an
 * auxiliary judge call follows the same convention. Only plain objects and
 * arrays are walked: foreign objects such as an `AbortSignal` keep their own
 * semantics and are left untouched.
 *
 * @template T
 * @param {T} value the value to freeze.
 * @returns {T} the same value, frozen in place.
 */
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}
