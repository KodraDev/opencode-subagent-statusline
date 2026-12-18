import type { OpenCodeEvent, SessionInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type SubagentStatus = "running" | "done" | "error" | "interrupted" | "pending"
export type ExecutionEvent = Extract<OpenCodeEvent, {
  type: "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted"
}>

export interface Timing {
  elapsed: number
  startedAt: number | undefined
  lastAt: number
  sequence: number
  status: SubagentStatus
  known: boolean
  partial: boolean
  missingStart: boolean
  error: string | undefined
}

export function emptyTiming(): Timing {
  return {
    elapsed: 0, startedAt: undefined, lastAt: 0, sequence: -1,
    status: "pending", known: false, partial: false, missingStart: false, error: undefined,
  }
}

export function isExecution(event: { type: string }): event is ExecutionEvent {
  return event.type === "session.execution.started" || event.type === "session.execution.succeeded"
    || event.type === "session.execution.failed" || event.type === "session.execution.interrupted"
}

export function displayText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim()
}

// Reduce the ordered log and live events with the same exclusive sequence cursor.
export function advance(current: Timing, event: ExecutionEvent): Timing {
  if (event.durable.seq <= current.sequence) return current
  const next: Timing = { ...current, sequence: event.durable.seq, lastAt: event.created, error: undefined }
  if (event.type === "session.execution.started") {
    if (current.startedAt !== undefined) next.partial = true
    next.startedAt = event.created
    next.missingStart = false
    next.known = true
    next.status = "running"
    return next
  }
  next.missingStart = current.startedAt === undefined
  if (current.startedAt === undefined) next.partial = true
  else next.elapsed += Math.max(0, event.created - current.startedAt)
  next.startedAt = undefined
  next.status = event.type === "session.execution.succeeded" ? "done"
    : event.type === "session.execution.failed" ? "error" : "interrupted"
  if (event.type === "session.execution.failed") {
    const error = event.data.error
    const message = displayText(error.message) || displayText(error.type) || "Failed"
    next.error = error.status === undefined ? message : `${message} (${error.status})`
  }
  return next
}

// Snapshots describe only the latest run. Never fold them into the log cursor:
// an eventual replay must be able to replace the estimate without adding it twice.
export function projectTiming(timing: Timing, info: SessionInfo, running: boolean): Timing {
  const { busy, idle } = info.time as SessionInfo["time"] & { busy?: number }
  if (timing.startedAt !== undefined && (idle === undefined || idle < timing.startedAt)) return timing
  const active = busy !== undefined && (idle === undefined || busy > idle)
  if (active && busy > timing.lastAt) {
    return { ...timing, status: "running", startedAt: busy, known: true, partial: true, error: undefined }
  }
  if (running && !active && timing.startedAt === undefined && (busy === undefined || timing.sequence < 0)) {
    return { ...timing, status: "running", error: undefined }
  }
  if (!info.outcome) return timing
  const status = info.outcome === "succeeded" ? "done" : info.outcome === "failed" ? "error" : "interrupted"
  if (idle === undefined) return timing.sequence < 0 ? { ...timing, status } : timing
  // An idle timestamp can differ slightly from the terminal event. Preserve the
  // authoritative result (including the error) for the same execution.
  if (timing.known && !timing.missingStart && timing.startedAt === undefined && (busy === undefined || busy <= timing.lastAt || timing.lastAt === 0)) {
    if (idle <= timing.lastAt || status === timing.status) return timing
  }
  if (timing.missingStart && idle < timing.lastAt) return timing
  const start = timing.startedAt ?? busy
  if (start !== undefined && start <= idle) {
    return {
      ...timing, elapsed: timing.elapsed + idle - start, startedAt: undefined, status,
      known: true, partial: true, error: timing.missingStart ? timing.error : undefined,
    }
  }
  if (idle > timing.lastAt) return { ...timing, status, partial: true, error: undefined }
  return timing
}

export function formatDuration(timing: Timing | undefined, now: number): string {
  if (!timing?.known) return "--:--"
  const elapsed = timing.elapsed + (timing.startedAt === undefined ? 0 : Math.max(0, now - timing.startedAt))
  const seconds = Math.floor(elapsed / 1000)
  const minutes = Math.floor(seconds / 60)
  const mm = String(minutes % 60).padStart(2, "0")
  const ss = String(seconds % 60).padStart(2, "0")
  return `${timing.partial ? "~" : ""}${minutes >= 60 ? `${Math.floor(minutes / 60)}:` : ""}${mm}:${ss}`
}

// Read the old file only as a fallback. The host owns all writes and synchronizes
// the bounded store across terminals. Never persist provider error messages.
function readLegacy(): Map<string, Timing> {
  const result = new Map<string, Timing>()
  try {
    const file = join(homedir(), ".local", "share", "opencode", "subagent-statusline", "timings.json")
    const { sessions } = JSON.parse(readFileSync(file, "utf8"))
    for (const [id, value] of Object.entries<Partial<Timing> & { started?: boolean }>(sessions).slice(0, 200)) {
      if (!value?.started || typeof value.elapsed !== "number" || typeof value.sequence !== "number") continue
      result.set(id, {
        ...emptyTiming(), known: true, partial: true, elapsed: Math.max(0, value.elapsed),
        sequence: value.sequence, startedAt: typeof value.startedAt === "number" ? value.startedAt : undefined,
        status: value.status ?? "pending",
      })
    }
  } catch {
    // No previous installation, or the old cache could not be read.
  }
  return result
}

type Cache = { sessions: Record<string, Omit<Timing, "error" | "startedAt"> & { startedAt?: number }> }
let legacy: Map<string, Timing> | undefined

export function timingCache(context: Plugin.Context) {
  const [cache, update] = context.storage.store<Cache>("execution-v2", { initial: { sessions: {} } })
  return {
    read(id: string): Timing | undefined {
      const saved = cache.sessions[id]
      if (saved) return { ...emptyTiming(), ...saved }
      legacy ??= readLegacy()
      return legacy.get(id)
    },
    write(id: string, timing: Timing) {
      if (timing.sequence < 0) return
      const previous = cache.sessions[id]
      if (previous && previous.sequence >= timing.sequence && !previous.partial) return
      const { error: _, startedAt, ...value } = timing
      void update(({ sessions }) => {
        const saved = sessions[id]
        if (saved && (saved.sequence > value.sequence || (saved.sequence === value.sequence && !saved.partial))) return
        sessions[id] = startedAt === undefined ? value : { ...value, startedAt }
        const ids = Object.keys(sessions)
        if (ids.length > 200) {
          ids.sort((a, b) => sessions[a]!.lastAt - sessions[b]!.lastAt)
          for (const stale of ids.slice(0, -200)) delete sessions[stale]
        }
      }).catch(() => { /* A failed cache write must not block live tracking. */ })
    },
    remove(id: string) {
      legacy?.delete(id)
      if (cache.sessions[id]) void update(({ sessions }) => { delete sessions[id] }).catch(() => {})
    },
  }
}
