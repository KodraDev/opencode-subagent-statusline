import type { SessionInfo, TokenUsageInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { batch, createMemo } from "solid-js"
import { createStore, produce } from "solid-js/store"
import {
  advance, displayText, emptyTiming, isExecution, projectTiming, timingCache,
  type ExecutionEvent, type SubagentStatus, type Timing,
} from "./execution.js"

export { formatDuration, type SubagentStatus } from "./execution.js"

interface Retry {
  attempt: number
  at: number
}

export interface Subagent {
  id: string
  title: string
  depth: number
  parentTitle: string | undefined
  model: string | undefined
  status: SubagentStatus
  tokens: number
  cost: number | undefined
  timing: Timing
  error: string | undefined
  retry: Retry | undefined
}

function totalTokens(tokens: TokenUsageInfo): number {
  return Math.max(0, tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write)
}

export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.floor(tokens))
  const divisor = tokens < 999_950 ? 1000 : 1_000_000
  return `${(tokens / divisor).toFixed(1).replace(/\.0$/, "")}${divisor === 1000 ? "k" : "m"}`
}

export function formatCost(cost: number | undefined): string {
  if (cost === undefined || !Number.isFinite(cost) || cost < 0) return "—"
  if (cost === 0) return "$0.00"
  if (cost < 0.000001) return "<$0.000001"
  const decimals = cost < 0.0001 ? 6 : cost < 0.01 ? 4 : 2
  const [whole, fraction = ""] = cost.toFixed(decimals).split(".")
  return `$${whole}.${fraction.replace(/0+$/, "").padEnd(2, "0")}`
}

export function retryText(attempt: number, at: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((at - now) / 1000))
  return seconds > 0 ? `retry ${attempt} · ${seconds}s` : `retry ${attempt}`
}

// Usage counters are cumulative. A late session.get or list response must not
// replace a newer usage event, even when both have the same update timestamp.
function usage(current: SessionInfo, incoming: Pick<SessionInfo, "tokens" | "cost">) {
  return {
    tokens: totalTokens(incoming.tokens) >= totalTokens(current.tokens) ? incoming.tokens : current.tokens,
    cost: Math.max(incoming.cost, current.cost),
  }
}

const rank: Record<SubagentStatus, number> = { running: 0, error: 1, pending: 2, interrupted: 3, done: 4 }
const concurrency = 4

export function createSubagentTracker(context: Plugin.Context, sessionID: string) {
  const controller = new AbortController()
  const request = { signal: controller.signal }
  const cache = timingCache(context)
  const [state, setState] = createStore<{
    sessions: Record<string, SessionInfo>
    timing: Record<string, Timing>
    retries: Record<string, Retry | undefined>
    loading: boolean
    error: boolean
  }>({ sessions: {}, timing: {}, retries: {}, loading: false, error: false })
  const deleted = new Set<string>()
  const createdDuringDiscovery = new Set<string>()
  const queue = new Set<string>()
  const reading = new Map<string, ExecutionEvent[]>()
  const rescan = new Set<string>()
  const retries = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> }>()
  const syncing = new Set<string>()
  const dirty = new Set<string>()
  let refreshAgain = false
  let disposed = false

  const belongs = (id: string) => id === sessionID || state.sessions[id] !== undefined
  const active = (id: string) => !disposed && !deleted.has(id) && state.sessions[id] !== undefined

  function remember(info: SessionInfo) {
    if (disposed || deleted.has(info.id) || info.id === sessionID) return
    const current = state.sessions[info.id]
    if (current) {
      const newer = current.time.updated <= info.time.updated ? info : current
      setState("sessions", info.id, { ...newer, ...usage(current, info) })
      return
    }
    setState("sessions", info.id, info)
    const saved = cache.read(info.id)
    if (saved) setState("timing", info.id, saved)
    if (!saved || saved.partial || saved.status === "error" || saved.status === "running"
      || !info.time.idle || info.time.idle > saved.lastAt || context.data.session.status(info.id) === "running") {
      enqueue(info.id)
    }
  }

  async function syncInfo(id: string) {
    if (!active(id)) return
    if (syncing.has(id)) {
      dirty.add(id)
      return
    }
    syncing.add(id)
    try {
      do {
        dirty.delete(id)
        try {
          const info = await context.client.session.get({ sessionID: id }, request)
          if (active(id)) remember(info)
        } catch {
          // The next step, idle event or reconnect refreshes this snapshot.
        }
      } while (active(id) && dirty.has(id))
    } finally {
      syncing.delete(id)
      dirty.delete(id)
    }
  }

  function clearRetry(id: string) {
    const retry = retries.get(id)
    if (retry) clearTimeout(retry.timer)
    retries.delete(id)
  }

  function scheduleRetry(id: string) {
    const attempts = (retries.get(id)?.attempts ?? 0) + 1
    clearRetry(id)
    if (!active(id) || attempts > 4) return
    const timer = setTimeout(() => enqueue(id), 1000 * 2 ** (attempts - 1))
    retries.set(id, { attempts, timer })
  }

  // New clients moved session.log under experimental. Older OpenCode 2 clients
  // expose only the original method.
  type Log = typeof context.client.session.log
  const client = context.client as typeof context.client & { experimental?: { session?: { log?: Log } } }
  const log = client.experimental?.session?.log ?? client.session.log

  async function replay(id: string, live: ExecutionEvent[]) {
    const saved = cache.read(id)
    // Error text is transient: replay failed sessions to recover the reason.
    const incremental = saved && !saved.partial && saved.status !== "error" && !rescan.has(id)
    let timing = incremental ? saved : emptyTiming()
    try {
      for await (const event of log({
        sessionID: id, follow: false, ...(incremental ? { after: saved.sequence } : {}),
      }, request)) {
        if (!active(id)) return
        if (!isExecution(event)) continue
        if (timing.sequence < 0 && saved && event.durable.seq > saved.sequence) timing = saved
        timing = advance(timing, event)
      }
      if (!active(id)) return
      if (saved && timing.sequence < saved.sequence) timing = saved
      rescan.delete(id)
      // Events delivered while the log was streaming can straddle its watermark.
      // Folding only newer sequences preserves both the prefix and the live tail.
      for (const event of live) timing = advance(timing, event)
      const current = state.timing[id]
      if (current && (current.sequence > timing.sequence || (current.sequence === timing.sequence &&
        ((!current.partial && timing.partial) || (current.error && !timing.error))))) {
        timing = current
      } else if (timing.sequence >= 0) {
        setState("timing", id, timing)
      }
      cache.write(id, timing)
      if (state.sessions[id]?.outcome && (timing.sequence < 0 || !timing.known)) scheduleRetry(id)
      else clearRetry(id)
    } catch {
      if (!active(id)) return
      // A cursor rejected by the server needs a fresh read, not the same cursor.
      if (incremental) rescan.add(id)
      const current = state.timing[id]
      if (current && current.sequence > (saved?.sequence ?? -1)) cache.write(id, { ...current, partial: true })
      scheduleRetry(id)
    }
  }

  function enqueue(id: string) {
    if (!active(id)) return
    queue.add(id)
    pump()
  }

  function pump() {
    for (const id of queue) {
      if (disposed || reading.size >= concurrency) return
      if (reading.has(id)) continue
      queue.delete(id)
      if (!active(id)) continue
      const live: ExecutionEvent[] = []
      reading.set(id, live)
      void replay(id, live).finally(() => {
        reading.delete(id)
        pump()
      })
    }
  }

  function forget(id: string) {
    clearRetry(id)
    rescan.delete(id)
    queue.delete(id)
    setState(produce((draft) => {
      delete draft.sessions[id]
      delete draft.timing[id]
      delete draft.retries[id]
    }))
  }

  function remove(id: string) {
    if (deleted.has(id)) return
    deleted.add(id)
    cache.remove(id)
    for (const child of Object.values(state.sessions)) {
      if (child.parentID === id) remove(child.id)
    }
    forget(id)
  }

  async function refresh() {
    if (disposed) return
    if (state.loading) {
      refreshAgain = true
      return
    }
    createdDuringDiscovery.clear()
    setState("loading", true)
    const found = new Set<string>()
    const parents = [sessionID]
    let failed = false

    function discover(info: SessionInfo) {
      if (deleted.has(info.id) || info.id === sessionID || found.has(info.id)) return
      found.add(info.id)
      const existing = belongs(info.id)
      remember(info)
      if (existing) enqueue(info.id)
      parents.push(info.id)
    }

    async function listChildren(parentID: string) {
      let cursor: string | undefined
      const cursors = new Set<string>()
      do {
        const page = await context.client.session.list({ parentID, limit: 100, order: "desc", ...(cursor ? { cursor } : {}) }, request)
        if (disposed || deleted.has(parentID)) return
        batch(() => {
          for (const info of page.data) {
            if (info.parentID === parentID) discover(info)
          }
        })
        cursor = page.cursor.next ?? undefined
        if (cursor && cursors.has(cursor)) throw new Error("Repeated session cursor")
        if (cursor) cursors.add(cursor)
      } while (cursor)
    }

    // Large families normally share a directory. Index a bounded number of
    // directory pages once, accepting only children reachable from this root.
    // Fall back to parent filters for mixed locations or incomplete pages.
    async function indexDirectory() {
      const directory = state.sessions[parents[0]!]!.location.directory
      if (!parents.every(id => state.sessions[id]?.location.directory === directory)) return false
      const children = new Map<string, SessionInfo[]>()
      const indexed = new Set<string>()
      let cursor: string | undefined
      for (let pageNumber = 0; pageNumber < concurrency; pageNumber++) {
        const page = await context.client.session.list({ directory, limit: 100, ...(cursor ? { cursor } : {}) }, request)
        if (disposed) return false
        for (const info of page.data) {
          if (!info.parentID) continue
          indexed.add(info.id)
          const siblings = children.get(info.parentID) ?? []
          siblings.push(info)
          children.set(info.parentID, siblings)
        }
        cursor = page.cursor.next ?? undefined
        if (!cursor) {
          if (!parents.every(id => indexed.has(id))) return false
          batch(() => {
            for (const id of parents) {
              if (!deleted.has(id)) for (const child of children.get(id) ?? []) discover(child)
            }
          })
          return true
        }
      }
      return false
    }

    let attemptedIndex = false
    while (!disposed && parents.length > 0) {
      if (!attemptedIndex && parents.length >= 8) {
        attemptedIndex = true
        if (await indexDirectory().catch(() => false)) break
      }
      const results = await Promise.allSettled(parents.splice(0, concurrency).map(listChildren))
      if (results.some((result) => result.status === "rejected")) failed = true
    }
    if (disposed) return
    batch(() => {
      if (!failed) {
        for (const id of Object.keys(state.sessions)) {
          if (!found.has(id) && !createdDuringDiscovery.has(id)) forget(id)
        }
      }
      setState("error", failed)
      setState("loading", false)
    })
    deleted.clear()
    createdDuringDiscovery.clear()
    if (refreshAgain) {
      refreshAgain = false
      void refresh()
    }
  }

  const unsubscribe = context.data.listen(({ details: event }) => {
    if (disposed) return
    if (event.type === "server.connected") {
      void refresh()
      return
    }
    if (event.type === "session.deleted") {
      const id = event.data.sessionID
      if (state.loading || belongs(id)) batch(() => remove(id))
      if (!state.loading) deleted.clear()
      return
    }
    if (event.type === "session.created") {
      const { data } = event
      if (!data.parentID || !belongs(data.parentID) || deleted.has(data.parentID) || deleted.has(data.sessionID)) return
      if (state.loading) createdDuringDiscovery.add(data.sessionID)
      remember({
        id: data.sessionID,
        parentID: data.parentID,
        projectID: data.projectID,
        location: data.location,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: event.created, updated: event.created },
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.agent !== undefined ? { agent: data.agent } : {}),
      })
      return
    }
    if (!("sessionID" in event.data) || typeof event.data.sessionID !== "string") return
    const id = event.data.sessionID
    const current = state.sessions[id]
    if (!current || deleted.has(id)) return
    if (isExecution(event)) {
      reading.get(id)?.push(event)
      const before = state.timing[id] ?? emptyTiming()
      const next = advance(before, event)
      if (next === before) return
      batch(() => {
        setState("timing", id, next)
        setState("retries", id, undefined)
      })
      // Preserve live data even when the sidebar closes before replay finishes.
      // A provisional entry never becomes an exclusive replay cursor.
      cache.write(id, { ...next, partial: true })
      if (event.type !== "session.execution.started") {
        void syncInfo(id)
        enqueue(id)
      }
      return
    }
    if (event.type === "session.status") {
      const status = event.data.status
      setState("retries", id, status.type === "retry" ? { attempt: status.attempt, at: status.next } : undefined)
      return
    }
    if (event.type === "session.retry.scheduled") {
      setState("retries", id, { attempt: event.data.attempt, at: event.data.at })
      return
    }
    if (event.type === "session.idle" || event.type === "session.step.ended") {
      if (event.type === "session.idle") setState("retries", id, undefined)
      void syncInfo(id)
      return
    }
    if (event.type === "session.usage.updated") {
      setState("sessions", id, usage(current, event.data))
      return
    }
    if (event.created < current.time.updated) return
    if (event.type === "session.renamed") setState("sessions", id, "title", event.data.title)
    else if (event.type === "session.agent.selected") setState("sessions", id, "agent", event.data.agent)
    else if (event.type === "session.model.selected") setState("sessions", id, "model", event.data.model)
    else return
    setState("sessions", id, "time", "updated", event.created)
  })

  const freeModels = createMemo(() => {
    const free = new Set<string>()
    for (const model of context.data.location.model.list(context.location) ?? []) {
      if (model.cost.length && model.cost.every(price =>
        price.input === 0 && price.output === 0 && price.cache.read === 0 && price.cache.write === 0)) {
        free.add(`${model.providerID}/${model.id}`)
      }
    }
    return free
  })

  const rows = createMemo<Subagent[]>(() => {
    const sessions = Object.values(state.sessions)
    return sessions.map((snapshot) => {
      const cached = context.data.session.get(snapshot.id)
      const info = cached && cached.time.updated >= snapshot.time.updated ? cached : snapshot
      const timing = projectTiming(state.timing[info.id] ?? emptyTiming(), info, context.data.session.status(info.id) === "running")
      const combined = cached ? usage(snapshot, cached) : snapshot
      const model = info.model
      const free = model && freeModels().has(`${model.providerID}/${model.id}`)
      const parent = info.parentID && state.sessions[info.parentID]
      let depth = 0
      let ancestor = parent
      while (ancestor && depth < sessions.length) {
        depth++
        ancestor = ancestor.parentID && state.sessions[ancestor.parentID]
      }
      return {
        id: info.id,
        title: displayText(info.title ?? "") || "Subagent",
        depth,
        parentTitle: parent ? displayText(parent.title ?? "") || "Subagent" : undefined,
        model: model && displayText(model.id),
        status: timing.status,
        tokens: totalTokens(combined.tokens),
        cost: combined.cost > 0 || free ? combined.cost : undefined,
        timing,
        error: timing.status === "error" ? timing.error : undefined,
        retry: timing.status === "running" ? state.retries[info.id] : undefined,
        created: info.time.created,
      }
    }).sort((a, b) => rank[a.status] - rank[b.status] || b.created - a.created || a.id.localeCompare(b.id))
  })

  void refresh()
  return {
    rows,
    loading: () => state.loading,
    error: () => state.error,
    refresh,
    dispose() {
      disposed = true
      unsubscribe()
      controller.abort()
      queue.clear()
      for (const id of retries.keys()) clearRetry(id)
    },
  }
}
