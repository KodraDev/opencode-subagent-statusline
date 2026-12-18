import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, Index, onCleanup, Show } from "solid-js"
import {
  createSubagentTracker, formatCost, formatDuration, formatTokens, retryText,
  type Subagent, type SubagentStatus,
} from "./subagents.js"

interface Options {
  maxItems: number
  maxHeight: number
  compact: boolean
  showTokens: boolean
}

function limit(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(50, Math.max(1, Math.floor(value))) : fallback
}

function readOptions(options: Plugin.Context["options"]): Options {
  return {
    maxItems: limit(options.maxItems, 3),
    maxHeight: limit(options.maxHeight, 12),
    compact: options.compact === true,
    showTokens: options.showTokens !== false,
  }
}

const icons: Record<SubagentStatus, string> = {
  running: "●",
  done: "✓",
  error: "×",
  interrupted: "‖",
  pending: "○",
}

const statuses: SubagentStatus[] = ["running", "error", "pending", "interrupted", "done"]

function summarize(rows: readonly Subagent[]) {
  const counts = { running: 0, done: 0, error: 0, interrupted: 0, pending: 0 }
  let tokens = 0
  let cost = 0
  let incomplete = false
  for (const row of rows) {
    counts[row.status]++
    tokens += row.tokens
    if (row.cost === undefined) incomplete = true
    else cost += row.cost
  }
  return { counts, tokens, cost: incomplete && !cost ? undefined : cost, incomplete }
}

function title(row: Subagent) {
  if (row.depth === 0) return row.title
  return `↳${row.depth > 1 ? row.depth : ""} ${row.title}`
}

function hasMeta(row: Subagent) {
  return row.error !== undefined || row.retry !== undefined || !!row.model
}

function SubagentPanel(props: { context: Plugin.Context; sessionID: string; options: Options }) {
  const { context } = props
  // A choice made in the panel wins over the configured default and survives restarts.
  const [preferences, updatePreferences] = context.storage.store<{ compact?: boolean }>("preferences", { initial: {} })
  const options = {
    get compact() { return preferences.compact ?? props.options.compact },
    get maxItems() { return props.options.maxItems },
    get maxHeight() { return props.options.maxHeight },
    get showTokens() { return props.options.showTokens },
  }
  const toggleCompact = () => {
    const next = !options.compact
    void updatePreferences((draft) => { draft.compact = next }).catch(() => {})
  }
  const tracker = createSubagentTracker(context, props.sessionID)
  const theme = () => context.theme
  const [now, setNow] = createSignal(Date.now())
  const [expanded, setExpanded] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const summary = createMemo(() => summarize(tracker.rows()))
  const count = (status: SubagentStatus) => summary().counts[status]
  const ticking = createMemo(() => count("running") > 0 || tracker.rows().some(row => row.retry !== undefined))
  const visibleLimit = () => Math.max(options.maxItems, count("running"))
  const canExpand = () => tracker.rows().length > visibleLimit()
  const visible = createMemo(() => expanded() ? tracker.rows() : tracker.rows().slice(0, visibleLimit()))
  const height = createMemo(() => {
    const lines = options.compact ? visible().length : visible().reduce((n, row) => n + (hasMeta(row) ? 3 : 2), 0)
    return Math.min(lines, options.maxHeight)
  })

  const color = (status: SubagentStatus) => {
    if (status === "running") return theme().text.feedback.warning.base
    if (status === "done") return theme().text.feedback.success.base
    if (status === "error") return theme().text.feedback.error.base
    return theme().text.muted
  }
  const usage = (value: Pick<Subagent, "tokens" | "cost"> & { incomplete?: boolean }, short = false) => {
    const cost = `${value.incomplete && value.cost !== undefined ? "≥" : ""}${formatCost(value.cost)}`
    if (!options.showTokens) return cost
    return `${formatTokens(value.tokens)}${short ? "" : " tokens"} · ${cost}`
  }
  const duration = (row: Subagent) => formatDuration(row.timing, row.status === "running" ? now() : Date.now())
  const retry = (row: Subagent) => row.retry && `↻ ${retryText(row.retry.attempt, row.retry.at, now())}`
  const toggle = () => { setExpanded(value => !value) }

  function open(sessionID: string) {
    context.ui.router.navigate({ type: "session", sessionID })
  }

  async function details(id: string) {
    const row = tracker.rows().find(item => item.id === id)
    if (!row) return
    const confirmed = await context.ui.dialog.confirm({
      title: "Subagent details",
      message: [
        row.title,
        row.depth > 0 && `Depth ${row.depth}${row.parentTitle ? ` · Parent: ${row.parentTitle}` : ""}`,
        `${icons[row.status]} ${row.status} · ${duration(row)} · ${usage(row)}`,
        row.model && `Model: ${row.model}`,
        row.error && `Error: ${row.error}`,
        row.retry && `Retry ${row.retry.attempt} at ${new Date(row.retry.at).toLocaleTimeString()}`,
      ].filter(Boolean).join("\n"),
      label: { confirm: "Open session", cancel: "Close" },
    })
    if (confirmed) open(id)
  }

  async function browse() {
    const id = await context.ui.dialog.select<string>({
      title: "Browse subagents",
      placeholder: "Search subagents",
      options: tracker.rows().map(row => ({
        title: title(row),
        value: row.id,
        footer: `${icons[row.status]} ${row.status}`,
      })),
      actions: [{ bind: "f3", title: "Details", onTrigger: id => { void details(id) } }],
    })
    if (id) open(id)
  }

  context.keymap.layer(() => ({
    commands: [
      {
        id: "subagent-statusline.browse",
        title: "Browse subagents",
        group: "Subagents",
        palette: true,
        enabled: () => tracker.rows().length > 0,
        run: browse,
      },
      {
        id: "subagent-statusline.toggle",
        title: expanded() ? "Collapse subagent list" : "Expand subagent list",
        group: "Subagents",
        palette: true,
        enabled: canExpand,
        run: toggle,
      },
      {
        id: "subagent-statusline.compact",
        title: options.compact ? "Show detailed subagent view" : "Show compact subagent view",
        group: "Subagents",
        palette: true,
        enabled: () => tracker.rows().length > 0,
        run: toggleCompact,
      },
      {
        id: "subagent-statusline.retry",
        title: "Retry loading subagents",
        group: "Subagents",
        palette: true,
        enabled: () => tracker.error() && !tracker.loading(),
        run: tracker.refresh,
      },
    ],
  }))

  createEffect(() => {
    if (!tracker.loading() || tracker.rows().length || tracker.error()) {
      setLoading(false)
      return
    }
    const timer = setTimeout(() => setLoading(true), 300)
    onCleanup(() => clearTimeout(timer))
  })
  createEffect(() => {
    if (!ticking()) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  onCleanup(tracker.dispose)

  return (
    <Show when={tracker.rows().length > 0 || tracker.error() || loading()}>
      <box flexShrink={0} minWidth={0} marginBottom={1}>
        <box flexDirection="row" justifyContent="space-between">
          <text fg={theme().text.base}><b>Subagents</b>{tracker.rows().length ? ` ${tracker.rows().length}` : ""}</text>
          <Show when={tracker.rows().length > 0}>
            <box flexDirection="row" gap={1}>
              <text fg={theme().text.action.primary.base} selectable={false} onMouseUp={toggleCompact}>
                {options.compact ? "Detailed" : "Compact"}
              </text>
              <text fg={theme().text.action.primary.base} selectable={false} onMouseUp={() => { void browse() }}>Browse</text>
            </box>
          </Show>
        </box>
        <Show when={loading()}>
          <text fg={theme().text.muted}>Loading…</text>
        </Show>
        <Show when={tracker.rows().length > 0}>
          <box flexDirection="row" flexWrap="wrap" columnGap={2}>
            <For each={statuses.filter(status => count(status) > 0)}>
              {status => (
                <text fg={color(status)}>
                  {icons[status]} {count(status)} {status === "error" && count(status) > 1 ? "errors" : status}
                </text>
              )}
            </For>
          </box>
          <text fg={theme().text.muted} wrapMode="word">Total {usage(summary())}</text>
        </Show>
        <Show when={tracker.error()}>
          <text
            fg={theme().text.feedback.error.base}
            wrapMode="word"
            selectable={false}
            onMouseUp={() => { void tracker.refresh() }}
          >
            {tracker.loading() ? "Retrying…" : "Could not load subagents · retry"}
          </text>
        </Show>
        <Show when={visible().length > 0}>
          <scrollbox
            height={height()}
            flexShrink={0}
            minWidth={0}
            marginTop={options.compact ? 0 : 1}
            scrollX={false}
            focusable={false}
          >
            <Index each={visible()}>
              {row => (
                <box minWidth={0} flexShrink={0} paddingLeft={Math.min(3, row().depth)}>
                  <box flexDirection="row" gap={1} minWidth={0}>
                    <text fg={color(row().status)} flexShrink={0}>{icons[row().status]}</text>
                    <text
                      fg={row().status === "error" ? color("error") : theme().text.base}
                      truncate
                      wrapMode="none"
                      flexGrow={1}
                      minWidth={0}
                      selectable={false}
                      onMouseUp={() => open(row().id)}
                    >
                      {title(row())}
                    </text>
                    <Show when={options.compact}>
                      <text fg={row().retry ? color("running") : theme().text.muted} flexShrink={0} wrapMode="none">
                        {retry(row()) ?? duration(row())}
                      </text>
                    </Show>
                    <text
                      fg={theme().text.action.primary.base}
                      flexShrink={0}
                      selectable={false}
                      onMouseUp={() => { void details(row().id) }}
                    >…</text>
                  </box>
                  <Show when={!options.compact}>
                    <text fg={theme().text.muted} paddingLeft={2} wrapMode="none" truncate minWidth={0}>
                      ◷ {duration(row())} · {usage(row(), true)}
                    </text>
                    <Show when={hasMeta(row())}>
                      <text
                        fg={row().error ? color("error") : row().retry ? color("running") : theme().text.muted}
                        paddingLeft={2}
                        wrapMode="none"
                        truncate
                        minWidth={0}
                      >
                        {row().error ? `× ${row().error}` : retry(row()) ?? row().model}
                      </text>
                    </Show>
                  </Show>
                </box>
              )}
            </Index>
          </scrollbox>
        </Show>
        <Show when={canExpand()}>
          <text fg={theme().text.action.primary.base} marginTop={options.compact ? 0 : 1} selectable={false} onMouseUp={toggle}>
            {expanded() ? "Show fewer" : `+${tracker.rows().length - visible().length} more`}
          </text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "kodradev-opencode-subagent-statusline",
  setup(context) {
    const options = readOptions(context.options)
    return context.ui.slot({
      prepend: "sidebar.content",
      render: (input) => (
        <Show when={input.sessionID} keyed>
          {(sessionID) => <SubagentPanel context={context} sessionID={sessionID} options={options} />}
        </Show>
      ),
    })
  },
})
