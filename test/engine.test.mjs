import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveConfig } from '../lib/config.js'
import { SOURCE_KIND, createEngine } from '../lib/engine.js'

/**
 * Minimal Harness stand-ins: a session log, an LLM catalog, a Session-controller
 * selection bridge, and a context whose `effect`/`on`/`get` behave like Cordis.
 */
function createHarness(options = {}) {
  const logs = []
  const listeners = new Map()
  const tools = new Map()
  const sections = new Map()
  const planState = { active: false }
  const session = createSession()
  const agent = { id: 'agent-1', session, ctx: {} }
  const controller = options.noBridge === true ? undefined : createController()
  const llm = options.llm ?? createLlm(options.efforts)
  const commands = new Map()
  const services = {
    llm,
    sessionController: controller,
    commands: {
      register: (definition) => {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    planMode: options.noPlanService === true ? undefined : { get: () => ({ ...planState }) },
    agents: { roots: () => (options.roots === false ? [] : [agent]), get: (id) => (id === agent.id ? agent : undefined) },
  }
  /**
   * Simulate a model picked in the UI: the controller commits it and the log
   * records it, which is exactly what `adoptExternalSelection` reads.
   *
   * @param {{ provider: string, model: string, reasoningEffort?: string }} selection the outside choice.
   */
  function externalSelect(selection) {
    session.appendSelection(selection)
    if (controller !== undefined) controller.agents.selectionFor(agent).current = selection
  }

  const ctx = {
    logger: {
      info: (message) => logs.push(['info', message]),
      debug: (message) => logs.push(['debug', message]),
      warn: (message) => logs.push(['warn', message]),
    },
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on: (event, listener, options) => {
      const existing = listeners.get(event) ?? []
      if (options?.prepend === true) existing.unshift(listener)
      else existing.push(listener)
      listeners.set(event, existing)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== listener))
      }
    },
    get: (name) => services[name],
    // Mirror Cordis `ctx.inject([...], callback)`: the callback runs only once
    // every named service exists. A missing one leaves the surface unregistered
    // instead of throwing, which is the property the plugin relies on.
    inject: (names, callback) => {
      if (names.some((name) => services[name] === undefined)) return () => {}
      const scope = {
        ...ctx,
        effect: (fn) => {
          const dispose = fn()
          return typeof dispose === 'function' ? dispose : () => {}
        },
      }
      for (const name of names) scope[name] = services[name]
      return callback(scope)
    },
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section: (definition) => {
        sections.set(definition.name, definition)
        return () => sections.delete(definition.name)
      },
    },
  }
  let messageSeq = 0
  const deps = {
    defineTool: (definition) => definition,
    createUserMessage: (input) => Object.freeze({
      ...input,
      role: 'user',
      id: `message-${(messageSeq += 1)}`,
    }),
    BlockAssembler: class {
      constructor() {
        this.chunks = []
        this.finish = { kind: 'stop' }
      }

      push(chunk) {
        this.chunks.push(chunk)
        if (chunk?.kind === 'finish') this.finish = chunk
      }

      blocks() {
        return this.chunks.filter((chunk) => chunk?.kind === 'text-delta').map((chunk) => ({ type: 'text', text: chunk.text }))
      }
    },
  }

  /** Fire the `system-prompt/assemble` waterfall. */
  async function assemble() {
    const chain = listeners.get('system-prompt/assemble') ?? []
    const assembly = { sections: [], contexts: [], tools: [], variables: {} }
    const context = { agent, signal: undefined }
    const next = (index) => async () => (index >= chain.length
      ? assembly
      : chain[index](assembly, context, next(index + 1)))
    return next(0)()
  }

  /** Fire the `agent/pre-step` waterfall with an empty proposed batch. */
  async function preStep() {
    const chain = listeners.get('agent/pre-step') ?? []
    const payload = { agent, messages: [], signal: undefined, turn: 1, step: 1 }
    const next = (index) => async () => (index >= chain.length
      ? { kind: 'enter', messages: [] }
      : chain[index](payload, next(index + 1)))
    return next(0)()
  }

  /** Fire the `agent/request` waterfall from one resolved request. */
  async function request(resolved) {
    const chain = listeners.get('agent/request') ?? []
    const payload = { agent }
    const next = (index) => async () => (index >= chain.length
      ? resolved
      : chain[index](payload, next(index + 1)))
    return next(0)()
  }

  return {
    ctx,
    deps,
    services,
    session,
    agent,
    llm,
    controller,
    logs,
    tools,
    sections,
    planState,
    commands,
    listeners,
    assemble,
    preStep,
    request,
    externalSelect,
    install(raw) {
      const engine = createEngine(ctx, resolveConfig(raw), deps)
      engine.install()
      return engine
    },
  }
}

function createSession() {
  const events = []
  let header
  const session = {
    seq: 0,
    eventAt(index) {
      return events[index]
    },
    requestHeader() {
      return header
    },
    setHeader(config) {
      header = { config }
    },
    appendUser(text) {
      events.push({
        type: 'user/message',
        seq: events.length,
        time: Date.now(),
        data: {
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        },
      })
      session.seq = events.length
    },
    appendPlan(active) {
      events.push({
        type: 'plan/mode',
        seq: events.length,
        time: Date.now(),
        data: { active },
      })
      session.seq = events.length
    },
    /** Record a committed selection the way the Session controller does. */
    appendSelection(selection) {
      events.push({
        type: 'model/selection',
        seq: events.length,
        time: Date.now(),
        data: selection,
      })
      session.seq = events.length
    },
  }
  return session
}

function createLlm(efforts = ['low', 'medium', 'high', 'max']) {
  const calls = []
  return {
    calls,
    listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    listModels: async (provider) => [{ provider, id: 'deepseek-flash', name: 'DeepSeek Flash' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } }),
    async resolveCallConfig(config) {
      calls.push(config)
      if (typeof config.provider !== 'string' || config.provider === '') throw new Error('no provider registered')
      if (config.reasoningEffort !== undefined && !efforts.includes(config.reasoningEffort)) {
        throw new Error(`provider "${config.provider}" model "${config.model}" does not support reasoning effort "${config.reasoningEffort}"`)
      }
      return {
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
      }
    },
  }
}

function createController() {
  const selections = new WeakMap()
  const calls = []
  return {
    calls,
    agents: {
      selectionFor(agent) {
        let selection = selections.get(agent)
        if (selection === undefined) {
          selection = { current: undefined }
          selections.set(agent, selection)
        }
        return selection
      },
      selectForNextRequest(agent, selection) {
        calls.push(selection)
        this.selectionFor(agent).current = selection
      },
    },
  }
}

test('Jev switches the session before the prompt assembly continues', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('这个崩溃的根因是什么？为什么并发时死锁')
  let seenDuringAssembly
  harness.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    seenDuringAssembly = harness.controller.agents.selectionFor(harness.agent).current
    return next()
  })
  await harness.assemble()
  // The later listener observes the selection already installed by the plugin,
  // which is the property that makes the switch apply to this same request.
  assert.deepEqual(seenDuringAssembly, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  assert.deepEqual(harness.controller.calls.at(-1), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
})

test('the same instruction is judged once', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  const first = harness.controller.calls.length
  await harness.assemble()
  await harness.assemble()
  assert.equal(harness.controller.calls.length, first)
})

test('a new instruction re-judges and can move down the ladder', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')
  harness.session.appendUser('帮我润色一下这段文案')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'low')
})

test('a deliberate switch by the model survives the rest of the turn', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')

  await harness.tools.get('switch_preset').execute({ preset: 'low' }, { agent: harness.agent })
  await harness.assemble()
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'low')

  const message = await harness.preStep()
  assert.match(message.messages[0].content[0].text, /a deliberate switch by the model/u)

  harness.session.appendUser('再排查一个新的崩溃')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')
})

test('a ladder without a medium rung still separates the rungs', async () => {
  // The real DeepSeek ladder is off / low / high / max.
  const harness = createHarness({ efforts: ['off', 'low', 'high', 'max'] })
  harness.install({})
  harness.session.appendUser('把设置页的保存按钮和接口连起来')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')

  const message = await harness.preStep()
  assert.match(message.messages[0].content[0].text, /preset: medium/u)
  assert.match(message.messages[0].content[0].text, /effort=high/u)

  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')
  const upgraded = await harness.preStep()
  assert.match(upgraded.messages[0].content[0].text, /preset: high/u)
})

test('a status snapshot is injected once per routing change', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()

  const first = await harness.preStep()
  assert.equal(first.messages.length, 1)
  assert.equal(first.messages[0].source.kind, SOURCE_KIND)
  assert.match(first.messages[0].content[0].text, /preset: high/u)
  assert.match(first.messages[0].content[0].text, /route: deepseek-account\/deepseek-flash \(effort=high\)/u)
  assert.match(first.messages[0].content[0].text, /decided by: Jev rules → high/u)

  const second = await harness.preStep()
  assert.equal(second.messages.length, 0)

  await harness.tools.get('switch_preset').execute({ preset: 'low' }, { agent: harness.agent })
  const third = await harness.preStep()
  assert.equal(third.messages.length, 1)
  assert.match(third.messages[0].content[0].text, /preset: low/u)
})

test('switch_preset moves through the declared rungs', async () => {
  const harness = createHarness()
  harness.install({})
  const result = await harness.tools.get('switch_preset').execute({ preset: 'high' }, { agent: harness.agent })
  assert.deepEqual(result, {
    applied: true,
    preset: 'high',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  await assert.rejects(
    () => harness.tools.get('switch_preset').execute({ preset: 'nope' }, { agent: harness.agent }),
    /unknown preset "nope"; declared presets: low, medium, high/u,
  )
  await assert.rejects(
    () => harness.tools.get('switch_preset').execute({ preset: 'high' }, {}),
    /needs a calling agent/u,
  )
})

test('set_model changes only the parts it names', async () => {
  const harness = createHarness()
  harness.install({})
  const setModel = harness.tools.get('set_model')

  const effort = await setModel.execute({ reasoningEffort: 'max' }, { agent: harness.agent })
  assert.equal(effort.provider, 'deepseek-account')
  assert.equal(effort.model, 'deepseek-flash')
  assert.equal(effort.reasoningEffort, 'max')

  const model = await setModel.execute({ model: 'deepseek-pro' }, { agent: harness.agent })
  assert.equal(model.model, 'deepseek-pro')
  assert.equal(model.reasoningEffort, 'max')

  const cleared = await setModel.execute({ reasoningEffort: 'default' }, { agent: harness.agent })
  assert.equal(cleared.reasoningEffort, undefined)

  await assert.rejects(
    () => setModel.execute({ provider: 'other-provider' }, { agent: harness.agent }),
    /needs a `model` when switching to another provider/u,
  )
})

test('list_models and list_presets describe the deployment', async () => {
  const harness = createHarness()
  harness.install({})
  const models = await harness.tools.get('list_models').execute({}, { agent: harness.agent })
  assert.equal(models.current, 'deepseek-account/deepseek-flash (model default effort)')
  assert.deepEqual(models.models, [{
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    name: 'DeepSeek Flash',
    efforts: ['low', 'medium', 'high', 'max'],
  }])

  const presets = await harness.tools.get('list_presets').execute({}, { agent: harness.agent })
  assert.equal(presets.current, 'deepseek-account/deepseek-flash (model default effort)')
  assert.deepEqual(presets.presets.map((preset) => preset.id), ['low', 'medium', 'high'])
  assert.match(presets.presets[0].effect, /reasoningEffort=low/u)
})

test('plan mode forces the plan preset and releases it afterwards', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('把设置页的保存按钮和接口连起来')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'medium')

  harness.planState.active = true
  harness.session.appendUser('先把方案理清楚')
  await harness.assemble()
  const planned = harness.controller.agents.selectionFor(harness.agent).current
  assert.equal(planned.reasoningEffort, 'high')

  harness.planState.active = false
  harness.session.appendUser('好，开始动手，改个名字就行')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'low')
})

// Stage-routing recipe used by the local bundle: difficulty never changes roles.
const planExecuteConfig = {
  presets: [
    { id: 'coder', provider: 'kg', model: 'deepseek' },
    { id: 'planner', provider: 'kg', model: 'gpt-6.1-sol' },
  ],
  jev: { planPreset: 'planner', map: { low: 'coder', medium: 'coder', high: 'coder' } },
  modelTools: { enabled: false },
  presetTools: { enabled: true },
}
const coderSelection = { provider: 'kg', model: 'deepseek' }
const plannerSelection = { provider: 'kg', model: 'gpt-6.1-sol' }

test('GPT plans and DeepSeek executes even without a new human instruction', async () => {
  const harness = createHarness()
  harness.install(planExecuteConfig)
  harness.session.appendUser('分析架构并规划这个复杂重构的实现步骤')
  harness.planState.active = true
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), plannerSelection)
  const planned = await harness.preStep()
  assert.match(planned.messages[0].content[0].text, /preset: planner/u)

  // Approval can end Plan mode while the latest human message stays unchanged.
  harness.planState.active = false
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), coderSelection)
  const execution = await harness.preStep()
  assert.match(execution.messages[0].content[0].text, /preset: coder/u)
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), coderSelection)
})

test('pending Plan entry and exit route before the committed active flag changes', async () => {
  const harness = createHarness()
  harness.install(planExecuteConfig)
  harness.session.appendUser('规划并实现功能')
  harness.planState.pending = true
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), plannerSelection)

  harness.planState.active = true
  harness.planState.pending = false
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), coderSelection)

  delete harness.planState.pending
  harness.planState.active = false
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), coderSelection)
})

test('all difficulty levels stay on the coder route outside Plan mode', async () => {
  const harness = createHarness()
  const engine = harness.install(planExecuteConfig)
  for (const [instruction, expectedLevel] of [
    ['帮我润色一下这段文案', 'low'],
    ['把设置页的保存按钮和接口连起来', 'medium'],
    ['排查崩溃根因和并发死锁，重构架构', 'high'],
  ]) {
    harness.session.appendUser(instruction)
    await harness.assemble()
    assert.equal(engine.state(harness.session).decision.level, expectedLevel)
    assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, coderSelection)
  }
  assert.equal(harness.tools.has('set_model'), false)
  assert.equal(harness.tools.has('list_models'), false)
  assert.equal(harness.tools.has('switch_preset'), true)
})

test('plan mode is read from the session log when the service is isolated', async () => {
  // Presets mount dsh-plan-mode inside an isolated group, so a bundle plugin
  // mounted outside that group never resolves `ctx.get('planMode')`.
  const harness = createHarness({ noPlanService: true })
  harness.install(planExecuteConfig)
  harness.session.appendUser('规划并实现功能')
  harness.session.appendPlan(true)
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), plannerSelection)

  harness.session.appendPlan(false)
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), coderSelection)
})

test('the newest plan/mode event wins', async () => {
  const harness = createHarness({ noPlanService: true })
  harness.install(planExecuteConfig)
  harness.session.appendUser('规划并实现功能')
  harness.session.appendPlan(true)
  harness.session.appendPlan(false)
  harness.session.appendPlan(true)
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), plannerSelection)
})

test('re-entering Plan mode restores the planner route', async () => {
  const harness = createHarness()
  harness.install(planExecuteConfig)
  harness.session.appendUser('开始实现功能')
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), coderSelection)
  harness.planState.pending = true
  await harness.assemble()
  assert.deepEqual(harness.controller.calls.at(-1), plannerSelection)
})

test('an unavailable model judge falls back to the rule engine once', async () => {
  const harness = createHarness({
    llm: {
      ...createLlm(),
      prepareCall: async () => {
        throw new Error('no adapter for the judge route')
      },
    },
  })
  harness.install({ jev: { strategy: 'llm' } })
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')
  const warnings = harness.logs.filter(([level]) => level === 'warn')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][1], /falling back to rules/u)

  harness.session.appendUser('再排查一个崩溃')
  await harness.assemble()
  assert.equal(harness.logs.filter(([level]) => level === 'warn').length, 1)
})

test('an unsupported effort maps onto the advertised ladder', async () => {
  const harness = createHarness()
  harness.install({
    presets: [{ id: 'turbo', reasoningEffort: 'ultra' }],
    jev: { map: { low: 'turbo', medium: 'turbo', high: 'turbo' } },
  })
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'max')
})

test('every surface toggles independently', async () => {
  const toolsOnly = createHarness()
  toolsOnly.install({ jev: { enabled: false } })
  assert.equal(toolsOnly.listeners.get('system-prompt/assemble'), undefined)
  toolsOnly.session.appendUser('排查这个崩溃的根因')
  await toolsOnly.assemble()
  assert.equal(toolsOnly.controller.calls.length, 0)
  assert.ok(toolsOnly.tools.has('set_model'))
  assert.ok(toolsOnly.tools.has('switch_preset'))

  const neither = createHarness()
  neither.install({ modelTools: { enabled: false }, presetTools: { enabled: false }, jev: { enabled: false } })
  assert.equal(neither.tools.size, 0)

  const noContext = createHarness()
  noContext.install({ context: { section: false, status: false } })
  assert.equal(noContext.sections.size, 0)
  // Routing still runs early without the snapshot; it just injects no message.
  noContext.session.appendUser('排查这个崩溃的根因')
  const quiet = await noContext.preStep()
  assert.equal(quiet.messages.length, 0)
  assert.equal(noContext.controller.calls.length, 1)

  const disabled = createHarness()
  disabled.install({ enabled: false })
  assert.equal(disabled.tools.size, 0)
  assert.equal(disabled.sections.size, 0)
})

test('the policy section carries the shared strategy and the ladder', async () => {
  const harness = createHarness()
  harness.install({ strategy: '日常用低档，排错升高档。' })
  const section = harness.sections.get('change-model:policy')
  assert.equal(section.order, 620)
  assert.match(section.text, /日常用低档，排错升高档。/u)
  assert.match(section.text, /- low \(reasoningEffort=low\)/u)
  assert.match(section.text, /switch_preset/u)
})

test('subagent sessions are left alone unless enabled', async () => {
  const harness = createHarness({ roots: false })
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.calls.length, 0)

  const included = createHarness({ roots: false })
  included.install({ jev: { includeSubagents: true } })
  included.session.appendUser('排查这个崩溃的根因')
  await included.assemble()
  assert.equal(included.controller.calls.length, 1)
})

test('without the Session bridge the plugin routes the request itself', async () => {
  const harness = createHarness({ noBridge: true })
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.listeners.get('agent/request')?.length, 1)
  const routed = await harness.request({
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
    maxTokens: 4096,
  })
  assert.deepEqual(routed, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    maxTokens: 4096,
    reasoningEffort: 'high',
  })
})

test('a model picked in the UI is not fought by automatic routing', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'high')

  // The user picks another model in the UI: the controller commits it and the
  // session log records the committed selection.
  const picked = { provider: 'deepseek-account', model: 'deepseek-pro', reasoningEffort: 'high' }
  harness.externalSelect(picked)
  const before = harness.controller.calls.length
  await harness.assemble()
  assert.equal(harness.controller.calls.length, before)
  assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, picked)

  // The snapshot names the outside choice instead of claiming a model switch.
  const message = await harness.preStep()
  assert.match(message.messages[0].content[0].text, /a manual selection outside this plugin/u)
  assert.match(message.messages[0].content[0].text, /deepseek-pro/u)

  // The next instruction re-opens automatic routing, and the picked model stays
  // the base route an effort-only preset adjusts.
  harness.session.appendUser('帮我润色一下这段文案')
  await harness.assemble()
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.reasoningEffort, 'low')
  assert.equal(harness.controller.agents.selectionFor(harness.agent).current.model, 'deepseek-pro')
})

test('leaving Plan mode routes the same step onto the execution model', async () => {
  const harness = createHarness({ noPlanService: true })
  harness.install(planExecuteConfig)
  harness.session.appendUser('分析架构并规划这个复杂重构的实现步骤')
  harness.session.appendPlan(true)
  await harness.assemble()
  assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, plannerSelection)

  // Approval commits `plan/mode: false` during the next pre-step. Routing runs
  // after that commit, so the step itself already runs on the execution route.
  harness.session.appendPlan(false)
  const message = await harness.preStep()
  assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, coderSelection)
  const text = message.messages[0].content[0].text
  assert.match(text, /plan mode: inactive/u)
  assert.match(text, /preset: coder/u)
  assert.match(text, /route: kg\/deepseek/u)
})

test('routing happens once per step even with both hooks installed', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  const afterAssembly = harness.controller.calls.length
  await harness.preStep()
  await harness.assemble()
  assert.equal(harness.controller.calls.length, afterAssembly)
})

test('the stage command reports the ladder and the session choice', async () => {
  const harness = createHarness()
  harness.install(planExecuteConfig)
  const stage = harness.commands.get('stage')
  assert.ok(stage !== undefined)

  const initial = stage.handler({ agent: harness.agent, rawInput: '' })
  assert.equal(initial.kind, 'success')
  assert.match(initial.text, /presets: coder=coder, planner=planner/u)

  const chosen = stage.handler({ agent: harness.agent, rawInput: 'planner=planner coder=coder' })
  assert.equal(chosen.kind, 'success')
  assert.match(chosen.text, /planner: planner/u)
  assert.match(chosen.text, /coder: coder/u)

  // `default` clears a stage back to the configured ladder.
  const cleared = stage.handler({ agent: harness.agent, rawInput: 'planner=default' })
  assert.equal(cleared.kind, 'success')

  const bad = stage.handler({ agent: harness.agent, rawInput: 'planner=nope' })
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /unknown preset/u)
})

test('a stage choice routes Plan mode and execution without touching the config', async () => {
  const harness = createHarness({ noPlanService: true })
  // The configured ladder routes every difficulty to `coder` and Plan mode to
  // `planner`; the user swaps the two roles from the composer instead.
  harness.install(planExecuteConfig)
  const stage = harness.commands.get('stage')
  stage.handler({ agent: harness.agent, rawInput: 'planner=coder coder=planner' })

  harness.session.appendUser('排查这个崩溃的根因')
  harness.session.appendPlan(true)
  await harness.assemble()
  assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, coderSelection)

  harness.session.appendPlan(false)
  await harness.assemble()
  assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, plannerSelection)
})

test('a stage choice only applies when the selector is enabled', async () => {
  const harness = createHarness()
  harness.install({ ...planExecuteConfig, selector: { enabled: false } })
  assert.equal(harness.commands.get('stage'), undefined)
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  assert.deepEqual(harness.controller.agents.selectionFor(harness.agent).current, coderSelection)
})

test('the selector reads its state over HTTP without writing to the log', async () => {
  const routes = new Map()
  const harness = createHarness()
  // The route is registered through the same `inject` path the real Cordis
  // context uses; the harness already exposes `webServer` this way.
  harness.services.webServer = {
    register: (route) => {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  harness.install(planExecuteConfig)

  const route = routes.get('/change-model/stage')
  assert.ok(route !== undefined, 'the read-only route is registered')
  assert.equal(route.auth, 'required')

  /** Minimal Node response capturing one JSON answer. */
  const call = async (url, method = 'GET') => {
    const res = {
      status: undefined,
      headers: undefined,
      body: '',
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
      },
      end(text) {
        this.body = text
      },
    }
    await route.handler({ url, method, headers: {} }, res, { principal: { kind: 'owner' } })
    return { status: res.status, body: res.body === '' ? undefined : JSON.parse(res.body) }
  }

  const before = harness.session.seq
  const answer = await call(`/change-model/stage?session=${harness.agent.id}`)
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.presets.map((preset) => preset.id), ['coder', 'planner'])
  assert.equal(answer.body.planner, 'planner')
  assert.equal(answer.body.coder, 'coder')
  // The whole point of the route: reading appends nothing to the session.
  assert.equal(harness.session.seq, before)

  assert.equal((await call('/change-model/stage?session=nope')).status, 404)
  assert.equal((await call(`/change-model/stage?session=${harness.agent.id}`, 'POST')).status, 405)
  const anonymous = await (async () => {
    const res = { writeHead(status) { this.status = status }, end() {} }
    await route.handler({ url: '/change-model/stage', method: 'GET' }, res, undefined)
    return res.status
  })()
  assert.equal(anonymous, 403)
})

test('this plugin\'s own committed switch is not mistaken for an outside choice', async () => {
  const harness = createHarness()
  harness.install({})
  harness.session.appendUser('排查这个崩溃的根因')
  await harness.assemble()
  const applied = harness.controller.agents.selectionFor(harness.agent).current
  // The controller commits our switch exactly as it would commit a UI pick.
  harness.session.appendSelection(applied)
  const message = await harness.preStep()
  assert.match(message.messages[0].content[0].text, /decided by: Jev/u)
  await harness.assemble()
  assert.doesNotMatch(
    harness.logs.map(([, line]) => line).join('\n'),
    /adopted a selection made outside this plugin/u,
  )
})
