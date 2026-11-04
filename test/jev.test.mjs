import assert from 'node:assert/strict'
import test from 'node:test'

import {
  analyzeInstruction,
  buildJudgeSystemPrompt,
  buildJudgeUserPrompt,
  clampDecision,
  classifyInstruction,
  extractJsonObject,
  validateJudgeDecision,
} from '../lib/jev.js'
import { BUILTIN_PRESETS } from '../lib/presets.js'

test('a root-cause request climbs to high', () => {
  const decision = classifyInstruction('这个崩溃的根因是什么？为什么并发时总会死锁')
  assert.equal(decision.level, 'high')
  assert.equal(decision.source, 'rules')
  assert.ok(decision.confidence > 0.6)
  assert.match(decision.reason, /根因|崩溃|死锁/u)
})

test('a copy tweak drops to low', () => {
  const decision = classifyInstruction('帮我润色一下这段文案，错别字也顺手改掉')
  assert.equal(decision.level, 'low')
  assert.match(decision.reason, /润色|错别字/u)
})

test('a mechanical test run drops to low', () => {
  assert.equal(classifyInstruction('跑一下测试').level, 'low')
  assert.equal(classifyInstruction('run the tests，然后把结果贴出来').level, 'low')
})

test('an ordinary implementation request stays in the middle', () => {
  assert.equal(classifyInstruction('把设置页的保存按钮和接口连起来').level, 'medium')
  assert.equal(classifyInstruction('').level, 'medium')
})

test('plan mode always resolves to high', () => {
  const decision = classifyInstruction('改个名字', { planActive: true })
  assert.equal(decision.level, 'high')
  assert.equal(decision.source, 'plan')
})

test('an empty instruction uses the configured default', () => {
  const decision = classifyInstruction('   ', { defaultLevel: 'low' })
  assert.equal(decision.level, 'low')
  assert.equal(decision.source, 'default')
  assert.equal(decision.confidence, 0.3)
})

test('structural evidence counts: a stack trace is deep work', () => {
  const trace = [
    '跑一下测试挂了，这是日志：',
    '```',
    'Traceback (most recent call last):',
    '  File "/app/main.py", line 12, in run',
    '    raise RuntimeError("boom")',
    '```',
  ].join('\n')
  const decision = classifyInstruction(trace)
  assert.equal(decision.level, 'high')
  assert.ok(decision.signals.some((signal) => signal.startsWith('shape:')))
})

test('a long instruction accumulates weight', () => {
  const long = `请帮我完整梳理${'这个模块的调用链和边界条件，'.repeat(100)}`
  const { high } = analyzeInstruction(long)
  assert.ok(high >= 2)
  assert.ok(long.length >= 1400)
})

test('English signals are matched as tokens, not substrings', () => {
  assert.equal(classifyInstruction('please reformat this').level, 'medium')
  assert.equal(classifyInstruction('debug this stack trace please').level, 'high')
})

test('lexicon matches stay case-insensitive', () => {
  assert.equal(classifyInstruction('DEBUG THE ROOT CAUSE').level, 'high')
  assert.equal(classifyInstruction('REWORD THIS COPY').level, 'low')
})

test('judge output validation rejects a closed-level violation', () => {
  assert.equal(validateJudgeDecision({ level: 'critical' }).ok, false)
  assert.equal(validateJudgeDecision('high').ok, false)
  assert.equal(validateJudgeDecision({ level: 'HIGH', confidence: 2 }).ok, true)
  const accepted = validateJudgeDecision({ level: 'high', confidence: 2, reason: 'x'.repeat(400) })
  assert.equal(accepted.ok, true)
  assert.equal(accepted.decision.confidence, 1)
  assert.ok(accepted.decision.reason.length <= 200)
})

test('judge JSON extraction survives prose and fences', () => {
  assert.deepEqual(extractJsonObject('{"level":"low"}'), { level: 'low' })
  assert.deepEqual(
    extractJsonObject('Here you go:\n```json\n{"level":"high","confidence":0.8}\n```\nthanks'),
    { level: 'high', confidence: 0.8 },
  )
  assert.deepEqual(extractJsonObject('noise {not json} then {"level":"medium"}'), { level: 'medium' })
  assert.equal(extractJsonObject('{ broken'), undefined)
  assert.equal(extractJsonObject('nothing here'), undefined)
  assert.deepEqual(extractJsonObject('{"reason":"brace } inside"}'), { reason: 'brace } inside' })
})

test('clamping keeps a decision inside the deployment range', () => {
  const decision = { level: 'high', confidence: 0.9, source: 'rules', reason: 'x', signals: [] }
  const clamped = clampDecision(decision, { minLevel: 'low', maxLevel: 'medium' })
  assert.equal(clamped.level, 'medium')
  assert.ok(clamped.confidence < decision.confidence)
  assert.ok(clamped.signals.some((signal) => signal.startsWith('guardrail:')))
  assert.equal(clampDecision(decision, { minLevel: 'low', maxLevel: 'high' }).level, 'high')
})

test('judge prompts carry the shared strategy and the rung catalog', () => {
  const system = buildJudgeSystemPrompt({ strategy: 'prefer the cheap rung', presets: BUILTIN_PRESETS })
  assert.match(system, /prefer the cheap rung/u)
  assert.match(system, /- low \(reasoningEffort=low\)/u)
  const user = buildJudgeUserPrompt({
    instruction: '排查崩溃',
    planActive: true,
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
  })
  assert.match(user, /Plan mode: active/u)
  assert.match(user, /deepseek-account\/deepseek-flash, effort max/u)
  assert.match(user, /排查崩溃/u)
})
