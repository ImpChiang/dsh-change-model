import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_STRATEGY, resolveConfig } from '../lib/config.js'
import { BUILTIN_PRESETS } from '../lib/presets.js'

test('an empty row config resolves to the documented defaults', () => {
  const config = resolveConfig(undefined)
  assert.equal(config.enabled, true)
  assert.equal(config.presets, BUILTIN_PRESETS)
  assert.equal(config.strategy, DEFAULT_STRATEGY)
  assert.equal(config.jev.enabled, true)
  assert.equal(config.jev.strategy, 'rules')
  assert.equal(config.jev.defaultLevel, 'medium')
  assert.equal(config.jev.minLevel, 'low')
  assert.equal(config.jev.maxLevel, 'high')
  assert.deepEqual({ ...config.jev.map }, {})
  assert.equal(config.jev.planPreset, undefined)
  assert.equal(config.jev.includeSubagents, false)
  assert.equal(config.jev.judge.timeoutMs, 8_000)
  assert.equal(config.jev.judge.maxTokens, 96)
  assert.equal(config.modelTools.enabled, true)
  assert.equal(config.presetTools.enabled, true)
  assert.equal(config.context.section, true)
  assert.equal(config.context.status, true)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.jev))
})

test('the documented switches are accepted independently', () => {
  const config = resolveConfig({
    jev: { enabled: false },
    modelTools: { enabled: false },
    presetTools: { enabled: false },
    context: { section: false, status: false },
  })
  assert.equal(config.jev.enabled, false)
  assert.equal(config.modelTools.enabled, false)
  assert.equal(config.presetTools.enabled, false)
  assert.equal(config.context.section, false)
  assert.equal(config.context.status, false)
})

test('custom presets and an explicit level map resolve', () => {
  const config = resolveConfig({
    presets: [
      { id: 'fast', reasoningEffort: 'low' },
      { id: 'deep', provider: 'deepseek-account', model: 'deepseek-pro', reasoningEffort: 'max', description: 'hard work' },
    ],
    jev: { map: { low: 'fast', high: 'deep' }, planPreset: 'deep' },
  })
  assert.deepEqual(config.presets.map((preset) => preset.id), ['fast', 'deep'])
  assert.deepEqual({ ...config.jev.map }, { low: 'fast', high: 'deep' })
  assert.equal(config.jev.planPreset, 'deep')
})

test('unknown keys are rejected with the accepted list', () => {
  assert.throws(() => resolveConfig({ nope: 1 }), /unknown key\(s\): nope/u)
  assert.throws(() => resolveConfig({ jev: { nope: 1 } }), /config\.jev has unknown key/u)
  assert.throws(() => resolveConfig({ jev: { judge: { nope: 1 } } }), /config\.jev\.judge has unknown key/u)
  assert.throws(() => resolveConfig('nope'), /config must be an object/u)
})

test('invalid values are rejected', () => {
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /`enabled` must be a boolean/u)
  assert.throws(() => resolveConfig({ strategy: '   ' }), /`strategy` must be a non-empty string/u)
  assert.throws(() => resolveConfig({ jev: { strategy: 'magic' } }), /`strategy` must be "rules" or "llm"/u)
  assert.throws(() => resolveConfig({ jev: { minLevel: 'huge' } }), /`minLevel` and `maxLevel`/u)
  assert.throws(() => resolveConfig({ jev: { planPreset: 'missing' } }), /names unknown preset/u)
  assert.throws(() => resolveConfig({ jev: { judge: { timeoutMs: 10 } } }), /between 1000 and 120000/u)
  assert.throws(() => resolveConfig({ jev: { judge: { maxTokens: 1.5 } } }), /must be an integer/u)
  assert.throws(() => resolveConfig({ presets: {} }), /`presets` must be a list/u)
})

test('a custom strategy text is trimmed and kept verbatim', () => {
  const config = resolveConfig({ strategy: '  日常用低档，排错升高档。  ' })
  assert.equal(config.strategy, '日常用低档，排错升高档。')
})
