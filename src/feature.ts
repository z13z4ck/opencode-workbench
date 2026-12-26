import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { WorkbenchConfig } from "./config.js"
import { modelLabel, parseModel } from "./models.js"
import { buildWorkerPrompt } from "./prompts.js"

type Ctx = any

export type WorkerTier = "sonnet" | "opus" | "deep"

export interface GateResult {
  status: "PASS" | "FAIL" | "skipped"
  summary: string
  head?: string
  filesChanged?: number
  log?: string
}

export interface WorkerRecord {
  slug: string
  branch: string
  base: string
  worktree: string
  sessionID?: string
  parentSessionID: string
  tier: WorkerTier
  agent: string
  status: "running" | "needs-answer" | "done" | "failed"
  createdAt: number
  updatedAt: number
  verify?: string
  gate?: GateResult
  report?: string
  model?: string
  lastQuestion?: string
}

const WORKERS_KEY = "workbench:workers"
const STATS_KEY = "workbench:stats"
const EDITS_KEY = "workbench:edits"
const AUDIT_KEY = "workbench:audit"

const storageLocks = new WeakMap<object, Promise<unknown>>()

/** Serialize read-modify-write storage updates per plugin context. */
async function withStorageLock<T>(ctx: Ctx, update: () => Promise<T>): Promise<T> {
  const previous = storageLocks.get(ctx) ?? Promise.resolve()
  const run = previous.then(update, update)
  storageLocks.set(
    ctx,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

const monitors = new Set<string>()

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export function runProcess(command: string, args: string[], cwd: string, timeoutMs = 30_000): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk)
      if (stdout.length > 2_000_000) stdout = stdout.slice(-2_000_000)
    })
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 2_000_000) stderr = stderr.slice(-2_000_000)
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

async function runShell(command: string, cwd: string, timeoutMs: number): Promise<RunResult> {
  if (process.platform === "win32") return runProcess("cmd.exe", ["/d", "/s", "/c", command], cwd, timeoutMs)
  return runProcess("/bin/sh", ["-c", command], cwd, timeoutMs)
}

export async function gitRoot(directory: string): Promise<string | undefined> {
  const result = await runProcess("git", ["rev-parse", "--show-toplevel"], directory)
  if (result.code !== 0) return undefined
  const root = result.stdout.trim()
  return root || undefined
}

async function defaultBase(root: string): Promise<string> {
  const origin = await runProcess("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], root)
  if (origin.code === 0 && origin.stdout.trim()) return origin.stdout.trim()
  const current = await runProcess("git", ["rev-parse", "--abbrev-ref", "HEAD"], root)
  if (current.code === 0 && current.stdout.trim()) return current.stdout.trim()
  return "HEAD"
}

async function ensureGitExclude(root: string, pattern: string): Promise<void> {
  try {
    const pathResult = await runProcess("git", ["rev-parse", "--git-path", "info/exclude"], root, 30_000)
    if (pathResult.code !== 0) return
    const excludePath = path.resolve(root, pathResult.stdout.trim())
    const current = await fs.readFile(excludePath, "utf8").catch(() => "")
    if (current.split(/\r?\n/).includes(pattern)) return
    await fs.mkdir(path.dirname(excludePath), { recursive: true })
    await fs.appendFile(excludePath, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`, "utf8")
  } catch {
    // Excluding our worktree directory is best effort; it never blocks dispatch.
  }
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "") || "feature"
}

export async function readWorkers(ctx: Ctx): Promise<Record<string, WorkerRecord>> {
  const raw = await ctx.storage.get(WORKERS_KEY)
  return raw && typeof raw === "object" ? (raw as Record<string, WorkerRecord>) : {}
}

async function writeWorkers(ctx: Ctx, workers: Record<string, WorkerRecord>): Promise<void> {
  await ctx.storage.set(WORKERS_KEY, workers as any)
}

export interface Stats {
  consults: number
  lastConsult?: { at: number; kind: string; model: string; ok: boolean }
  featureDispatches: number
}

export async function readStats(ctx: Ctx): Promise<Stats> {
  const raw = await ctx.storage.get(STATS_KEY)
  if (!raw || typeof raw !== "object") return { consults: 0, featureDispatches: 0 }
  const obj = raw as Partial<Stats>
  return {
    consults: typeof obj.consults === "number" ? obj.consults : 0,
    ...(obj.lastConsult ? { lastConsult: obj.lastConsult } : {}),
    featureDispatches: typeof obj.featureDispatches === "number" ? obj.featureDispatches : 0,
  }
}

export async function updateStats(ctx: Ctx, update: (stats: Stats) => void): Promise<Stats> {
  const stats = await readStats(ctx)
  update(stats)
  await ctx.storage.set(STATS_KEY, stats as any)
  return stats
}

export async function recordConsult(ctx: Ctx, kind: string, model: string, ok: boolean): Promise<void> {
  await updateStats(ctx, (stats) => {
    stats.consults += 1
    stats.lastConsult = { at: Date.now(), kind, model, ok }
  })
}

export async function readEditedFiles(ctx: Ctx): Promise<Record<string, string[]>> {
  const raw = await ctx.storage.get(EDITS_KEY)
  return raw && typeof raw === "object" ? (raw as Record<string, string[]>) : {}
}

function isCountableEdit(file: string): boolean {
  const normalized = file.replaceAll("\\", "/").trim()
  if (!normalized) return false
  return (
    normalized !== ".git" &&
    !normalized.startsWith(".git/") &&
    !normalized.includes("/.git/") &&
    !normalized.endsWith("/.git")
  )
}

export function recordEdit(ctx: Ctx, sessionID: string | undefined, file: string | undefined): Promise<void> {
  if (!sessionID || !file || !isCountableEdit(file)) return Promise.resolve()
  const normalized = file.trim()
  return withStorageLock(ctx, async () => {
    const edits = await readEditedFiles(ctx)
    const current = edits[sessionID] ?? []
    if (current.includes(normalized)) return
    edits[sessionID] = [...current, normalized]
    await ctx.storage.set(EDITS_KEY, edits as any)
  })
}

export async function unreviewedEdits(ctx: Ctx): Promise<Record<string, number>> {
  const edits = await readEditedFiles(ctx)
  return Object.fromEntries(Object.entries(edits).filter(([, files]) => files.length > 0).map(([session, files]) => [session, files.length]))
}

async function readAuditState(ctx: Ctx): Promise<Record<string, boolean>> {
  const raw = await ctx.storage.get(AUDIT_KEY)
  return raw && typeof raw === "object" ? (raw as Record<string, boolean>) : {}
}

/** Successful consultation: the pending change set is reviewed and the turn's stop-audit re-arms. */
export function clearEdits(ctx: Ctx, sessionID: string | undefined): Promise<void> {
  if (!sessionID) return Promise.resolve()
  return withStorageLock(ctx, async () => {
    const edits = await readEditedFiles(ctx)
    if (sessionID in edits) {
      delete edits[sessionID]
      await ctx.storage.set(EDITS_KEY, edits as any)
    }
    const audit = await readAuditState(ctx)
    if (sessionID in audit) {
      delete audit[sessionID]
      await ctx.storage.set(AUDIT_KEY, audit as any)
    }
  })
}

/**
 * Atomically claim this turn's stop-audit hold: returns the pending files when the session has
 * at least `threshold` unreviewed edits and was not held yet this turn, marking it held.
 */
export function claimStopAudit(ctx: Ctx, sessionID: string | undefined, threshold: number): Promise<string[] | undefined> {
  if (!sessionID || threshold <= 0) return Promise.resolve(undefined)
  return withStorageLock(ctx, async () => {
    const audit = await readAuditState(ctx)
    if (audit[sessionID] === true) return undefined
    const edits = await readEditedFiles(ctx)
    const files = edits[sessionID] ?? []
    if (files.length < threshold) return undefined
    audit[sessionID] = true
    await ctx.storage.set(AUDIT_KEY, audit as any)
    return files
  })
}

/** A new real user prompt starts a new turn, so the stop-audit may hold once again. */
export function clearAuditNudged(ctx: Ctx, sessionID: string | undefined): Promise<void> {
  if (!sessionID) return Promise.resolve()
  return withStorageLock(ctx, async () => {
    const audit = await readAuditState(ctx)
    if (!(sessionID in audit)) return
    delete audit[sessionID]
    await ctx.storage.set(AUDIT_KEY, audit as any)
  })
}

export interface AssistantMessage {
  text: string
  model?: unknown
  agent?: string
}

export function extractLastAssistant(messages: unknown): AssistantMessage | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as any
    if (!message || message.type !== "assistant") continue
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n")
      .trim()
    if (text) return { text, model: message.model, agent: message.agent }
  }
  return undefined
}

export interface ParsedReport {
  kind: "DONE" | "NEEDS-ANSWER" | "unknown"
  fields: Record<string, string>
  raw: string
}

export function parseReport(text: string): ParsedReport {
  const raw = text.trim()
  const lines = raw.split(/\r?\n/)
  let kind: ParsedReport["kind"] = "unknown"
  const fields: Record<string, string> = {}
  let current: string | undefined
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === "DONE" || trimmed === "NEEDS-ANSWER") {
      kind = trimmed
      current = undefined
      continue
    }
    const match = /^([a-z][a-z0-9_-]*):\s*(.*)$/i.exec(trimmed)
    if (match) {
      current = match[1].toLowerCase()
      fields[current] = match[2]
    } else if (current && trimmed) {
      fields[current] = `${fields[current]} ${trimmed}`.trim()
    }
  }
  return { kind, fields, raw }
}

export async function runGate(input: {
  worktree: string
  branch: string
  base: string
  verify?: string
  timeoutSec: number
}): Promise<GateResult> {
  if (!input.verify || !input.verify.trim()) {
    return { status: "skipped", summary: "gate skipped: no verify command named" }
  }
  const status = await runProcess("git", ["status", "--porcelain"], input.worktree, 30_000)
  if (status.code !== 0) return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: cannot read worktree status: ${status.stderr.trim()}` }
  if (status.stdout.trim()) {
    return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: worktree has uncommitted or untracked changes` }
  }
  const head = await runProcess("git", ["rev-parse", "HEAD"], input.worktree, 30_000)
  const branchHead = await runProcess("git", ["rev-parse", input.branch], input.worktree, 30_000)
  if (head.code !== 0 || branchHead.code !== 0) {
    return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: cannot resolve branch head` }
  }
  const headSha = head.stdout.trim()
  if (headSha !== branchHead.stdout.trim()) {
    return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: worktree is not at branch head ${branchHead.stdout.trim()}` }
  }
  const diff = await runProcess("git", ["diff", "--name-only", `${input.base}...HEAD`], input.worktree, 30_000)
  const filesChanged = diff.code === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean).length : undefined
  const logDir = path.join(os.tmpdir(), "opencode-workbench", "gate")
  await fs.mkdir(logDir, { recursive: true })
  const logPath = path.join(logDir, `${input.branch.replace(/[^a-zA-Z0-9._-]+/g, "_")}.log`)
  const started = Date.now()
  const result = await runShell(input.verify, input.worktree, input.timeoutSec * 1000)
  const elapsed = Math.round((Date.now() - started) / 1000)
  const output = outputTail(result)
  await fs.appendFile(
    logPath,
    `### crew-gate: ${input.branch} @ ${headSha.slice(0, 7)} :: ${input.verify}\n${result.stdout}${result.stderr}\n`,
    "utf8",
  )
  if (result.timedOut) {
    return {
      status: "FAIL",
      summary: `GATE: FAIL ${input.branch} @ ${headSha.slice(0, 7)}: timed out after ${input.timeoutSec}s; log ${logPath}`,
      head: headSha.slice(0, 7),
      filesChanged,
      log: logPath,
    }
  }
  if (result.code !== 0) {
    const lastLine = output.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "no output"
    return {
      status: "FAIL",
      summary: `GATE: FAIL ${input.branch} @ ${headSha.slice(0, 7)}: exit ${result.code ?? "null"} in ${elapsed}s; files changed vs ${input.base}: ${filesChanged ?? "?"}; last: ${lastLine}; log ${logPath}`,
      head: headSha.slice(0, 7),
      filesChanged,
      log: logPath,
    }
  }
  return {
    status: "PASS",
    summary: `GATE: PASS ${input.branch} @ ${headSha.slice(0, 7)}: exit 0 in ${elapsed}s; files changed vs ${input.base}: ${filesChanged ?? "?"}; log ${logPath}`,
    head: headSha.slice(0, 7),
    filesChanged,
    log: logPath,
  }
}

function outputTail(result: RunResult): string {
  const combined = `${result.stdout}${result.stderr}`
  return combined.length > 4000 ? combined.slice(-4000) : combined
}

export interface DispatchInput {
  slug?: string
  brief?: string
  tier?: WorkerTier
  base?: string
  verify?: string
  sessionID?: string
  message?: string
}

export interface DispatchResult {
  ok: boolean
  content: string
  worker?: WorkerRecord
}

export async function dispatchFeature(ctx: Ctx, config: WorkbenchConfig, callerSessionID: string | undefined, input: DispatchInput): Promise<DispatchResult> {
  if (!config.feature.enabled) return { ok: false, content: "Feature workers are disabled in plugin configuration." }
  const workers = await readWorkers(ctx)

  const resumeKey = input.slug && workers[input.slug] ? input.slug : undefined
  const resumeBySession = input.sessionID
    ? Object.values(workers).find((worker) => worker.sessionID === input.sessionID)
    : undefined
  const existing = resumeKey ? workers[resumeKey] : resumeBySession
  if (existing) {
    if (!existing.sessionID) return { ok: false, content: `Worker ${existing.slug} has no session to resume.` }
    const text = (input.message ?? input.brief ?? "").trim()
    if (!text) return { ok: false, content: "Resume requires a message or brief." }
    await ctx.session.prompt({ sessionID: existing.sessionID, text })
    existing.status = "running"
    existing.updatedAt = Date.now()
    workers[existing.slug] = existing
    await writeWorkers(ctx, workers)
    void monitorWorker(ctx, config, existing.slug)
    return { ok: true, content: `Resumed worker ${existing.slug} (session ${existing.sessionID}) on ${existing.branch}.`, worker: existing }
  }

  const brief = (input.brief ?? input.message ?? "").trim()
  if (!brief) return { ok: false, content: "feature_dispatch requires a self-contained brief." }
  const slug = slugify(input.slug ?? brief.split(/\s+/).slice(0, 5).join(" "))
  if (workers[slug]) return { ok: false, content: `Worker slug ${slug} already exists; pass a different slug or resume it with message.` }
  const active = Object.values(workers).filter((worker) => worker.status === "running").length
  if (active >= config.feature.maxWorkers) {
    return { ok: false, content: `Too many running feature workers (${active}/${config.feature.maxWorkers}). Wait for one to report or raise feature.maxWorkers.` }
  }
  const tier: WorkerTier = input.tier === "sonnet" || input.tier === "deep" ? input.tier : "opus"
  const agent = tier === "sonnet" ? "feature-builder-sonnet" : tier === "deep" ? "feature-builder-deep" : "feature-builder"
  const root = await gitRoot(ctx.location.directory)
  if (!root) return { ok: false, content: "feature_dispatch requires a git repository." }
  const base = input.base?.trim() || config.feature.base || (await defaultBase(root))
  const branch = `crew/${slug}`
  const worktree = path.join(root, ".opencode", "worktrees", slug)
  await fs.mkdir(path.dirname(worktree), { recursive: true })
  await ensureGitExclude(root, ".opencode/worktrees/")
  const add = await runProcess("git", ["worktree", "add", "-b", branch, worktree, base], root, 60_000)
  if (add.code !== 0) {
    return { ok: false, content: `Could not create worktree/branch ${branch} from ${base}: ${add.stderr.trim() || "git worktree add failed"}` }
  }
  const logDir = path.join(os.tmpdir(), "opencode-workbench", "runs", slug)
  await fs.mkdir(logDir, { recursive: true })
  const prompt = buildWorkerPrompt({ slug, branch, base, worktree, tier, brief, verify: input.verify, logDir })
  let session: any
  try {
    const model = workerModelFromConfig(config, tier)
    session = await ctx.session.create({
      title: `feature: ${slug}`,
      agent,
      ...(model ? { model } : {}),
      location: { directory: worktree },
      metadata: { source: "opencode-workbench", worker: slug, branch, base, parentSessionID: callerSessionID ?? "" },
    })
    if (!session?.id) throw new Error("session create returned no id")
    await ctx.session.prompt({ sessionID: session.id, text: prompt })
  } catch (error) {
    await runProcess("git", ["worktree", "remove", "--force", worktree], root, 30_000)
    await runProcess("git", ["branch", "-D", branch], root, 30_000)
    return { ok: false, content: `Could not start worker session: ${errorText(error)}` }
  }
  const now = Date.now()
  const worker: WorkerRecord = {
    slug,
    branch,
    base,
    worktree,
    sessionID: session.id,
    parentSessionID: callerSessionID ?? "",
    tier,
    agent,
    status: "running",
    createdAt: now,
    updatedAt: now,
    ...(input.verify?.trim() ? { verify: input.verify.trim() } : {}),
  }
  workers[slug] = worker
  await writeWorkers(ctx, workers)
  await updateStats(ctx, (stats) => {
    stats.featureDispatches += 1
  })
  void monitorWorker(ctx, config, slug)
  return {
    ok: true,
    content: `Dispatched ${slug} (${tier} tier, ${agent}) on ${branch} from ${base}; worktree ${worktree}; sessionID ${session.id}. A report will arrive in this session when it finishes.`,
    worker,
  }
}

function workerModelFromConfig(config: WorkbenchConfig, tier: WorkerTier) {
  const key = tier === "sonnet" ? "worker_sonnet" : tier === "deep" ? "worker_deep" : "worker"
  return parseModel(config.models[key])
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === "string" ? error : JSON.stringify(error)
}

export async function monitorWorker(ctx: Ctx, config: WorkbenchConfig, slug: string): Promise<void> {
  const workers = await readWorkers(ctx)
  const worker = workers[slug]
  if (!worker?.sessionID) return
  const key = `${worker.sessionID}`
  if (monitors.has(key)) return
  monitors.add(key)
  try {
    await ctx.session.wait({ sessionID: worker.sessionID })
    const messages = await ctx.session.context({ sessionID: worker.sessionID })
    const assistant = extractLastAssistant(messages)
    const text = assistant?.text ?? ""
    const report = parseReport(text)
    const latest = (await readWorkers(ctx))[slug]
    if (!latest) return
    latest.updatedAt = Date.now()
    let model = "unknown"
    if (assistant?.model) {
      const parsed = parseModel(assistant.model)
      if (parsed) model = modelLabel(parsed)
    }
    latest.model = model
    latest.report = text
    if (report.kind === "DONE") {
      const gate = await runGate({
        worktree: latest.worktree,
        branch: latest.branch,
        base: latest.base,
        verify: latest.verify,
        timeoutSec: config.feature.gateTimeoutSec,
      })
      latest.gate = gate
      latest.status = gate.status === "FAIL" ? "failed" : "done"
    } else if (report.kind === "NEEDS-ANSWER") {
      latest.status = "needs-answer"
      latest.lastQuestion = report.fields.question ?? report.raw
    } else {
      latest.status = "failed"
    }
    workers[slug] = latest
    await writeWorkers(ctx, workers)
    const body = formatWorkerReport(latest, report)
    if (latest.parentSessionID) {
      try {
        await ctx.session.synthetic({
          sessionID: latest.parentSessionID,
          text: body,
          description: `feature worker report: ${slug}`,
          delivery: "steer",
          metadata: { source: "opencode-workbench", worker: slug, status: latest.status },
        } as any)
      } catch {
        try {
          await ctx.session.prompt({ sessionID: latest.parentSessionID, text: body })
        } catch {
          // Parent session may no longer exist; the stored roster still has the outcome.
        }
      }
    }
  } catch (error) {
    const latest = (await readWorkers(ctx))[slug]
    if (latest) {
      latest.status = "failed"
      latest.report = `Worker monitor failed: ${errorText(error)}`
      latest.updatedAt = Date.now()
      workers[slug] = latest
      await writeWorkers(ctx, workers)
    }
  } finally {
    monitors.delete(key)
  }
}

export function formatWorkerReport(worker: WorkerRecord, report: ParsedReport): string {
  const lines = [
    `[feature worker report: ${worker.slug}]`,
    `status: ${worker.status}`,
    `tier: ${worker.tier}`,
    `branch: ${worker.branch}`,
    `worktree: ${worker.worktree}`,
    `model actually used: ${worker.model ?? "unknown"}`,
  ]
  if (worker.gate) lines.push(`gate: ${worker.gate.summary}`)
  if (report.kind === "NEEDS-ANSWER") {
    lines.push(`question: ${report.fields.question ?? report.raw}`)
    if (report.fields.options) lines.push(`options: ${report.fields.options}`)
    if (report.fields.progress) lines.push(`progress: ${report.fields.progress}`)
  }
  if (report.fields.advisor) lines.push(`advisor: ${report.fields.advisor}`)
  if (report.fields.verified) lines.push(`verified: ${report.fields.verified}`)
  if (report.fields.open) lines.push(`open: ${report.fields.open}`)
  lines.push("", report.raw)
  return lines.join("\n")
}

export async function statusWorkers(ctx: Ctx): Promise<WorkerRecord[]> {
  const workers = await readWorkers(ctx)
  return Object.values(workers).sort((a, b) => b.updatedAt - a.updatedAt)
}

export function formatRoster(workers: WorkerRecord[]): string {
  if (workers.length === 0) return "No feature workers have been dispatched yet."
  const lines = ["| Worker | Tier | Branch | Status |", "| --- | --- | --- | --- |"]
  for (const worker of workers) {
    const gate = worker.gate ? ` (gate ${worker.gate.status})` : ""
    lines.push(`| \`${worker.slug}\` | ${worker.tier} | \`${worker.branch}\` | ${worker.status}${gate} |`)
  }
  return lines.join("\n")
}

export async function gateWorker(ctx: Ctx, config: WorkbenchConfig, slug: string, verifyOverride?: string): Promise<string> {
  const workers = await readWorkers(ctx)
  const worker = workers[slug]
  if (!worker) return `Unknown worker: ${slug}. Use feature_status to list workers.`
  const gate = await runGate({
    worktree: worker.worktree,
    branch: worker.branch,
    base: worker.base,
    verify: verifyOverride ?? worker.verify,
    timeoutSec: config.feature.gateTimeoutSec,
  })
  worker.gate = gate
  worker.updatedAt = Date.now()
  workers[slug] = worker
  await writeWorkers(ctx, workers)
  return gate.summary
}
