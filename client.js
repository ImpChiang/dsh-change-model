/**
 * Web UI half of dsh-change-model.
 *
 * Two compact selects in the composer tool row choose which declared preset
 * plans and which one executes in this session. The selection is written
 * through the Host `/stage` command, so the UI and the agent share one code
 * path and the choice is recorded in the session log like any other command.
 *
 * The bundle ships no styling framework: every rule uses `--dsw-alias-*` theme
 * tokens, so light/dark switching and host restyling keep working.
 *
 * @module dsh-change-model/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-change-model',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    /** Dictionary namespace owned by this plugin. */
    const NS = 'change-model'

    const zh = {
      'stage.planner': '规划模型',
      'stage.coder': '工作模型',
      'stage.label': '模型分工',
      'stage.select': '选择模型',
      'stage.pending': '应用中…',
      'stage.failed': '切换失败：',
      'stage.unsupported': '当前会话不支持切换',
    }

    const en = {
      'stage.planner': 'Planner',
      'stage.coder': 'Coder',
      'stage.label': 'Model roles',
      'stage.select': 'Choose a model',
      'stage.pending': 'Applying…',
      'stage.failed': 'Switch failed: ',
      'stage.unsupported': 'This session cannot switch models',
    }

    /** Styles are rendered as an element so unmounting removes them. */
    const styles = {
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        minWidth: 0,
      },
      field: {
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        minWidth: 0,
      },
      caption: {
        color: 'var(--dsw-alias-text-secondary)',
        fontSize: '11px',
        lineHeight: 1,
        whiteSpace: 'nowrap',
      },
      select: {
        appearance: 'none',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-secondary)',
        borderRadius: '6px',
        color: 'var(--dsw-alias-text-primary)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: '18px',
        maxWidth: '148px',
        minWidth: 0,
        padding: '1px 6px',
        textOverflow: 'ellipsis',
      },
      error: {
        color: 'var(--dsw-alias-text-danger)',
        fontSize: '11px',
        maxWidth: '220px',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
    }

    /**
     * Parse the `/stage` summary line.
     *
     * @param {string} text host summary: `planner: a; coder: b; presets: c=C, d=D`.
     * @returns {{ planner?: string, coder?: string, presets: Array<{ id: string, label: string }> }} parsed state.
     */
    function parseSummary(text) {
      const result = { presets: [] }
      for (const part of String(text ?? '').split(';')) {
        const entry = /^\s*(planner|coder|presets):\s*(.*)$/u.exec(part)
        if (entry === null) continue
        const [, key, value] = entry
        if (key === 'presets') {
          for (const item of value.split(',')) {
            const pair = /^\s*([^=]+)=(.+?)\s*$/u.exec(item)
            if (pair !== null) result.presets.push({ id: pair[1].trim(), label: pair[2].trim() })
          }
          continue
        }
        const id = value.trim()
        if (id !== '' && !id.startsWith('(')) result[key] = id
      }
      return result
    }

    /**
     * One labelled select.
     *
     * @param {{ caption: string, value: string, options: Array<{ id: string, label: string }>, disabled: boolean, onChange: (id: string) => void }} props
     * @returns {any} the element.
     */
    function StageSelect({ caption, value, options, disabled, onChange }) {
      return h('label', { style: styles.field }, [
        h('span', { key: 'caption', style: styles.caption }, caption),
        h(
          'select',
          {
            key: 'select',
            style: styles.select,
            value,
            disabled,
            'aria-label': caption,
            title: caption,
            onChange: (event) => onChange(event.target.value),
          },
          options.map((option) => h('option', { key: option.id, value: option.id }, option.label)),
        ),
      ])
    }

    /**
     * The composer control: two selects, one for each stage.
     *
     * Reading uses the plugin's read-only route and writing uses `/stage`. The
     * split matters: every command execution appends `command/run` and
     * `command/done`, and the Chat view renders those as visible rows, so a
     * control that read by running the command would leave a row in the
     * transcript every time a session opened. A user-initiated change *should*
     * be visible, which is why writing keeps the command.
     *
     * @param {{ sessionId: string, exec: (line: string) => Promise<any>, t: (key: string) => string }} props
     * @returns {any} the element.
     */
    function StageControl({ sessionId, exec, t }) {
      const [presets, setPresets] = useState([])
      const [planner, setPlanner] = useState('')
      const [coder, setCoder] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const mounted = useRef(true)

      useEffect(() => {
        mounted.current = true
        fetch(`/change-model/stage?session=${encodeURIComponent(sessionId)}`, { credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((state) => {
            if (!mounted.current || state?.ok !== true) return
            if (Array.isArray(state.presets)) setPresets(state.presets)
            if (typeof state.planner === 'string') setPlanner(state.planner)
            if (typeof state.coder === 'string') setCoder(state.coder)
          })
          .catch(() => {})
        return () => {
          mounted.current = false
        }
      }, [sessionId])

      const apply = useCallback(
        async (stage, id) => {
          setBusy(true)
          setError('')
          try {
            const result = await exec(`/stage ${stage}=${id}`)
            if (result?.ok !== true) {
              setError(t('stage.failed') + (result?.error?.message ?? 'unknown error'))
              return
            }
            if (result.value?.result?.kind === 'error') {
              setError(t('stage.failed') + String(result.value?.result?.text ?? ''))
              return
            }
            const parsed = parseSummary(result.value?.result?.text)
            if (parsed.presets.length > 0) setPresets(parsed.presets)
            if (parsed.planner !== undefined) setPlanner(parsed.planner)
            if (parsed.coder !== undefined) setCoder(parsed.coder)
          } catch (cause) {
            setError(t('stage.failed') + String(cause?.message ?? cause))
          } finally {
            if (mounted.current) setBusy(false)
          }
        },
        [exec, t],
      )

      if (presets.length < 2) return null
      const options = presets
      return h('div', { style: styles.row, 'data-change-model': 'stage' }, [
        h(StageSelect, {
          key: 'planner',
          caption: t('stage.planner'),
          value: planner,
          options,
          disabled: busy,
          onChange: (id) => {
            setPlanner(id)
            void apply('planner', id)
          },
        }),
        h(StageSelect, {
          key: 'coder',
          caption: t('stage.coder'),
          value: coder,
          options,
          disabled: busy,
          onChange: (id) => {
            setCoder(id)
            void apply('coder', id)
          },
        }),
        error === '' ? null : h('span', { key: 'error', style: styles.error, title: error }, error),
      ])
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'change-model: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: 'change-model-stage',
              order: 5,
              locale: NS,
              inject: (sessionId) => ({
                exec: (line) => ctx.remote.commands.execute(sessionId, line, []),
              }),
            },
            (props) =>
              h(StageControl, {
                sessionId: props.sessionId,
                exec: props.exec,
                t,
              }),
          ),
        )
      },
    }
  },
})
