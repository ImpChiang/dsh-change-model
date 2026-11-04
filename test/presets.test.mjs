import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BUILTIN_PRESETS,
  clampLevel,
  describeSelection,
  effortForModel,
  findPreset,
  matchPreset,
  normalizeLevelMap,
  normalizePresets,
  planPresetFor,
  presetForLevel,
  sameSelection,
  selectionOfPreset,
} from '../lib/presets.js'

test('an empty declaration falls back to the built-in ladder', () => {
  assert.equal(normalizePresets([]), BUILTIN_PRESETS)
  assert.equal(normalizePresets(undefined), BUILTIN_PRESETS)
  assert.deepEqual(BUILTIN_PRESETS.map((preset) => preset.id), ['low', 'medium', 'high'])
  for (const preset of BUILTIN_PRESETS) assert.equal(preset.provider, undefined)
})

test('custom presets normalize and freeze', () => {
  const presets = normalizePresets([
    { id: 'fast', reasoningEffort: 'low' },
    { id: 'deep', provider: 'p', model: 'm', reasoningEffort: 'max', label: 'Deep' },
  ])
  assert.equal(presets.length, 2)
  assert.equal(presets[1].label, 'Deep')
  assert.ok(Object.isFrozen(presets))
  assert.ok(Object.isFrozen(presets[0]))
})

test('malformed preset declarations fail with actionable messages', () => {
  assert.throws(() => normalizePresets([{ reasoningEffort: 'low' }]), /needs a non-empty `id`/u)
  assert.throws(() => normalizePresets([{ id: 'a', provider: 'p' }]), /declare `provider` and `model` together/u)
  assert.throws(() => normalizePresets([{ id: 'a' }]), /declares no effect/u)
  assert.throws(
    () => normalizePresets([{ id: 'a', reasoningEffort: 'low' }, { id: 'a', reasoningEffort: 'high' }]),
    /duplicate preset id/u,
  )
  assert.throws(() => normalizePresets([{ id: 'a', reasoningEffort: 'low', extra: 1 }]), /unknown key/u)
})

test('levels map onto rungs by order unless the deployment maps them', () => {
  const presets = normalizePresets([
    { id: 'a', reasoningEffort: 'low' },
    { id: 'b', reasoningEffort: 'medium' },
    { id: 'c', reasoningEffort: 'high' },
  ])
  assert.equal(presetForLevel(presets, 'low').id, 'a')
  assert.equal(presetForLevel(presets, 'medium').id, 'b')
  assert.equal(presetForLevel(presets, 'high').id, 'c')
  assert.equal(presetForLevel(presets, 'high', { high: 'a' }).id, 'a')
  assert.equal(presetForLevel(presets, 'high', { high: 'missing' }).id, 'c')
})

test('a two-rung ladder still maps every level', () => {
  const presets = normalizePresets([
    { id: 'a', reasoningEffort: 'low' },
    { id: 'b', reasoningEffort: 'high' },
  ])
  assert.equal(presetForLevel(presets, 'low').id, 'a')
  assert.equal(presetForLevel(presets, 'medium').id, 'a')
  assert.equal(presetForLevel(presets, 'high').id, 'b')
})

test('level mapping rejects unknown levels and unknown presets', () => {
  const presets = BUILTIN_PRESETS
  assert.deepEqual({ ...normalizeLevelMap(undefined, presets) }, {})
  assert.throws(() => normalizeLevelMap({ critical: 'low' }, presets), /unknown level/u)
  assert.throws(() => normalizeLevelMap({ high: 'nope' }, presets), /unknown preset/u)
})

test('plan mode prefers high, then the strongest declared rung', () => {
  assert.equal(planPresetFor(BUILTIN_PRESETS, undefined).id, 'high')
  const custom = normalizePresets([{ id: 'a', reasoningEffort: 'low' }, { id: 'z', reasoningEffort: 'max' }])
  assert.equal(planPresetFor(custom, undefined).id, 'z')
  assert.equal(planPresetFor(custom, 'a').id, 'a')
})

test('an effort-only preset keeps the current route', () => {
  const preset = findPreset(BUILTIN_PRESETS, 'high')
  assert.deepEqual(
    selectionOfPreset(preset, { provider: 'p', model: 'm' }),
    { provider: 'p', model: 'm', reasoningEffort: 'high' },
  )
  assert.throws(() => selectionOfPreset(preset, undefined), /no provider\/model/u)
})

test('a route preset does not need a current selection', () => {
  const preset = findPreset(normalizePresets([{ id: 'deep', provider: 'p', model: 'm' }]), 'deep')
  assert.deepEqual(selectionOfPreset(preset, undefined), { provider: 'p', model: 'm' })
})

test('selection comparison covers the effort', () => {
  assert.equal(sameSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' }), true)
  assert.equal(sameSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm', reasoningEffort: 'low' }), false)
  assert.equal(describeSelection({ provider: 'p', model: 'm' }), 'p/m (model default effort)')
  assert.equal(describeSelection(undefined), 'unknown')
})

test('matching prefers the most specific declared rung', () => {
  const presets = normalizePresets([
    { id: 'effort-only', reasoningEffort: 'high' },
    { id: 'route', provider: 'p', model: 'm' },
    { id: 'exact', provider: 'p', model: 'm', reasoningEffort: 'high' },
  ])
  assert.equal(matchPreset(presets, { provider: 'p', model: 'm', reasoningEffort: 'high' }).id, 'exact')
  assert.equal(matchPreset(presets, { provider: 'p', model: 'm', reasoningEffort: 'low' }).id, 'route')
  assert.equal(matchPreset(presets, { provider: 'x', model: 'm', reasoningEffort: 'high' }).id, 'effort-only')
  assert.equal(matchPreset(presets, { provider: 'x', model: 'y' }), undefined)
})

test('effort mapping walks the advertised ladder when the exact id is missing', () => {
  const info = { reasoning: { efforts: [{ id: 'minimal' }, { id: 'max' }] } }
  assert.equal(effortForModel(info, 'low'), 'minimal')
  assert.equal(effortForModel(info, 'high'), 'max')
  assert.equal(effortForModel(info, 'medium'), 'minimal')
  assert.equal(effortForModel(info, 'ultra'), 'max')
  assert.equal(effortForModel(info, 'minimal'), 'minimal')
  assert.equal(effortForModel({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }, 'medium'), 'medium')
  assert.equal(effortForModel({}, 'high'), undefined)
})

test('a ladder without a medium rung ignores its off switch', () => {
  // The real DeepSeek ladder: off / low / high / max.
  const info = { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] } }
  assert.equal(effortForModel(info, 'low'), 'low')
  assert.equal(effortForModel(info, 'medium'), 'high')
  assert.equal(effortForModel(info, 'high'), 'high')
  assert.equal(effortForModel(info, 'max'), 'max')
  assert.equal(effortForModel(info, 'off'), 'off')
  assert.equal(effortForModel(info, 'ultra'), 'max')
  const onlyOff = { reasoning: { efforts: [{ id: 'off' }] } }
  assert.equal(effortForModel(onlyOff, 'high'), 'off')
})

test('level clamping respects the deployment range', () => {
  assert.equal(clampLevel('high', 'low', 'medium'), 'medium')
  assert.equal(clampLevel('low', 'medium', 'high'), 'medium')
  assert.equal(clampLevel('medium', 'low', 'high'), 'medium')
  assert.equal(clampLevel('weird', 'medium', 'high'), 'medium')
})
