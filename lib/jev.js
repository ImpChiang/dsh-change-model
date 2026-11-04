/**
 * Jev — the typed routing decision kernel.
 *
 * Jev reads the newest human instruction once per turn and answers one
 * question: which rung of the model ladder does this task deserve? The
 * deterministic rule engine is the default judge; the optional model judge
 * reuses the deployment's own route and must answer with the same closed,
 * validated decision shape. Every decision is checked before it can move a
 * session, so a malformed judgement degrades to rules instead of a bad switch.
 *
 * Nothing here imports the Harness runtime.
 *
 * @module dsh-change-model/jev
 */

import { LEVELS, describePresets, levelRank } from './presets.js'
import { isRecord, oneLine } from './util.js'

/**
 * Hard-trigger phrases: an instruction containing one of these is asking for
 * investigation or design work regardless of its other wording.
 */
const STRONG_HIGH = Object.freeze([
  ['根因', 3, '根因'],
  ['疑难', 3, '疑难'],
  ['排查', 3, '排查'],
  ['调试', 2, '调试'],
  ['重构', 2, '重构'],
  ['竞态', 3, '竞态'],
  ['死锁', 3, '死锁'],
  ['性能瓶颈', 3, '性能瓶颈'],
  ['架构', 2, '架构'],
  ['权衡', 2, '权衡'],
  ['深度思考', 3, '深度思考'],
  ['仔细想想', 3, '仔细想想'],
  ['多花点时间', 2, '多花点时间'],
  ['root cause', 3, 'root cause'],
  ['debug', 2, 'debug'],
  ['refactor', 2, 'refactor'],
  ['architecture', 2, 'architecture'],
  ['trade-off', 2, 'trade-off'],
  ['tradeoff', 2, 'tradeoff'],
  ['race condition', 3, 'race condition'],
  ['deadlock', 3, 'deadlock'],
  ['memory leak', 3, 'memory leak'],
  ['postmortem', 3, 'postmortem'],
  ['think hard', 3, 'think hard'],
  ['deep dive', 2, 'deep dive'],
])

/** Soft signals that suggest reasoning-heavy work. */
const SOFT_HIGH = Object.freeze([
  ['为什么', 1, '为什么'],
  ['崩溃', 2, '崩溃'],
  ['报错', 2, '报错'],
  ['异常', 1, '异常'],
  ['失败', 1, '失败'],
  ['复杂', 2, '复杂'],
  ['深入', 1, '深入'],
  ['分析', 1, '分析'],
  ['评审', 2, '评审'],
  ['审计', 2, '审计'],
  ['优化', 1, '优化'],
  ['证明', 2, '证明'],
  ['推导', 2, '推导'],
  ['设计', 1, '设计'],
  ['方案', 1, '方案'],
  ['严谨', 2, '严谨'],
  ['兼容', 1, '兼容'],
  ['变慢', 2, '变慢'],
  ['很慢', 2, '很慢'],
  ['why does', 1, 'why does'],
  ['why is', 1, 'why is'],
  ['investigate', 2, 'investigate'],
  ['analyze', 1, 'analyze'],
  ['analyse', 1, 'analyse'],
  ['performance', 2, 'performance'],
  ['optimize', 1, 'optimize'],
  ['optimise', 1, 'optimise'],
  ['benchmark', 2, 'benchmark'],
  ['regression', 2, 'regression'],
  ['concurrency', 2, 'concurrency'],
  ['audit', 2, 'audit'],
  ['review', 1, 'review'],
  ['bottleneck', 2, 'bottleneck'],
  ['step by step', 2, 'step by step'],
])

/** Signals that suggest routine, low-depth work. */
const SOFT_LOW = Object.freeze([
  ['改文案', 3, '改文案'],
  ['润色', 3, '润色'],
  ['翻译', 2, '翻译'],
  ['排版', 2, '排版'],
  ['格式', 1, '格式'],
  ['重命名', 3, '重命名'],
  ['拼写', 2, '拼写'],
  ['错别字', 3, '错别字'],
  ['跑测试', 3, '跑测试'],
  ['跑一下测试', 3, '跑一下测试'],
  ['跑一遍测试', 3, '跑一遍测试'],
  ['运行测试', 3, '运行测试'],
  ['执行测试', 2, '执行测试'],
  ['单测', 2, '单测'],
  ['改个名字', 3, '改个名字'],
  ['加个日志', 2, '加个日志'],
  ['小改', 2, '小改'],
  ['微调', 2, '微调'],
  ['简单', 2, '简单'],
  ['快速', 1, '快速'],
  ['一句话', 3, '一句话'],
  ['简要', 2, '简要'],
  ['直接改', 2, '直接改'],
  ['不用展开', 3, '不用展开'],
  ['简短回答', 3, '简短回答'],
  ['reword', 3, 'reword'],
  ['translate', 2, 'translate'],
  ['format', 1, 'format'],
  ['lint', 2, 'lint'],
  ['rename', 3, 'rename'],
  ['typo', 2, 'typo'],
  ['run tests', 3, 'run tests'],
  ['run the tests', 3, 'run the tests'],
  ['run test', 3, 'run test'],
  ['one-liner', 3, 'one-liner'],
  ['keep it short', 3, 'keep it short'],
  ['quick answer', 3, 'quick answer'],
  ['small change', 2, 'small change'],
  ['tweak', 2, 'tweak'],
])

/** Long instructions carry more context and usually ask for more thinking. */
const LONG_INSTRUCTION = 600
/** Very long instructions are almost always investigations. */
const VERY_LONG_INSTRUCTION = 1400
/** Short instructions are usually a single mechanical step. */
const SHORT_INSTRUCTION = 60

/**
 * Match one needle against the instruction.
 *
 * ASCII needles use a token boundary so `format` does not fire inside
 * `formatter`; CJK needles match as substrings.
 *
 * @param {string} text lowercased instruction.
 * @param {string} needle one lexicon entry.
 * @returns {boolean} whether the needle occurs as a token.
 */
function matches(text, needle) {
  if (!/^[\x20-\x7e]+$/u.test(needle)) return text.includes(needle)
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'u').test(text)
}

/**
 * Detect instruction shapes that imply deep work, plus the one shape that hints
 * at routine work.
 *
 * The short-instruction hint is returned separately: it is only evidence when
 * nothing else already indicates depth, so "debug this stack trace" stays deep
 * despite being a short sentence.
 *
 * @param {string} text the instruction.
 * @returns {{ high: number, short: number, signals: string[] }} structural weights and labels.
 */
function shapeSignals(text) {
  let high = 0
  let short = 0
  const signals = []
  if (text.includes('```')) {
    high += 2
    signals.push('shape:code-block')
  }
  if (/traceback \(most recent call last\)/iu.test(text)
    || /(?:^|\n)\s*at\s+[\w$.<>]+\s*\(/u.test(text)
    || /(?:^|\n)\s*[A-Za-z_$][\w$]*\s*(?:Error|Exception):/u.test(text)
    || /file:\/\/\S+:\d+/u.test(text)) {
    high += 3
    signals.push('shape:stack-trace')
  }
  if (text.length >= VERY_LONG_INSTRUCTION) {
    high += 2
    signals.push('shape:very-long')
  } else if (text.length >= LONG_INSTRUCTION) {
    high += 1
    signals.push('shape:long')
  } else if (text.length > 0 && text.length <= SHORT_INSTRUCTION) {
    short = 1
    signals.push('shape:short')
  }
  return { high, short, signals }
}

/**
 * Score one instruction against the lexicons.
 *
 * @param {string} instruction the newest human instruction.
 * @returns {{ high: number, low: number, signals: string[] }} weighted signal totals.
 */
export function analyzeInstruction(instruction) {
  const text = String(instruction ?? '')
  const lower = text.toLowerCase()
  let high = 0
  let low = 0
  const signals = []
  const collect = (table, sign) => {
    for (const [needle, weight, label] of table) {
      if (!matches(lower, needle)) continue
      if (sign > 0) high += weight
      else low += weight
      signals.push(`${sign > 0 ? 'high' : 'low'}:${label}`)
    }
  }
  collect(STRONG_HIGH, 1)
  collect(SOFT_HIGH, 1)
  collect(SOFT_LOW, -1)
  const shape = shapeSignals(text)
  high += shape.high
  // A short instruction only counts as routine evidence when nothing else
  // already indicates depth; otherwise "debug this" would be dragged back down.
  const shortCounts = shape.high === 0 && high === 0 && shape.short > 0
  if (shortCounts) low += shape.short
  signals.push(...shape.signals.filter((signal) => shortCounts || signal !== 'shape:short'))
  return { high, low, signals }
}

/**
 * Build one rule-based decision.
 *
 * @param {string} instruction the newest human instruction.
 * @param {{ planActive?: boolean, defaultLevel?: string }} [options] deployment guardrails.
 * @returns {{ level: string, confidence: number, source: string, reason: string, signals: string[] }} the decision.
 */
export function classifyInstruction(instruction, options = {}) {
  if (options.planActive === true) {
    return {
      level: 'high',
      confidence: 0.9,
      source: 'plan',
      reason: 'plan mode is active, so the session plans before it acts',
      signals: ['plan:active'],
    }
  }
  const text = String(instruction ?? '').trim()
  if (text === '') {
    return {
      level: options.defaultLevel ?? 'medium',
      confidence: 0.3,
      source: 'default',
      reason: 'no instruction text is available for this turn',
      signals: [],
    }
  }
  const { high, low, signals } = analyzeInstruction(text)
  const score = high - low
  const level = score >= 2 ? 'high' : score <= -2 ? 'low' : 'medium'
  const confidence = Math.min(0.95, 0.55 + Math.abs(score) * 0.06)
  const leading = signals.slice(0, 6)
  const reason = leading.length === 0
    ? 'no decisive task signal; keeping the standard rung'
    : `score ${score > 0 ? '+' : ''}${score} from ${leading.join(', ')}`
  return { level, confidence, source: 'rules', reason, signals: leading }
}

/**
 * Validate one decision produced by the model judge.
 *
 * The judge answers in free text, so its answer is untrusted input: only a
 * closed level, a finite confidence, and a bounded reason may pass.
 *
 * @param {unknown} raw parsed judge output.
 * @returns {{ ok: true, decision: { level: string, confidence: number, reason: string } } | { ok: false, error: string }} the verdict.
 */
export function validateJudgeDecision(raw) {
  if (!isRecord(raw)) return { ok: false, error: 'judge output is not a JSON object' }
  const level = typeof raw.level === 'string' ? raw.level.trim().toLowerCase() : undefined
  if (level === undefined || !LEVELS.includes(level)) {
    return { ok: false, error: `judge level must be one of ${LEVELS.join('|')}, got ${JSON.stringify(raw.level)}` }
  }
  const rawConfidence = typeof raw.confidence === 'number' ? raw.confidence : Number.NaN
  const confidence = Number.isFinite(rawConfidence) ? Math.min(1, Math.max(0, rawConfidence)) : 0.6
  const reason = typeof raw.reason === 'string' ? oneLine(raw.reason, 200) : 'judged by the model'
  return { ok: true, decision: { level, confidence, reason } }
}

/**
 * Extract the first balanced JSON object from one text answer.
 *
 * Models wrap JSON in prose or fences often enough that the caller cannot
 * assume a clean body; bracketed string literals are skipped so `{` inside a
 * reason cannot unbalance the scan.
 *
 * @param {string} text judge answer.
 * @returns {unknown} the parsed object, or undefined when none parses.
 */
export function extractJsonObject(text) {
  const source = String(text ?? '')
  for (let start = source.indexOf('{'); start >= 0; start = source.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < source.length; index += 1) {
      const char = source[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') inString = true
      else if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth !== 0) continue
        try {
          return JSON.parse(source.slice(start, index + 1))
        } catch {
          break
        }
      }
    }
  }
  return undefined
}

/**
 * Render the model judge's system prompt.
 *
 * The deployment strategy is the single text that also guides the Agent, so
 * both sides rank the rungs the same way.
 *
 * @param {{ strategy: string, presets: readonly Record<string, string>[] }} input deployment guidance and rungs.
 * @returns {string} the judge system prompt.
 */
export function buildJudgeSystemPrompt(input) {
  return [
    'You are Jev, the routing judge for a coding agent that can move between model presets and thinking depths.',
    'Read one user instruction and decide which rung the turn deserves. Judge the task, not the user.',
    'Answer with JSON only, no prose and no code fences:',
    '{"level":"low|medium|high","confidence":0.0-1.0,"reason":"one short sentence"}',
    '',
    'Rungs, cheapest first:',
    describePresets(input.presets),
    '',
    'Deployment strategy for choosing a rung:',
    input.strategy.trim(),
  ].join('\n')
}

/**
 * Render the model judge's user message.
 *
 * @param {{ instruction: string, planActive: boolean, selection?: { provider?: string, model?: string, reasoningEffort?: string }, previousLevel?: string }} input turn facts.
 * @returns {string} the judge user message.
 */
export function buildJudgeUserPrompt(input) {
  const lines = [
    `Plan mode: ${input.planActive ? 'active — the turn designs before it acts' : 'inactive'}`,
    `Current route: ${input.selection?.provider ?? 'unknown'}/${input.selection?.model ?? 'unknown'}`
      + (input.selection?.reasoningEffort === undefined ? '' : `, effort ${input.selection.reasoningEffort}`),
    `Previous rung this turn: ${input.previousLevel ?? 'none'}`,
    '',
    'Instruction:',
    '<<<',
    oneLine(input.instruction, 4000),
    '>>>',
  ]
  return lines.join('\n')
}

/**
 * Clamp one decision into the deployment's level range.
 *
 * @param {{ level: string, confidence: number, source: string, reason: string, signals?: string[] }} decision one decision.
 * @param {{ minLevel: string, maxLevel: string }} range inclusive range.
 * @returns {{ level: string, confidence: number, source: string, reason: string, signals: string[] }} the clamped decision.
 */
export function clampDecision(decision, range) {
  const low = levelRank(range.minLevel)
  const high = levelRank(range.maxLevel)
  if (high < low) return { ...decision, signals: decision.signals ?? [] }
  const rank = levelRank(decision.level)
  if (rank >= low && rank <= high) return { ...decision, signals: decision.signals ?? [] }
  const level = rank < low ? LEVELS[low] : LEVELS[high]
  return {
    ...decision,
    level,
    confidence: Math.max(0.2, decision.confidence - 0.1),
    reason: `${decision.reason} (clamped to the deployment's ${range.minLevel}…${range.maxLevel} range)`,
    signals: [...(decision.signals ?? []), `guardrail:${level}`],
  }
}
