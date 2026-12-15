/**
 * The change-model engine: routing decisions, model switches, tool surfaces, and
 * the runtime context the session sees.
 *
 * The engine owns four extension points, all independent of each other:
 *
 * - an automatic rung (Jev) decided once per turn at prompt-assembly time, so
 *   the switch applies to the request being assembled instead of lagging a turn
 *   behind;
 * - the free routing tools (`set_model`, `list_models`);
 * - the preset tools (`switch_preset`, `list_presets`);
 * - the runtime context: a static policy section plus a durable status snapshot
 *   injected only when the route, the rung, or plan mode changes.
 *
 * Harness primitives arrive through `deps`, so this module has no import-time
 * dependency on the Harness and stays exercisable with fakes.
 *
 * @module dsh-change-model/engine
 */

import { clampDecision, classifyInstruction, validateJudgeDecision } from './jev.js'
import { createModelJudge } from './judge.js'
import {
  describePresets,
  describeSelection,
  effortForModel,
  findPreset,
  matchPreset,
  planPresetFor,
  presetForLevel,
  sameSelection,
  selectionOfPreset,
} from './presets.js'
import { errorMessage, isHumanUserMessage, isRootAgent, oneLine, textOfMessage } from './util.js'

/** Message-source kind for every runtime-context snapshot this plugin appends. */
export const SOURCE_KIND = 'change-model'

/** Prompt section name; stable so a reload replaces it instead of stacking. */
export const SECTION_NAME = 'change-model:policy'

/** Prompt section order: right after the plan and team policies. */
export const SECTION_ORDER = 620

/** Largest number of models `list_models` describes in one answer. */
const MODEL_LIST_LIMIT = 24

/** Instruction-scan ceiling, so a long history cannot slow assembly down. */
const INSTRUCTION_SCAN_LIMIT = 400

/** Read-only HTTP route the composer selector polls for its state. */
const SELECTOR_ROUTE = '/change-model/stage'

/**
 * Write one JSON response.
 *
 * `webServer` handlers own the raw Node response, so the content type, length,
 * and end are set here rather than by a helper from a package this plugin does
 * not depend on.
 *
 * @param {any} res server response.
 * @param {number} status HTTP status code.
 * @param {unknown} body serializable payload.
 * @returns {void}
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

/**
 * Build the engine for one mounted plugin row.
 *
 * @param {any} ctx Harness host context.
 * @param {any} config normalized configuration.
 * @param {object} deps Harness primitives.
 * @param {(definition: any) => any} deps.defineTool tool-definition helper.
 * @param {(input: any) => any} deps.createUserMessage durable user-message factory.
 * @param {new () => { push: (chunk: any) => void, finish: any, blocks: () => any[] }} deps.BlockAssembler
 *   stream assembly helper.
 * @returns {Engine} the engine.
 */
export function createEngine(ctx, config, deps) {
  return new Engine(ctx, config, deps)
}

/** One engine bound to one mounted plugin row. */
export class Engine {
  /**
   * @param {any} ctx Harness host context.
   * @param {any} config normalized configuration.
   * @param {any} deps Harness primitives.
   */
  constructor(ctx, config, deps) {
    this.ctx = ctx
    this.config = config
    this.deps = deps
    this.judge = createModelJudge(deps)
    /** @type {WeakMap<object, any>} per-session routing memory. */
    this.states = new WeakMap()
    /** @type {WeakMap<object, any>} selections applied through the fallback path. */
    this.desired = new WeakMap()
  }

  /**
   * Resolve (and lazily create) one session's routing memory.
   *
   * @param {object} session durable session.
   * @returns {any} the mutable per-session state.
   */
  state(session) {
    let state = this.states.get(session)
    if (state === undefined) {
      state = {
        decisionSeq: undefined,
        decision: undefined,
        applied: undefined,
        presetId: undefined,
        statusKey: undefined,
        manual: false,
        manualSeq: undefined,
        /** Preset ids the user picked in the composer selector, or undefined. */
        stage: undefined,
        warned: new Set(),
      }
      this.states.set(session, state)
    }
    return state
  }

  /**
   * Log one message, tolerating a missing logger.
   *
   * @param {'debug' | 'info' | 'warn'} level log level.
   * @param {string} message message text.
   * @returns {void}
   */
  log(level, message) {
    this.ctx.logger?.[level]?.(`[change-model] ${message}`)
  }

  /**
   * Warn once per key and session, so a broken route cannot flood the log.
   *
   * @param {any} state per-session state.
   * @param {string} key deduplication key.
   * @param {string} message message text.
   * @returns {void}
   */
  warnOnce(state, key, message) {
    if (state.warned.has(key)) return
    state.warned.add(key)
    this.log('warn', message)
  }

  /**
   * Register every surface this configuration enables.
   *
   * @returns {void}
   */
  install() {
    const { config, ctx } = this
    if (!config.enabled) return
    if (config.context.section) {
      ctx.effect(
        () => ctx.systemPrompt.section({
          name: SECTION_NAME,
          order: SECTION_ORDER,
          text: this.policyText(),
        }),
        'change-model: policy section',
      )
    }

    const tools = [
      ...(config.modelTools.enabled ? [this.setModelTool(), this.listModelsTool()] : []),
      ...(config.presetTools.enabled ? [this.switchPresetTool(), this.listPresetsTool()] : []),
    ]
    for (const tool of tools) {
      ctx.effect(() => ctx.tools.register(this.deps.defineTool(tool)), `change-model: tool ${tool.name}`)
    }

    if (config.enabled && config.jev.enabled) {
      ctx.effect(
        () => ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
          const agent = context?.agent
          if (agent !== undefined) {
            try {
              await this.autoRoute(agent, context.signal)
            } catch (error) {
              this.warnOnce(this.state(agent.session), 'auto-route', `automatic routing failed: ${errorMessage(error)}`)
            }
          }
          return next()
        }, { prepend: true }),
        'change-model: automatic routing at assembly',
      )
    }

    if (config.enabled && (config.jev.enabled || config.context.status)) {
      const route = config.jev.enabled
      const snapshot = config.context.status
      ctx.effect(
        () => ctx.on('agent/pre-step', async (payload, next) => {
          const decision = await next()
          const agent = payload?.agent
          if (decision.kind === 'reject' || agent === undefined) return decision
          // `await next()` above runs after every other pre-step handler,
          // including the one that commits a plan-mode switch. Routing here —
          // instead of only at assembly — means the step that leaves plan mode
          // already runs on the execution route.
          if (route) {
            try {
              await this.autoRoute(agent, payload?.signal)
            } catch (error) {
              this.warnOnce(this.state(agent.session), 'auto-route', `automatic routing failed: ${errorMessage(error)}`)
            }
          }
          if (!snapshot) return decision
          const message = this.statusMessage(agent)
          if (message === undefined) return decision
          return { ...decision, messages: [...decision.messages, message] }
        }, { prepend: true }),
        'change-model: routing and status snapshot before the step',
      )
    }

    if (config.enabled && config.selector.enabled) {
      // The selector must not read through `/stage`: every command execution
      // appends `command/run` + `command/done`, and the Chat view renders those
      // as visible rows, so a control that read on mount would litter the
      // transcript with its own bookkeeping. This route answers the same state
      // without touching the session log. Writing still goes through `/stage`,
      // which is the record a user expects when they change something.
      //
      // Through `inject`, not `ctx.get('webServer')`: this plugin's own `inject`
      // lists only tools/systemPrompt/llm, so an optional lookup here returns
      // undefined and the route would silently never exist.
      const route = {
        kind: 'exact',
        path: SELECTOR_ROUTE,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (peer?.principal?.kind !== 'owner') return sendJson(res, 403, { ok: false, error: 'owner access required' })
          if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
          const sessionId = new URL(req.url, 'http://localhost').searchParams.get('session') ?? ''
          const agent = this.agentFor(sessionId)
          if (agent === undefined) return sendJson(res, 404, { ok: false, error: 'unknown session' })
          const detail = this.stageDetail(this.state(agent.session))
          return sendJson(res, 200, {
            ok: true,
            presets: this.config.presets.map((preset) => ({ id: preset.id, label: preset.label ?? preset.id })),
            planner: detail.planner,
            coder: detail.coder,
          })
        },
      }
      const routeLabel = `change-model: GET ${SELECTOR_ROUTE}`
      if (typeof ctx.inject === 'function') {
        ctx.effect(() => ctx.inject(['webServer'], (scope) => scope.effect(() => scope.webServer.register(route), routeLabel)), routeLabel)
      }
    }

    if (config.enabled && config.selector.enabled) {
      // Writing goes through a command rather than a private Remote method: one
      // code path serves the UI and the agent, and the choice lands in the
      // session log as an ordinary command run.
      //
      // Registered through `inject` rather than a bare `ctx.get('commands')`:
      // the command registry may mount after this plugin, and a missing service
      // at install time would otherwise cost the surface for the whole session.
      const definition = {
        definitionId: 'change-model',
        name: 'stage',
        description: 'Choose which preset plans and which preset executes in this session',
        input: { hint: '[planner=<preset>] [coder=<preset>]' },
        handler: ({ agent, rawInput }) => this.stageCommand(agent, rawInput),
        recordInput: true,
      }
      const label = 'change-model: stage command'
      if (typeof ctx.inject === 'function') {
        ctx.effect(
          () => ctx.inject(['commands'], (scope) => scope.effect(() => scope.commands.register(definition), label)),
          label,
        )
      } else {
        ctx.effect(() => {
          const commands = this.ctx.get?.('commands')
          if (typeof commands?.register !== 'function') return () => {}
          return commands.register(definition)
        }, label)
      }
    }

    if (config.enabled && config.jev.enabled && !this.hasSessionBridge()) {
      // Without the Session controller's selection machinery the plugin is its
      // own entry point: one host-level listener applies the pending selection.
      ctx.effect(
        () => ctx.on('agent/request', async (request, next) => {
          const resolved = await next()
          // A Session controller mounted later owns routing; retire this path so
          // a manual switch in the UI is never fought by a stale pending target.
          if (this.hasSessionBridge()) return resolved
          const agent = request?.agent
          const desired = agent === undefined ? undefined : this.desired.get(agent)
          if (desired === undefined) return resolved
          const { reasoningEffort: _inherited, ...rest } = resolved
          return {
            ...rest,
            provider: desired.provider,
            model: desired.model,
            ...(desired.reasoningEffort === undefined ? {} : { reasoningEffort: desired.reasoningEffort }),
          }
        }, { prepend: true }),
        'change-model: fallback request routing',
      )
    }
  }

  /**
   * Apply one `/stage` invocation.
   *
   * Names what the session should use for the planning stage and the execution
   * stage. With no arguments it reports the current choice instead, so the
   * selector can render itself from the same source it writes.
   *
   * @param {any} agent calling agent.
   * @param {string} rawInput the text after `/stage`.
   * @returns {{ kind: 'success' | 'error', text: string }} the command result.
   */
  stageCommand(agent, rawInput) {
    if (agent === undefined) return { kind: 'error', text: '`/stage` needs a session to act on' }
    const state = this.state(agent.session)
    const text = typeof rawInput === 'string' ? rawInput.trim() : ''
    if (text === '') {
      const current = this.stageSummary(state)
      return { kind: 'success', text: current }
    }
    const next = { ...(state.stage ?? {}) }
    for (const token of text.split(/\s+/u)) {
      if (token === '') continue
      const match = /^(planner|coder)=(.+)$/u.exec(token)
      if (match === null) {
        return { kind: 'error', text: `expected \`planner=<preset>\` or \`coder=<preset>\`, got ${JSON.stringify(token)}` }
      }
      const [, stage, id] = match
      if (id === 'default' || id === 'off') {
        delete next[stage]
        continue
      }
      if (findPreset(this.config.presets, id) === undefined) {
        return {
          kind: 'error',
          text: `unknown preset ${JSON.stringify(id)}; declared presets: ${this.config.presets.map((preset) => preset.id).join(', ')}`,
        }
      }
      next[stage] = id
    }
    state.stage = Object.keys(next).length === 0 ? undefined : next
    // A stage change invalidates the decision that produced the current route,
    // so the next assembly re-applies the preset the user just chose.
    state.decisionSeq = undefined
    state.manual = false
    state.manualSeq = undefined
    state.statusKey = undefined
    return { kind: 'success', text: this.stageSummary(state) }
  }

  /**
   * Find one live agent by session id.
   *
   * The `agents` service is not one of this plugin's hard dependencies, so the
   * lookup tolerates its absence and simply reports "not found" — the selector
   * then renders nothing rather than throwing during a page load.
   *
   * @param {string} sessionId session id from the request.
   * @returns {any} the live agent, or undefined.
   */
  agentFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const agents = this.ctx.get?.('agents')
    if (typeof agents?.get !== 'function') return undefined
    try {
      return agents.get(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * Read the session's stage choice as structured values.
   *
   * @param {any} state per-session state.
   * @returns {{ planner: string, coder: string }} preset ids in effect.
   */
  stageDetail(state) {
    return {
      planner: state.stage?.planner ?? this.config.selector.plannerPreset ?? this.config.jev.planPreset ?? this.config.presets[0]?.id ?? '',
      coder: state.stage?.coder ?? this.config.selector.coderPreset ?? this.config.presets[0]?.id ?? '',
    }
  }

  /**
   * Describe the session's stage choice.
   *
   * The line doubles as the selector's data source: it names every declared
   * preset, so a command-only caller renders its dropdowns without a second
   * request or a copy of the Host configuration.
   *
   * @param {any} state per-session state.
   * @returns {string} one human-readable line.
   */
  stageSummary(state) {
    const { planner, coder } = this.stageDetail(state)
    const presets = this.config.presets.map((preset) => `${preset.id}=${preset.label ?? preset.id}`).join(', ')
    return `planner: ${planner}; coder: ${coder}; presets: ${presets}`
  }

  /**
   * Whether the Session controller owns per-session model selection here.
   *
   * @returns {boolean} true when the selection bridge is available.
   */
  hasSessionBridge() {
    const controller = this.ctx.get?.('sessionController')
    return typeof controller?.agents?.selectForNextRequest === 'function'
  }

  /**
   * Apply one validated selection to the session.
   *
   * @param {any} agent live agent.
   * @param {{ provider: string, model: string, reasoningEffort?: string }} selection target selection.
   * @returns {void}
   */
  select(agent, selection) {
    const controller = this.ctx.get?.('sessionController')
    if (typeof controller?.agents?.selectForNextRequest === 'function') {
      controller.agents.selectForNextRequest(agent, selection)
      return
    }
    this.desired.set(agent, selection)
  }

  /**
   * Read the selection that governs the next request for one agent.
   *
   * The Session controller's selection is authoritative because it snapshots at
   * assembly; without it the plugin falls back to its own pending target, then
   * to the durable request header, then to the deployment default.
   *
   * @param {any} agent live agent.
   * @returns {{ provider?: string, model?: string, reasoningEffort?: string } | undefined} the live selection.
   */
  readSelection(agent) {
    try {
      const controller = this.ctx.get?.('sessionController')
      const live = controller?.agents?.selectionFor?.(agent)?.current
      if (live !== undefined) return live
    } catch {
      // A bridge that cannot answer yet falls through to the durable header.
    }
    const pending = this.desired.get(agent)
    if (pending !== undefined) return pending
    const header = agent.session?.requestHeader?.()
    const config = header?.config
    if (config !== undefined) {
      return {
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort === undefined || header.adapterDefaults?.reasoningEffort === true
          ? {}
          : { reasoningEffort: config.reasoningEffort }),
      }
    }
    return this.ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? undefined
  }

  /**
   * Whether plan mode is active, including a selection not yet committed.
   *
   * Plan mode keeps a user's switch pending until the next accepted pre-step, so
   * the pending target is the honest answer at assembly time.
   *
   * @param {any} agent live agent.
   * @returns {boolean} true when the agent is planning.
   */
  planActive(agent) {
    const planMode = this.ctx.get?.('planMode')
    if (planMode !== undefined && typeof planMode.get === 'function') {
      try {
        const state = planMode.get(agent)
        if (typeof state?.pending === 'boolean') return state.pending
        if (typeof state?.active === 'boolean') return state.active
      } catch {
        // A service that cannot answer falls through to the durable log.
      }
    }
    return this.loggedPlanActive(agent.session)
  }

  /**
   * Read plan mode from the durable session log.
   *
   * Deployments mount the plan-mode service inside an isolated preset group, so
   * `ctx.get('planMode')` is undefined for a bundle plugin mounted outside that
   * group. The service appends one `plan/mode` event per committed switch, which
   * is the state the session actually runs under — including a switch that
   * queued during a turn and was applied at the next accepted pre-step.
   *
   * @param {any} session durable session.
   * @returns {boolean} true when the newest logged plan/mode event is active.
   */
  loggedPlanActive(session) {
    const end = typeof session?.seq === 'number' ? session.seq : 0
    const floor = Math.max(0, end - INSTRUCTION_SCAN_LIMIT)
    for (let seq = end - 1; seq >= floor; seq -= 1) {
      const event = session.eventAt?.(seq)
      if (event?.type !== 'plan/mode') continue
      return event.data?.active === true
    }
    return false
  }

  /**
   * Find the newest human instruction in one session log.
   *
   * Steering, injected context, and tool traffic all use the user role, so only
   * `source.kind === 'user'` messages count as instructions.
   *
   * @param {any} session durable session.
   * @returns {{ seq: number, text: string }} the instruction sequence and text.
   */
  latestInstruction(session) {
    const end = typeof session?.seq === 'number' ? session.seq : 0
    const floor = Math.max(0, end - INSTRUCTION_SCAN_LIMIT)
    for (let seq = end - 1; seq >= floor; seq -= 1) {
      const event = session.eventAt?.(seq)
      if (event?.type !== 'user/message') continue
      const message = event.data
      if (!isHumanUserMessage(message)) continue
      return { seq: event.seq ?? seq, text: textOfMessage(message) }
    }
    return { seq: -1, text: '' }
  }

  /**
   * Read the newest committed model selection from the durable session log.
   *
   * The Session controller writes one `model/selection` event whenever a
   * selection becomes the one the session runs under — including a selection
   * the user picked in the UI. Comparing that event with the selection this
   * plugin installed is how an outside choice is detected without guessing at
   * controller timing.
   *
   * @param {any} session durable session.
   * @returns {{ provider?: string, model?: string, reasoningEffort?: string } | undefined} the logged selection.
   */
  loggedSelection(session) {
    const end = typeof session?.seq === 'number' ? session.seq : 0
    const floor = Math.max(0, end - INSTRUCTION_SCAN_LIMIT)
    for (let seq = end - 1; seq >= floor; seq -= 1) {
      const event = session.eventAt?.(seq)
      if (event?.type !== 'model/selection') continue
      return event.data
    }
    return undefined
  }

  /**
   * Adopt a selection the user made outside this plugin.
   *
   * Without this, a model picked in the UI is overwritten at the next assembly:
   * the plugin only remembered switches it made itself. Adopting costs one
   * automatic decision — the instruction that follows a manual choice keeps
   * that choice — and the next instruction re-opens automatic routing.
   *
   * @param {any} state per-session state.
   * @param {any} agent live agent.
   * @param {{ seq: number, text: string }} instruction newest human instruction.
   * @returns {boolean} true when an outside selection was adopted.
   */
  adoptExternalSelection(state, agent, instruction) {
    if (state.applied === undefined) return false
    const logged = this.loggedSelection(agent.session)
    if (logged === undefined) return false
    if (typeof logged.provider !== 'string' || typeof logged.model !== 'string') return false
    const header = agent.session?.requestHeader?.()
    // An adapter-injected default effort is not a choice anybody made.
    const ignoreEffort = header?.adapterDefaults?.reasoningEffort === true
    const sameRoute = state.applied.provider === logged.provider && state.applied.model === logged.model
    const same = sameSelection(state.applied, logged) || (ignoreEffort && sameRoute)
    if (same) return false
    const adopted = {
      provider: logged.provider,
      model: logged.model,
      ...(logged.reasoningEffort === undefined ? {} : { reasoningEffort: logged.reasoningEffort }),
    }
    state.applied = adopted
    state.presetId = matchPreset(this.config.presets, adopted)?.id
    state.manual = true
    state.manualSource = 'user'
    state.manualSeq = instruction.seq
    state.statusKey = undefined
    this.log('debug', `adopted a selection made outside this plugin: ${describeSelection(adopted)}`)
    return true
  }

  /**
   * Decide the rung for this agent and apply it when it differs.
   *
   * Runs before the prompt-assembly waterfall continues, so a switch takes
   * effect on the request being assembled.
   *
   * @param {any} agent live agent.
   * @param {AbortSignal} [signal] assembly cancellation.
   * @returns {Promise<void>} fulfillment once routing settled.
   */
  async autoRoute(agent, signal) {
    if (!this.config.enabled || !this.config.jev.enabled) return
    if (!this.config.jev.includeSubagents && !isRootAgent(this.ctx, agent)) return
    const state = this.state(agent.session)
    const plan = this.planActive(agent)
    const instruction = this.latestInstruction(agent.session)
    // A switch made in the UI is authoritative for the instruction that follows
    // it: the session log records it as `model/selection`, which is how a
    // deliberate choice outside this plugin is told apart from our own switch.
    this.adoptExternalSelection(state, agent, instruction)
    // A deliberate switch by the model owns the rest of the current turn; the
    // next instruction re-opens the automatic decision.
    const manual = state.manual === true && state.manualSeq === instruction.seq

    let decision
    if (plan) {
      decision = clampDecision(classifyInstruction('', { planActive: true }), this.config.jev)
    } else if (manual) {
      return
    } else if (state.decision === undefined || state.decisionSeq !== instruction.seq) {
      decision = clampDecision(await this.judgeLevel(agent, instruction.text, signal), this.config.jev)
      state.decision = decision
      state.decisionSeq = instruction.seq
      state.manual = false
      state.manualSeq = undefined
    } else {
      decision = state.decision
    }

    const preset = plan
      ? this.stagePreset(state, 'planner') ?? planPresetFor(this.config.presets, this.config.jev.planPreset)
      : this.stagePreset(state, 'coder') ?? presetForLevel(this.config.presets, decision.level, this.config.jev.map)
    await this.applyPreset(agent, preset, decision, state, instruction.seq)
  }

  /**
   * Resolve the preset the user picked in the composer selector for one stage.
   *
   * The selector is a per-session override on top of the configured ladder: a
   * user who picked "GPT plans, DeepSeek executes" in the UI should not have to
   * edit `cordis.patch.yml` for that session. An unset or unknown id falls back
   * to the deployed configuration.
   *
   * @param {any} state per-session state.
   * @param {'planner' | 'coder'} stage stage being routed.
   * @returns {Record<string, string> | undefined} the overridden preset.
   */
  stagePreset(state, stage) {
    const chosen = state.stage?.[stage]
    if (chosen === undefined) return undefined
    const preset = findPreset(this.config.presets, chosen)
    if (preset === undefined) {
      this.warnOnce(state, `stage:${stage}:${chosen}`, `the selected ${stage} preset "${chosen}" is no longer declared; falling back to the configured ladder`)
      return undefined
    }
    return preset
  }

  /**
   * Ask Jev for one rung, using the configured judge with a rule fallback.
   *
   * @param {any} agent live agent.
   * @param {string} instruction the newest human instruction.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{ level: string, confidence: number, source: string, reason: string, signals: string[] }>} the decision.
   */
  async judgeLevel(agent, instruction, signal) {
    const { config } = this
    const state = this.state(agent.session)
    if (config.jev.strategy !== 'llm') {
      return classifyInstruction(instruction, { defaultLevel: config.jev.defaultLevel })
    }
    try {
      const judged = await this.judge(this.ctx, {
        instruction,
        planActive: false,
        selection: this.readSelection(agent),
        presets: config.presets,
        strategy: config.strategy,
        signal,
        timeoutMs: config.jev.judge.timeoutMs,
        maxTokens: config.jev.judge.maxTokens,
        modelOverride: config.jev.judge.model,
      })
      const verdict = validateJudgeDecision(judged)
      if (!verdict.ok) throw new Error(verdict.error)
      return {
        level: verdict.decision.level,
        confidence: verdict.decision.confidence,
        source: 'llm',
        reason: verdict.decision.reason,
        signals: [],
      }
    } catch (error) {
      this.warnOnce(state, 'judge-fallback', `Jev could not judge with \`${config.jev.judge.model ?? 'the current model'}\`, falling back to rules: ${errorMessage(error)}`)
      const ruled = classifyInstruction(instruction, { defaultLevel: config.jev.defaultLevel })
      return {
        ...ruled,
        source: 'llm-fallback',
        reason: `${ruled.reason} (judge unavailable: ${oneLine(errorMessage(error), 120)})`,
      }
    }
  }

  /**
   * Switch the session onto one preset unless it already routes there.
   *
   * @param {any} agent live agent.
   * @param {Record<string, string>} preset target preset.
   * @param {{ level: string, confidence: number, source: string, reason: string }} decision its decision.
   * @param {any} state per-session state.
   * @param {number} seq instruction sequence this routing pass belongs to.
   * @returns {Promise<void>} fulfillment once the switch settled.
   */
  async applyPreset(agent, preset, decision, state, seq) {
    const current = this.readSelection(agent)
    let desired
    try {
      desired = selectionOfPreset(preset, current)
    } catch (error) {
      this.warnOnce(state, `route:${preset.id}`, `preset "${preset.id}" could not resolve a route: ${errorMessage(error)}`)
      return
    }
    // Both the pre-step pass and the assembly pass route the same step; the
    // second one must not re-install a selection the first one already queued.
    if (state.routeSeq === seq && sameSelection(state.applied, desired)) return
    state.routeSeq = seq
    if (sameSelection(current, desired)) {
      state.applied = desired
      state.presetId = preset.id
      state.level = decision.level
      state.source = decision.source
      state.reason = decision.reason
      return
    }
    try {
      const resolved = await this.switchTo(agent, desired)
      state.applied = resolved
      state.presetId = preset.id
      state.level = decision.level
      state.source = decision.source
      state.reason = decision.reason
      this.log('debug', `preset ${preset.id} → ${describeSelection(resolved)} (${decision.source}: ${decision.level})`)
    } catch (error) {
      this.warnOnce(state, `switch:${preset.id}`, `could not switch to preset "${preset.id}" (${describeSelection(desired)}): ${errorMessage(error)}`)
    }
  }

  /**
   * Validate one selection against the provider adapter and install it.
   *
   * When the model does not advertise the requested effort, the closest
   * advertised effort is used instead — a deployment naming `high` should still
   * reach a model that only ships `max`.
   *
   * @param {any} agent live agent.
   * @param {{ provider: string, model: string, reasoningEffort?: string }} desired target selection.
   * @returns {Promise<{ provider: string, model: string, reasoningEffort?: string }>} the accepted selection.
   * @throws {Error} when no adapter accepts the route.
   */
  async switchTo(agent, desired) {
    const llm = this.ctx.get?.('llm')
    if (llm === undefined) throw new Error('the llm service is not mounted')
    const attempt = async (selection) => {
      const resolved = await llm.resolveCallConfig(selection)
      return {
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
      }
    }
    const request = {
      provider: desired.provider,
      model: desired.model,
      ...(desired.reasoningEffort === undefined ? {} : { reasoningEffort: desired.reasoningEffort }),
    }
    let resolved
    try {
      resolved = await attempt(request)
    } catch (error) {
      if (desired.reasoningEffort === undefined || !/reasoning effort/iu.test(errorMessage(error))) throw error
      const info = await llm.resolveModelInfo(desired.provider, desired.model)
      const mapped = effortForModel(info, desired.reasoningEffort)
      resolved = await attempt({
        provider: desired.provider,
        model: desired.model,
        ...(mapped === undefined ? {} : { reasoningEffort: mapped }),
      })
    }
    this.select(agent, resolved)
    return resolved
  }

  /**
   * Free routing: switch provider, model, and thinking depth directly.
   *
   * @param {any} agent live agent.
   * @param {{ provider?: string, model?: string, reasoningEffort?: string }} args model-facing arguments.
   * @returns {Promise<{ selection: any, preset: Record<string, string> | undefined }>} the accepted selection.
   * @throws {Error} when the arguments cannot name a route.
   */
  async setModel(agent, args) {
    const current = this.readSelection(agent) ?? {}
    const providerArg = typeof args.provider === 'string' ? args.provider.trim() : ''
    const modelArg = typeof args.model === 'string' ? args.model.trim() : ''
    if (modelArg === '' && providerArg !== '' && providerArg !== current.provider) {
      throw new Error('`set_model` needs a `model` when switching to another provider; a model id only resolves on the current provider')
    }
    const provider = providerArg === '' ? current.provider : providerArg
    const model = modelArg === '' ? current.model : modelArg
    if (provider === undefined || model === undefined) {
      throw new Error('`set_model` needs a `provider` and a `model`; pass them when this session has no recorded route yet')
    }
    const rawEffort = typeof args.reasoningEffort === 'string' ? args.reasoningEffort.trim() : ''
    const clear = rawEffort === 'default' || rawEffort === 'auto'
    const effort = clear
      ? undefined
      : rawEffort === ''
        ? current.reasoningEffort
        : rawEffort
    const resolved = await this.switchTo(agent, {
      provider,
      model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    })
    const state = this.state(agent.session)
    const preset = matchPreset(this.config.presets, resolved)
    state.presetId = preset?.id
    state.applied = resolved
    state.manual = true
    state.manualSource = 'model'
    state.manualSeq = this.latestInstruction(agent.session).seq
    state.statusKey = undefined
    return { selection: resolved, preset }
  }

  /**
   * Preset routing: switch to one declared rung.
   *
   * @param {any} agent live agent.
   * @param {string} presetId declared preset id.
   * @returns {Promise<{ selection: any, preset: string }>} the accepted selection.
   * @throws {Error} when the preset is unknown or cannot name a route.
   */
  async switchPreset(agent, presetId) {
    const id = typeof presetId === 'string' ? presetId.trim() : ''
    const preset = findPreset(this.config.presets, id)
    if (preset === undefined) {
      throw new Error(`unknown preset ${JSON.stringify(id)}; declared presets: ${this.config.presets.map((entry) => entry.id).join(', ')}`)
    }
    const resolved = await this.switchTo(agent, selectionOfPreset(preset, this.readSelection(agent)))
    const state = this.state(agent.session)
    state.presetId = preset.id
    state.applied = resolved
    state.manual = true
    state.manualSource = 'model'
    state.manualSeq = this.latestInstruction(agent.session).seq
    state.statusKey = undefined
    return { selection: resolved, preset: preset.id }
  }

  /**
   * Read the routing view used by the status snapshot and `list_presets`.
   *
   * @param {any} agent live agent.
   * @returns {{ selection: any, preset: Record<string, string> | undefined, decision: any, plan: boolean }} the view.
   */
  view(agent) {
    const state = this.state(agent.session)
    const live = this.readSelection(agent)
    const selection = live ?? state.applied
    // The preset this plugin actually applied wins while the session still
    // routes exactly there: an effort-only preset may resolve to an effort id
    // the declared rung does not name, and reporting the rung is the useful fact.
    const appliedHere = live !== undefined && state.applied !== undefined && sameSelection(live, state.applied)
    const preset = (appliedHere && state.presetId !== undefined ? findPreset(this.config.presets, state.presetId) : undefined)
      ?? matchPreset(this.config.presets, selection)
    return {
      selection,
      preset,
      manual: state.manual === true && state.applied !== undefined,
      manualBy: state.manualSource === 'user' ? 'user' : 'model',
      decision: state.decision === undefined
        ? undefined
        : {
          level: state.level ?? state.decision.level,
          confidence: state.decision.confidence,
          source: state.source ?? state.decision.source,
          reason: state.reason ?? state.decision.reason,
        },
      plan: this.planActive(agent),
    }
  }

  /**
   * Build the durable runtime-context snapshot when it changed.
   *
   * @param {any} agent live agent.
   * @returns {any | undefined} a user-role message, or undefined when unchanged.
   */
  statusMessage(agent) {
    const state = this.state(agent.session)
    const view = this.view(agent)
    const key = [
      view.selection?.provider ?? '',
      view.selection?.model ?? '',
      view.selection?.reasoningEffort ?? '',
      view.preset?.id ?? '',
      view.decision?.level ?? '',
      view.decision?.source ?? '',
      String(view.plan),
      String(view.manual),
    ].join('|')
    if (state.statusKey === key) return undefined
    state.statusKey = key
    const text = this.statusText(view)
    return this.deps.createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: SOURCE_KIND,
        form: 'snapshot',
        sections: [{ name: SOURCE_KIND, text }],
      },
    })
  }

  /**
   * Render the model-facing routing snapshot.
   *
   * @param {{ selection: any, preset: any, decision: any, plan: boolean }} view routing view.
   * @returns {string} the snapshot text.
   */
  statusText(view) {
    const lines = [
      '[change-model] Session routing',
      `- route: ${describeSelection(view.selection)}`,
      `- preset: ${view.preset === undefined ? 'custom (not a declared preset)' : view.preset.id}`,
    ]
    if (view.manual) {
      const who = view.manualBy === 'user' ? 'a manual selection outside this plugin' : 'a deliberate switch by the model'
      lines.push(`- decided by: ${who}${view.decision === undefined ? '' : ` (last Jev decision: ${view.decision.level})`}; the next instruction re-opens automatic shifting`)
    } else if (view.decision !== undefined) {
      lines.push(`- decided by: Jev ${view.decision.source} → ${view.decision.level} (confidence ${Number(view.decision.confidence).toFixed(2)}): ${view.decision.reason}`)
    }
    lines.push(`- plan mode: ${view.plan ? 'active' : 'inactive'}`)
    const switches = [
      ...(this.config.presetTools.enabled ? ['switch_preset'] : []),
      ...(this.config.modelTools.enabled ? ['set_model'] : []),
    ]
    lines.push(`- presets: ${this.config.presets.map((preset) => preset.id).join(', ')}${switches.length === 0 ? '' : `; switch with ${switches.join(' / ')}`}`)
    return lines.join('\n')
  }

  /**
   * Render the static policy section: the shared strategy plus the rung catalog.
   *
   * The text depends only on the configuration, so a switch never rewrites the
   * system prompt.
   *
   * @returns {string} the prompt section text.
   */
  policyText() {
    const { config } = this
    const tools = []
    if (config.presetTools.enabled) tools.push('`switch_preset` (move to a declared rung) and `list_presets` (see every rung and the current routing)')
    if (config.modelTools.enabled) tools.push('`set_model` (name a provider, model, and thinking depth directly) and `list_models` (see the catalog)')
    const lines = [
      '## Model routing',
      '',
      'This session can move between model presets and thinking depths. A preset pins a provider/model route, a reasoning effort, or both; a preset that declares only an effort keeps the current model and changes only how deeply it thinks.',
      '',
      'Rungs, cheapest first:',
      describePresets(config.presets),
      '',
      'Strategy for choosing a rung:',
      config.strategy,
    ]
    if (config.jev.enabled) {
      lines.push(
        '',
        `An automatic judge (Jev, strategy: ${config.jev.strategy}) reads your newest instruction at the start of each turn and may move the session between rungs on its own; plan mode always uses the deployment's plan rung.`,
      )
    }
    if (tools.length > 0) {
      lines.push(
        '',
        `Switch yourself when the task no longer matches the current rung: ${tools.join('; ')}. A switch applies from the next request and is recorded in the session.`,
      )
    }
    if (config.context.status) {
      lines.push('A `[change-model] Session routing` snapshot appears in the conversation whenever the route, the rung, or plan mode changes.')
    }
    return lines.join('\n')
  }

  /**
   * @returns {any} the `set_model` tool definition.
   */
  setModelTool() {
    return {
      name: 'set_model',
      description: 'Switch this session to another provider, model, or thinking depth. Use it when the task difficulty no longer matches the current routing; the change applies from the next request and is recorded in the session history.',
      parameters: {
        provider: { type: 'string', description: 'Registered provider route. Omit to keep the current provider.' },
        model: { type: 'string', description: 'Exact model id offered by that provider. Omit to keep the current model.' },
        reasoningEffort: { type: 'string', description: 'Thinking depth id offered by the selected model (for example low, medium, high, max). Pass "default" to fall back to the model default.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            applied: { type: 'boolean', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
            reasoningEffort: { type: 'string' },
            preset: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Routing switched to ${value.provider}/${value.model} (${value.reasoningEffort === undefined ? 'model default effort' : `effort=${value.reasoningEffort}`})${value.preset === undefined ? '' : `, preset ${value.preset}`}. It applies from the next request.`,
        }],
      },
      execute: async (args, exec) => {
        const agent = this.requireAgent(exec, 'set_model')
        const { selection, preset } = await this.setModel(agent, args)
        return {
          applied: true,
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          ...(preset === undefined ? {} : { preset: preset.id }),
        }
      },
    }
  }

  /**
   * @returns {any} the `list_models` tool definition.
   */
  listModelsTool() {
    return {
      name: 'list_models',
      description: 'List the provider routes and models this deployment offers, with the thinking depths each model advertises. Use it before `set_model` when you do not know an exact model id or effort id.',
      parameters: {
        provider: { type: 'string', description: 'Only describe this provider route.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            current: { type: 'string', required: true },
            models: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  provider: { type: 'string', required: true },
                  model: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  efforts: { type: 'array', items: { type: 'string' }, required: true },
                },
              },
            },
            truncated: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => {
          const lines = [`current: ${value.current}`]
          for (const entry of value.models) {
            const efforts = entry.efforts.length === 0 ? 'no declared efforts' : `efforts: ${entry.efforts.join(', ')}`
            lines.push(`- ${entry.provider}/${entry.model} — ${entry.name} (${efforts})`)
          }
          if (value.truncated) lines.push(`(truncated at ${value.models.length} models)`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      execute: async (args, exec) => {
        const agent = this.requireAgent(exec, 'list_models')
        const llm = this.ctx.get?.('llm')
        if (llm === undefined) throw new Error('the llm service is not mounted')
        const only = typeof args.provider === 'string' ? args.provider.trim() : ''
        const providers = (llm.listProviders?.() ?? []).filter((provider) => only === '' || provider.id === only)
        if (providers.length === 0) {
          throw new Error(only === '' ? 'this deployment registers no provider routes' : `no provider route named ${JSON.stringify(only)}`)
        }
        const rows = []
        let truncated = false
        for (const provider of providers) {
          let models
          try {
            models = await llm.listModels(provider.id)
          } catch (error) {
            this.log('warn', `list_models could not read provider ${provider.id}: ${errorMessage(error)}`)
            continue
          }
          for (const model of models) {
            if (rows.length >= MODEL_LIST_LIMIT) {
              truncated = true
              break
            }
            rows.push({
              provider: provider.id,
              model: model.id,
              name: model.name,
              efforts: await this.effortsOf(llm, provider.id, model.id),
            })
          }
          if (truncated) break
        }
        return {
          current: describeSelection(this.view(agent).selection),
          models: rows,
          truncated,
        }
      },
    }
  }

  /**
   * Resolve one model's advertised thinking depths, tolerating a failing adapter.
   *
   * @param {any} llm the LLM service.
   * @param {string} provider provider route.
   * @param {string} model model id.
   * @returns {Promise<string[]>} advertised effort ids.
   */
  async effortsOf(llm, provider, model) {
    try {
      const info = await llm.resolveModelInfo(provider, model)
      return (info?.reasoning?.efforts ?? []).map((effort) => effort.id)
    } catch {
      return []
    }
  }

  /**
   * @returns {any} the `switch_preset` tool definition.
   */
  switchPresetTool() {
    return {
      name: 'switch_preset',
      description: 'Move this session to one of the deployment-declared model presets (a model route, a thinking depth, or both). The change applies from the next request and is recorded in the session history.',
      parameters: {
        preset: { type: 'string', required: true, description: 'Declared preset id, for example low, medium, or high.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            applied: { type: 'boolean', required: true },
            preset: { type: 'string', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
            reasoningEffort: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Preset ${value.preset} applied: ${value.provider}/${value.model} (${value.reasoningEffort === undefined ? 'model default effort' : `effort=${value.reasoningEffort}`}). It applies from the next request.`,
        }],
      },
      execute: async (args, exec) => {
        const agent = this.requireAgent(exec, 'switch_preset')
        const { selection, preset } = await this.switchPreset(agent, args.preset)
        return {
          applied: true,
          preset,
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        }
      },
    }
  }

  /**
   * @returns {any} the `list_presets` tool definition.
   */
  listPresetsTool() {
    return {
      name: 'list_presets',
      description: 'List the preset rungs this deployment declares, the current routing, and the last automatic decision. Use it before `switch_preset` when you do not know the available ids.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            current: { type: 'string', required: true },
            preset: { type: 'string' },
            presets: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  effect: { type: 'string', required: true },
                  description: { type: 'string' },
                },
              },
            },
            decision: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const lines = [`current: ${value.current}${value.preset === undefined ? '' : ` (preset ${value.preset})`}`]
          for (const preset of value.presets) lines.push(`- ${preset.id}: ${preset.effect}${preset.description === undefined ? '' : ` — ${preset.description}`}`)
          if (value.decision !== undefined) lines.push(`last automatic decision: ${value.decision}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      execute: async (_args, exec) => {
        const agent = this.requireAgent(exec, 'list_presets')
        const { selection, preset, decision } = this.view(agent)
        return {
          current: describeSelection(selection),
          ...(preset === undefined ? {} : { preset: preset.id }),
          presets: this.config.presets.map((entry) => ({
            id: entry.id,
            effect: entry.provider === undefined
              ? `reasoningEffort=${entry.reasoningEffort}`
              : `provider=${entry.provider}, model=${entry.model}${entry.reasoningEffort === undefined ? '' : `, reasoningEffort=${entry.reasoningEffort}`}`,
            ...(entry.description === undefined ? {} : { description: entry.description }),
          })),
          ...(decision === undefined
            ? {}
            : { decision: `${decision.source} → ${decision.level} (${decision.reason})` }),
        }
      },
    }
  }

  /**
   * Require a calling agent for one tool call.
   *
   * @param {any} exec tool execution context.
   * @param {string} name tool name, for the diagnostic.
   * @returns {any} the calling agent.
   * @throws {Error} when the call has no agent.
   */
  requireAgent(exec, name) {
    const agent = exec?.agent
    if (agent === undefined) throw new Error(`${name} needs a calling agent (this call has no session to switch)`)
    return agent
  }
}
