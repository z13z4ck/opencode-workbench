import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { modelLabel, parseModel } from "./models.js";
import { buildWorkerPrompt, formatActivityAge, workerActivityTime, workerLogCell, workerStatusCell } from "./prompts.js";
import { redactSecrets } from "./redact.js";
const WORKERS_KEY = "workbench:workers";
const STATS_KEY = "workbench:stats";
const EDITS_KEY = "workbench:edits";
const AUDIT_KEY = "workbench:audit";
const storageLocks = new WeakMap();
/** Serialize read-modify-write storage updates per plugin context. */
async function withStorageLock(ctx, update) {
    const previous = storageLocks.get(ctx) ?? Promise.resolve();
    const run = previous.then(update, update);
    storageLocks.set(ctx, run.then(() => undefined, () => undefined));
    return run;
}
const contextStates = new WeakMap();
function stateFor(ctx) {
    let state = contextStates.get(ctx);
    if (!state) {
        state = {
            monitors: new Map(),
            hotActivity: new Map(),
            lastPersist: new Map(),
            lifecycle: new Map(),
            workerSessions: new Set(),
            disposed: false,
        };
        contextStates.set(ctx, state);
    }
    return state;
}
async function withWorkerLifecycle(ctx, slug, task) {
    const state = stateFor(ctx);
    const previous = state.lifecycle.get(slug) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    state.lifecycle.set(slug, tail);
    void tail.then(() => {
        if (state.lifecycle.get(slug) === tail)
            state.lifecycle.delete(slug);
    });
    return run;
}
function attemptIdOf(worker) {
    return typeof worker.attemptId === "number" && Number.isFinite(worker.attemptId) ? worker.attemptId : 0;
}
function workerActivityOf(worker) {
    for (const value of [worker.lastActivityAt, worker.updatedAt, worker.createdAt]) {
        if (typeof value === "number" && Number.isFinite(value))
            return value;
    }
    return Date.now();
}
function defaultLogDir(slug) {
    return path.join(os.tmpdir(), "opencode-workbench", "runs", slug);
}
function noteHotActivity(ctx, sessionID, at = Date.now()) {
    if (!sessionID)
        return;
    const state = stateFor(ctx);
    const previous = state.hotActivity.get(sessionID) ?? 0;
    if (at > previous)
        state.hotActivity.set(sessionID, at);
}
const ACTIVITY_PERSIST_THROTTLE_MS = 100;
async function persistActivity(ctx, sessionID, at) {
    noteHotActivity(ctx, sessionID, at);
    const state = stateFor(ctx);
    const last = state.lastPersist.get(sessionID) ?? 0;
    if (at - last < ACTIVITY_PERSIST_THROTTLE_MS)
        return;
    state.lastPersist.set(sessionID, at);
    await withStorageLock(ctx, async () => {
        const workers = await readWorkers(ctx);
        let changed = false;
        for (const worker of Object.values(workers)) {
            if (worker.sessionID !== sessionID || worker.status !== "running")
                continue;
            worker.lastActivityAt = Math.max(worker.lastActivityAt ?? 0, at);
            worker.updatedAt = Math.max(worker.updatedAt ?? 0, at);
            workers[worker.slug] = worker;
            changed = true;
        }
        if (changed)
            await writeWorkers(ctx, workers);
    });
}
/** Record live activity for a session; hot in memory and throttled to storage. Fail-open for callers. */
export async function recordWorkerActivity(ctx, sessionID, at = Date.now()) {
    if (!sessionID)
        return;
    const state = stateFor(ctx);
    if (state.disposed || !state.workerSessions.has(sessionID))
        return;
    try {
        await persistActivity(ctx, sessionID, at);
    }
    catch {
        // Activity tracking must never break the host hooks.
    }
}
function summarizeToolInput(input) {
    let raw = "";
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const obj = input;
        const primary = ["command", "cmd", "path", "filePath", "pattern", "query", "url", "description"].find((key) => typeof obj[key] === "string" && String(obj[key]).trim() !== "");
        raw = primary ? String(obj[primary]) : JSON.stringify(obj);
    }
    else if (typeof input === "string") {
        raw = input;
    }
    else if (input !== undefined) {
        raw = String(input);
    }
    const redacted = redactSecrets(raw).text.replace(/\s+/g, " ").trim();
    return redacted.length > 400 ? `${redacted.slice(0, 397)}...` : redacted;
}
export function activityLogPath(worker) {
    return path.join(worker.logDir?.trim() || defaultLogDir(worker.slug), "activity.jsonl");
}
/** Append one sanitized tool lifecycle entry to the worker's run directory and update its pending tool. Fail-open. */
export async function recordWorkerToolActivity(ctx, sessionID, phase, event = {}) {
    if (!sessionID)
        return;
    const state = stateFor(ctx);
    if (state.disposed || !state.workerSessions.has(sessionID))
        return;
    try {
        const tool = typeof event.tool === "string" && event.tool.trim() ? event.tool.trim() : "unknown";
        const at = Date.now();
        let slug = "";
        let attemptId = 0;
        let logDir = "";
        let summary = "";
        await withStorageLock(ctx, async () => {
            const workers = await readWorkers(ctx);
            const worker = Object.values(workers).find((item) => item.sessionID === sessionID && item.status === "running");
            if (!worker)
                return;
            slug = worker.slug;
            attemptId = attemptIdOf(worker);
            logDir = worker.logDir?.trim() || defaultLogDir(worker.slug);
            if (phase === "start") {
                summary = summarizeToolInput(event.input);
                worker.pendingTool = { name: tool, summary, at };
            }
            else if (!worker.pendingTool || worker.pendingTool.name === tool) {
                summary = worker.pendingTool?.summary ?? "";
                delete worker.pendingTool;
            }
            worker.updatedAt = Math.max(worker.updatedAt ?? 0, at);
            workers[worker.slug] = worker;
            await writeWorkers(ctx, workers);
        });
        if (!slug)
            return;
        const entry = { at, slug, attempt: attemptId, phase, tool };
        if (summary)
            entry.input = summary;
        if (phase === "finish" && event.status !== undefined)
            entry.status = String(event.status);
        if (phase === "finish" && event.error !== undefined)
            entry.error = summarizeToolInput(event.error);
        await fs.mkdir(logDir, { recursive: true });
        await fs.appendFile(activityLogPath({ logDir, slug }), `${JSON.stringify(entry)}\n`, "utf8");
    }
    catch {
        // Activity journaling must never break tool execution or hooks.
    }
}
export function stopMonitor(ctx, slug) {
    const state = contextStates.get(ctx);
    if (!state)
        return;
    const handle = state.monitors.get(slug);
    if (!handle)
        return;
    state.monitors.delete(slug);
    handle.controller.abort();
}
export function disposeMonitors(ctx) {
    const state = contextStates.get(ctx);
    if (!state)
        return;
    state.disposed = true;
    for (const handle of state.monitors.values())
        handle.controller.abort();
    state.monitors.clear();
    state.hotActivity.clear();
    state.lastPersist.clear();
    state.workerSessions.clear();
}
export function activeMonitorCount(ctx) {
    return contextStates.get(ctx)?.monitors.size ?? 0;
}
function sleep(ms, signal) {
    if (signal.aborted)
        return Promise.resolve();
    return new Promise((resolve) => {
        let timer;
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
function withTimeout(promise, ms, signal, fallback) {
    if (signal.aborted)
        return Promise.resolve(fallback);
    return new Promise((resolve) => {
        let settled = false;
        let timer;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            resolve(value);
        };
        const onAbort = () => finish(fallback);
        timer = setTimeout(() => finish(fallback), ms);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then((value) => finish(value), () => finish(fallback));
    });
}
function sessionUpdatedAt(session) {
    const updated = session?.time?.updated;
    if (typeof updated === "number" && Number.isFinite(updated))
        return updated;
    if (updated instanceof Date) {
        const ms = updated.getTime();
        return Number.isFinite(ms) ? ms : undefined;
    }
    if (typeof updated === "string") {
        const ms = Date.parse(updated);
        return Number.isFinite(ms) ? ms : undefined;
    }
    if (updated && typeof updated === "object") {
        const candidate = updated.epochMillis ?? updated.millis ?? updated.value;
        if (typeof candidate === "number" && Number.isFinite(candidate))
            return candidate;
    }
    return undefined;
}
async function transitionAttempt(ctx, slug, attemptId, update) {
    if (contextStates.get(ctx)?.disposed)
        return undefined;
    return withStorageLock(ctx, async () => {
        if (contextStates.get(ctx)?.disposed)
            return undefined;
        const workers = await readWorkers(ctx);
        const worker = workers[slug];
        if (!worker)
            return undefined;
        if (worker.status !== "running")
            return undefined;
        if (attemptIdOf(worker) !== attemptId)
            return undefined;
        update(worker);
        worker.updatedAt = Date.now();
        workers[slug] = worker;
        await writeWorkers(ctx, workers);
        return worker;
    });
}
export function runProcess(command, args, cwd, timeoutMs = 30_000) {
    return new Promise((resolve) => {
        const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);
        child.stdout?.on("data", (chunk) => {
            stdout += String(chunk);
            if (stdout.length > 2_000_000)
                stdout = stdout.slice(-2_000_000);
        });
        child.stderr?.on("data", (chunk) => {
            stderr += String(chunk);
            if (stderr.length > 2_000_000)
                stderr = stderr.slice(-2_000_000);
        });
        child.on("error", (error) => {
            clearTimeout(timer);
            resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr, timedOut });
        });
    });
}
async function runShell(command, cwd, timeoutMs) {
    if (process.platform === "win32")
        return runProcess("cmd.exe", ["/d", "/s", "/c", command], cwd, timeoutMs);
    return runProcess("/bin/sh", ["-c", command], cwd, timeoutMs);
}
export async function gitRoot(directory) {
    const result = await runProcess("git", ["rev-parse", "--show-toplevel"], directory);
    if (result.code !== 0)
        return undefined;
    const root = result.stdout.trim();
    return root || undefined;
}
async function defaultBase(root) {
    const origin = await runProcess("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], root);
    if (origin.code === 0 && origin.stdout.trim())
        return origin.stdout.trim();
    const current = await runProcess("git", ["rev-parse", "--abbrev-ref", "HEAD"], root);
    if (current.code === 0 && current.stdout.trim())
        return current.stdout.trim();
    return "HEAD";
}
async function ensureGitExclude(root, pattern) {
    try {
        const pathResult = await runProcess("git", ["rev-parse", "--git-path", "info/exclude"], root, 30_000);
        if (pathResult.code !== 0)
            return;
        const excludePath = path.resolve(root, pathResult.stdout.trim());
        const current = await fs.readFile(excludePath, "utf8").catch(() => "");
        if (current.split(/\r?\n/).includes(pattern))
            return;
        await fs.mkdir(path.dirname(excludePath), { recursive: true });
        await fs.appendFile(excludePath, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`, "utf8");
    }
    catch {
        // Excluding our worktree directory is best effort; it never blocks dispatch.
    }
}
export function slugify(input) {
    return input
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48)
        .replace(/-+$/g, "") || "feature";
}
export async function readWorkers(ctx) {
    const raw = await ctx.storage.get(WORKERS_KEY);
    return raw && typeof raw === "object" ? raw : {};
}
async function writeWorkers(ctx, workers) {
    await ctx.storage.set(WORKERS_KEY, workers);
}
export async function readStats(ctx) {
    const raw = await ctx.storage.get(STATS_KEY);
    if (!raw || typeof raw !== "object")
        return { consults: 0, featureDispatches: 0 };
    const obj = raw;
    return {
        consults: typeof obj.consults === "number" ? obj.consults : 0,
        ...(obj.lastConsult ? { lastConsult: obj.lastConsult } : {}),
        featureDispatches: typeof obj.featureDispatches === "number" ? obj.featureDispatches : 0,
    };
}
export async function updateStats(ctx, update) {
    const stats = await readStats(ctx);
    update(stats);
    await ctx.storage.set(STATS_KEY, stats);
    return stats;
}
export async function recordConsult(ctx, kind, model, ok) {
    await updateStats(ctx, (stats) => {
        stats.consults += 1;
        stats.lastConsult = { at: Date.now(), kind, model, ok };
    });
}
export async function readEditedFiles(ctx) {
    const raw = await ctx.storage.get(EDITS_KEY);
    return raw && typeof raw === "object" ? raw : {};
}
function isCountableEdit(file) {
    const normalized = file.replaceAll("\\", "/").trim();
    if (!normalized)
        return false;
    return (normalized !== ".git" &&
        !normalized.startsWith(".git/") &&
        !normalized.includes("/.git/") &&
        !normalized.endsWith("/.git"));
}
export function recordEdit(ctx, sessionID, file) {
    if (!sessionID || !file || !isCountableEdit(file))
        return Promise.resolve();
    const normalized = file.trim();
    return withStorageLock(ctx, async () => {
        const edits = await readEditedFiles(ctx);
        const current = edits[sessionID] ?? [];
        if (current.includes(normalized))
            return;
        edits[sessionID] = [...current, normalized];
        await ctx.storage.set(EDITS_KEY, edits);
    });
}
export async function unreviewedEdits(ctx) {
    const edits = await readEditedFiles(ctx);
    return Object.fromEntries(Object.entries(edits).filter(([, files]) => files.length > 0).map(([session, files]) => [session, files.length]));
}
async function readAuditState(ctx) {
    const raw = await ctx.storage.get(AUDIT_KEY);
    return raw && typeof raw === "object" ? raw : {};
}
/** Successful consultation: the pending change set is reviewed and the turn's stop-audit re-arms. */
export function clearEdits(ctx, sessionID) {
    if (!sessionID)
        return Promise.resolve();
    return withStorageLock(ctx, async () => {
        const edits = await readEditedFiles(ctx);
        if (sessionID in edits) {
            delete edits[sessionID];
            await ctx.storage.set(EDITS_KEY, edits);
        }
        const audit = await readAuditState(ctx);
        if (sessionID in audit) {
            delete audit[sessionID];
            await ctx.storage.set(AUDIT_KEY, audit);
        }
    });
}
/**
 * Atomically claim this turn's stop-audit hold: returns the pending files when the session has
 * at least `threshold` unreviewed edits and was not held yet this turn, marking it held.
 */
export function claimStopAudit(ctx, sessionID, threshold) {
    if (!sessionID || threshold <= 0)
        return Promise.resolve(undefined);
    return withStorageLock(ctx, async () => {
        const audit = await readAuditState(ctx);
        if (audit[sessionID] === true)
            return undefined;
        const edits = await readEditedFiles(ctx);
        const files = edits[sessionID] ?? [];
        if (files.length < threshold)
            return undefined;
        audit[sessionID] = true;
        await ctx.storage.set(AUDIT_KEY, audit);
        return files;
    });
}
/** A new real user prompt starts a new turn, so the stop-audit may hold once again. */
export function clearAuditNudged(ctx, sessionID) {
    if (!sessionID)
        return Promise.resolve();
    return withStorageLock(ctx, async () => {
        const audit = await readAuditState(ctx);
        if (!(sessionID in audit))
            return;
        delete audit[sessionID];
        await ctx.storage.set(AUDIT_KEY, audit);
    });
}
export function extractLastAssistant(messages) {
    if (!Array.isArray(messages))
        return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!message || message.type !== "assistant")
            continue;
        const content = Array.isArray(message.content) ? message.content : [];
        const text = content
            .filter((part) => part && part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("\n")
            .trim();
        if (text)
            return { text, model: message.model, agent: message.agent };
    }
    return undefined;
}
export function parseReport(text) {
    const raw = text.trim();
    const lines = raw.split(/\r?\n/);
    let kind = "unknown";
    const fields = {};
    let current;
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === "DONE" || trimmed === "NEEDS-ANSWER") {
            kind = trimmed;
            current = undefined;
            continue;
        }
        const match = /^([a-z][a-z0-9_-]*):\s*(.*)$/i.exec(trimmed);
        if (match) {
            current = match[1].toLowerCase();
            fields[current] = match[2];
        }
        else if (current && trimmed) {
            fields[current] = `${fields[current]} ${trimmed}`.trim();
        }
    }
    return { kind, fields, raw };
}
export async function runGate(input) {
    if (!input.verify || !input.verify.trim()) {
        return { status: "skipped", summary: "gate skipped: no verify command named" };
    }
    const status = await runProcess("git", ["status", "--porcelain"], input.worktree, 30_000);
    if (status.code !== 0)
        return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: cannot read worktree status: ${status.stderr.trim()}` };
    if (status.stdout.trim()) {
        return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: worktree has uncommitted or untracked changes` };
    }
    const head = await runProcess("git", ["rev-parse", "HEAD"], input.worktree, 30_000);
    const branchHead = await runProcess("git", ["rev-parse", input.branch], input.worktree, 30_000);
    if (head.code !== 0 || branchHead.code !== 0) {
        return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: cannot resolve branch head` };
    }
    const headSha = head.stdout.trim();
    if (headSha !== branchHead.stdout.trim()) {
        return { status: "FAIL", summary: `GATE: FAIL ${input.branch}: worktree is not at branch head ${branchHead.stdout.trim()}` };
    }
    const diff = await runProcess("git", ["diff", "--name-only", `${input.base}...HEAD`], input.worktree, 30_000);
    const filesChanged = diff.code === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean).length : undefined;
    const logDir = path.join(os.tmpdir(), "opencode-workbench", "gate");
    await fs.mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, `${input.branch.replace(/[^a-zA-Z0-9._-]+/g, "_")}.log`);
    const started = Date.now();
    const result = await runShell(input.verify, input.worktree, input.timeoutSec * 1000);
    const elapsed = Math.round((Date.now() - started) / 1000);
    const output = outputTail(result);
    await fs.appendFile(logPath, `### crew-gate: ${input.branch} @ ${headSha.slice(0, 7)} :: ${input.verify}\n${result.stdout}${result.stderr}\n`, "utf8");
    if (result.timedOut) {
        return {
            status: "FAIL",
            summary: `GATE: FAIL ${input.branch} @ ${headSha.slice(0, 7)}: timed out after ${input.timeoutSec}s; log ${logPath}`,
            head: headSha.slice(0, 7),
            filesChanged,
            log: logPath,
        };
    }
    if (result.code !== 0) {
        const lastLine = output.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "no output";
        return {
            status: "FAIL",
            summary: `GATE: FAIL ${input.branch} @ ${headSha.slice(0, 7)}: exit ${result.code ?? "null"} in ${elapsed}s; files changed vs ${input.base}: ${filesChanged ?? "?"}; last: ${lastLine}; log ${logPath}`,
            head: headSha.slice(0, 7),
            filesChanged,
            log: logPath,
        };
    }
    return {
        status: "PASS",
        summary: `GATE: PASS ${input.branch} @ ${headSha.slice(0, 7)}: exit 0 in ${elapsed}s; files changed vs ${input.base}: ${filesChanged ?? "?"}; log ${logPath}`,
        head: headSha.slice(0, 7),
        filesChanged,
        log: logPath,
    };
}
function outputTail(result) {
    const combined = `${result.stdout}${result.stderr}`;
    return combined.length > 4000 ? combined.slice(-4000) : combined;
}
export async function dispatchFeature(ctx, config, callerSessionID, input) {
    if (!config.feature.enabled)
        return { ok: false, content: "Feature workers are disabled in plugin configuration." };
    const workers = await readWorkers(ctx);
    const resumeKey = input.slug && workers[input.slug] ? input.slug : undefined;
    const resumeBySession = input.sessionID
        ? Object.values(workers).find((worker) => worker.sessionID === input.sessionID)
        : undefined;
    const existing = resumeKey ? workers[resumeKey] : resumeBySession;
    if (existing) {
        if (!existing.sessionID)
            return { ok: false, content: `Worker ${existing.slug} has no session to resume.` };
        const text = (input.message ?? input.brief ?? "").trim();
        if (!text)
            return { ok: false, content: "Resume requires a message or brief." };
        return withWorkerLifecycle(ctx, existing.slug, async () => {
            const now = Date.now();
            const outcome = await withStorageLock(ctx, async () => {
                const currentWorkers = await readWorkers(ctx);
                const current = currentWorkers[existing.slug];
                if (!current?.sessionID)
                    return { kind: "missing" };
                if (current.status !== "running") {
                    const running = Object.values(currentWorkers).filter((item) => item.slug !== current.slug && item.status === "running").length;
                    if (running >= config.feature.maxWorkers) {
                        return { kind: "full", running };
                    }
                }
                const wasStalled = current.status === "stalled";
                const pendingTool = current.pendingTool;
                current.attemptId = attemptIdOf(current) + 1;
                current.status = "running";
                current.updatedAt = now;
                current.lastActivityAt = now;
                current.logDir = current.logDir || defaultLogDir(current.slug);
                delete current.gate;
                delete current.report;
                delete current.lastQuestion;
                delete current.model;
                delete current.pendingTool;
                currentWorkers[current.slug] = current;
                await writeWorkers(ctx, currentWorkers);
                const state = stateFor(ctx);
                state.hotActivity.set(current.sessionID, now);
                state.workerSessions.add(current.sessionID);
                return { kind: "ok", worker: current, wasStalled, pendingTool };
            });
            if (outcome.kind === "missing")
                return { ok: false, content: `Worker ${existing.slug} no longer exists.` };
            if (outcome.kind === "full") {
                return {
                    ok: false,
                    content: `Too many running feature workers (${outcome.running}/${config.feature.maxWorkers}). Wait for one to report, cancel one with feature_cancel or raise feature.maxWorkers.`,
                };
            }
            const resumed = outcome.worker;
            let resumeText = text;
            if (outcome.wasStalled) {
                const recovery = ["[opencode-workbench recovery] Your previous attempt stalled and its session was interrupted."];
                if (outcome.pendingTool) {
                    recovery.push(`The last tool call in flight was ${outcome.pendingTool.name}: ${outcome.pendingTool.summary}. Do NOT retry that same call blindly; use a different approach first (prefer native read/grep/glob tools instead of the same shell pipeline).`);
                }
                recovery.push("Check the committed worktree state first and do not redo committed work.", "");
                resumeText = `${recovery.join("\n")}${text}`;
            }
            stopMonitor(ctx, resumed.slug);
            try {
                await ctx.session.prompt({ sessionID: resumed.sessionID, text: resumeText });
            }
            catch (error) {
                await transitionAttempt(ctx, resumed.slug, attemptIdOf(resumed), (worker) => {
                    worker.status = "failed";
                    worker.report = `Resume failed: ${errorText(error)}`;
                    worker.lastActivityAt = Date.now();
                });
                return { ok: false, content: `Could not resume worker ${resumed.slug}: ${errorText(error)}` };
            }
            void monitorWorker(ctx, config, resumed.slug, attemptIdOf(resumed));
            return {
                ok: true,
                content: `Resumed worker ${resumed.slug} (session ${resumed.sessionID}) on ${resumed.branch} as attempt ${attemptIdOf(resumed)}.`,
                worker: resumed,
            };
        });
    }
    const brief = (input.brief ?? input.message ?? "").trim();
    if (!brief)
        return { ok: false, content: "feature_dispatch requires a self-contained brief." };
    const verifyRaw = (input.verify ?? "").trim();
    if (!verifyRaw) {
        return {
            ok: false,
            content: "feature_dispatch requires verify: pass the full verification command the gate should re-run, or 'none exist' when no meaningful check exists.",
        };
    }
    const verify = /^none exist$/i.test(verifyRaw) ? undefined : verifyRaw;
    const slug = slugify(input.slug ?? brief.split(/\s+/).slice(0, 5).join(" "));
    if (workers[slug])
        return { ok: false, content: `Worker slug ${slug} already exists; pass a different slug or resume it with message.` };
    const active = Object.values(workers).filter((worker) => worker.status === "running").length;
    if (active >= config.feature.maxWorkers) {
        return { ok: false, content: `Too many running feature workers (${active}/${config.feature.maxWorkers}). Wait for one to report or raise feature.maxWorkers.` };
    }
    const tier = input.tier === "sonnet" || input.tier === "deep" ? input.tier : "opus";
    const agent = tier === "sonnet" ? "feature-builder-sonnet" : tier === "deep" ? "feature-builder-deep" : "feature-builder";
    const root = await gitRoot(ctx.location.directory);
    if (!root)
        return { ok: false, content: "feature_dispatch requires a git repository." };
    const base = input.base?.trim() || config.feature.base || (await defaultBase(root));
    const branch = `crew/${slug}`;
    const worktree = path.join(root, ".opencode", "worktrees", slug);
    await fs.mkdir(path.dirname(worktree), { recursive: true });
    await ensureGitExclude(root, ".opencode/worktrees/");
    const add = await runProcess("git", ["worktree", "add", "-b", branch, worktree, base], root, 60_000);
    if (add.code !== 0) {
        return { ok: false, content: `Could not create worktree/branch ${branch} from ${base}: ${add.stderr.trim() || "git worktree add failed"}` };
    }
    const logDir = defaultLogDir(slug);
    await fs.mkdir(logDir, { recursive: true });
    const prompt = buildWorkerPrompt({ slug, branch, base, worktree, tier, brief, verify, logDir });
    let session;
    try {
        const model = workerModelFromConfig(config, tier);
        session = await ctx.session.create({
            title: `feature: ${slug}`,
            agent,
            ...(model ? { model } : {}),
            location: { directory: worktree },
            metadata: { source: "opencode-workbench", worker: slug, branch, base, parentSessionID: callerSessionID ?? "" },
        });
        if (!session?.id)
            throw new Error("session create returned no id");
        await ctx.session.prompt({ sessionID: session.id, text: prompt });
    }
    catch (error) {
        if (session?.id) {
            try {
                await ctx.session.interrupt({ sessionID: session.id, resume: false });
            }
            catch {
                // Best effort; the session is removed below when supported.
            }
            try {
                await ctx.session.remove?.({ sessionID: session.id });
            }
            catch {
                // The session may not be removable; the worktree cleanup below still runs.
            }
        }
        await runProcess("git", ["worktree", "remove", "--force", worktree], root, 30_000);
        await runProcess("git", ["branch", "-D", branch], root, 30_000);
        return { ok: false, content: `Could not start worker session: ${errorText(error)}` };
    }
    const now = Date.now();
    const worker = {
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
        attemptId: 1,
        lastActivityAt: now,
        logDir,
        ...(verify ? { verify } : {}),
    };
    const registered = await withStorageLock(ctx, async () => {
        const state = stateFor(ctx);
        if (state.disposed)
            return { ok: false, content: "Plugin is shutting down; worker was not registered." };
        const currentWorkers = await readWorkers(ctx);
        if (currentWorkers[slug]) {
            return { ok: false, content: `Worker slug ${slug} already exists; pass a different slug or resume it with message.` };
        }
        const running = Object.values(currentWorkers).filter((item) => item.status === "running").length;
        if (running >= config.feature.maxWorkers) {
            return { ok: false, content: `Too many running feature workers (${running}/${config.feature.maxWorkers}). Wait for one to report or raise feature.maxWorkers.` };
        }
        currentWorkers[slug] = worker;
        await writeWorkers(ctx, currentWorkers);
        state.hotActivity.set(session.id, now);
        state.workerSessions.add(session.id);
        return { ok: true };
    });
    if (!registered.ok) {
        try {
            await ctx.session.interrupt({ sessionID: session.id, resume: false });
        }
        catch {
            // Best effort; the untracked session is removed below when supported.
        }
        try {
            await ctx.session.remove?.({ sessionID: session.id });
        }
        catch {
            // The session may not be removable; the worktree cleanup below still runs.
        }
        await runProcess("git", ["worktree", "remove", "--force", worktree], root, 30_000);
        await runProcess("git", ["branch", "-D", branch], root, 30_000);
        return { ok: false, content: registered.content };
    }
    await updateStats(ctx, (stats) => {
        stats.featureDispatches += 1;
    });
    void monitorWorker(ctx, config, slug, 1);
    return {
        ok: true,
        content: `Dispatched ${slug} (${tier} tier, ${agent}) on ${branch} from ${base}; worktree ${worktree}; sessionID ${session.id}. A report will arrive in this session when it finishes.`,
        worker,
    };
}
function workerModelFromConfig(config, tier) {
    const key = tier === "sonnet" ? "worker_sonnet" : tier === "deep" ? "worker_deep" : "worker";
    return parseModel(config.models[key]);
}
function errorText(error) {
    if (error instanceof Error)
        return error.message;
    return typeof error === "string" ? error : JSON.stringify(error);
}
function stallDurationLabel(seconds) {
    if (seconds >= 60)
        return `${Math.round(seconds / 60)} min`;
    return `${seconds}s`;
}
async function notifyParent(ctx, worker, report) {
    if (!worker.parentSessionID)
        return;
    const body = formatWorkerReport(worker, report);
    try {
        await ctx.session.synthetic({
            sessionID: worker.parentSessionID,
            text: body,
            description: `feature worker report: ${worker.slug}`,
            delivery: "steer",
            metadata: { source: "opencode-workbench", worker: worker.slug, status: worker.status },
        });
    }
    catch {
        try {
            await ctx.session.prompt({ sessionID: worker.parentSessionID, text: body });
        }
        catch {
            // Parent session may no longer exist; the stored roster still has the outcome.
        }
    }
}
export async function cancelWorker(ctx, input) {
    const slug = input.slug?.trim();
    const sessionID = input.sessionID?.trim();
    if (!slug && !sessionID)
        return { ok: false, content: "feature_cancel requires `slug` or `session_id`." };
    const initialWorkers = await readWorkers(ctx);
    const initial = (slug ? initialWorkers[slug] : undefined) ??
        (sessionID ? Object.values(initialWorkers).find((item) => item.sessionID === sessionID) : undefined);
    if (!initial) {
        return {
            ok: false,
            content: slug ? `Unknown worker: ${slug}. Use feature_status to list workers.` : `Unknown worker session: ${sessionID}.`,
        };
    }
    return withWorkerLifecycle(ctx, initial.slug, async () => {
        const result = await withStorageLock(ctx, async () => {
            const workers = await readWorkers(ctx);
            const worker = (slug ? workers[slug] : undefined) ??
                (sessionID ? Object.values(workers).find((item) => item.sessionID === sessionID) : undefined) ??
                workers[initial.slug];
            if (!worker)
                return { ok: false, content: `Unknown worker: ${initial.slug}. Use feature_status to list workers.` };
            if (worker.status !== "running") {
                return { ok: false, content: `Worker ${worker.slug} is not running (status: ${worker.status}).`, worker };
            }
            worker.attemptId = attemptIdOf(worker) + 1;
            worker.status = "cancelled";
            worker.updatedAt = Date.now();
            workers[worker.slug] = worker;
            await writeWorkers(ctx, workers);
            return { ok: true, worker };
        });
        if (!result.ok || !result.worker)
            return result;
        stopMonitor(ctx, result.worker.slug);
        let interrupted = false;
        if (result.worker.sessionID) {
            try {
                await ctx.session.interrupt({ sessionID: result.worker.sessionID, resume: false });
                interrupted = true;
            }
            catch {
                // Best effort: the worker record is already cancelled and its slot is free.
            }
        }
        return {
            ok: true,
            content: `Cancelled worker ${result.worker.slug} (session ${result.worker.sessionID ?? "none"}) on ${result.worker.branch}${interrupted ? "; interrupted its session." : "."}`,
            worker: result.worker,
        };
    });
}
export async function monitorWorker(ctx, config, slug, expectedAttemptId) {
    const registration = await withStorageLock(ctx, async () => {
        const state = stateFor(ctx);
        if (state.disposed)
            return undefined;
        const workers = await readWorkers(ctx);
        const worker = workers[slug];
        if (!worker?.sessionID)
            return undefined;
        if (worker.status !== "running")
            return undefined;
        const attemptId = attemptIdOf(worker);
        if (expectedAttemptId !== undefined && attemptId !== expectedAttemptId)
            return undefined;
        const existing = state.monitors.get(slug);
        if (existing) {
            if (existing.attemptId === attemptId)
                return undefined;
            state.monitors.delete(slug);
            existing.controller.abort();
        }
        const handle = { slug, sessionID: worker.sessionID, attemptId, controller: new AbortController() };
        state.monitors.set(slug, handle);
        state.workerSessions.add(worker.sessionID);
        return { handle, worker, initialActivity: workerActivityOf(worker) };
    });
    if (!registration)
        return;
    const { handle, worker, initialActivity } = registration;
    const { sessionID, attemptId, controller } = handle;
    const signal = controller.signal;
    const state = stateFor(ctx);
    const timeoutSec = config.feature.workerStallTimeoutSec;
    const timeoutMs = timeoutSec * 1000;
    const pollMs = Math.max(25, Math.min(1_000, Math.floor(timeoutMs / 5)));
    let lastActivityAt = initialActivity;
    const hotStart = state.hotActivity.get(sessionID);
    if (hotStart !== undefined && hotStart > lastActivityAt)
        lastActivityAt = hotStart;
    const waitState = {};
    const waitPromise = Promise.resolve()
        .then(() => ctx.session.wait({ sessionID }))
        .then(() => ({ kind: "resolved" }), (error) => ({ kind: "rejected", error }));
    const waitSignal = waitPromise.then((outcome) => {
        waitState.outcome = outcome;
        return outcome;
    });
    let stalled = false;
    let outcome;
    let pendingGet;
    try {
        for (;;) {
            if (signal.aborted)
                return;
            if (waitState.outcome) {
                outcome = waitState.outcome;
                break;
            }
            if (typeof ctx.session?.get === "function") {
                if (!pendingGet) {
                    const request = Promise.resolve().then(() => ctx.session.get({ sessionID }));
                    pendingGet = request;
                    const clear = () => {
                        if (pendingGet === request)
                            pendingGet = undefined;
                    };
                    void request.then(clear, clear);
                }
                const session = await withTimeout(pendingGet, pollMs, signal, undefined);
                try {
                    const updated = sessionUpdatedAt(session);
                    if (updated !== undefined && updated > lastActivityAt) {
                        lastActivityAt = updated;
                        await persistActivity(ctx, sessionID, updated).catch(() => { });
                    }
                }
                catch {
                    // A failed get is not proof of staleness; hooks still count and timeout remains the backstop.
                }
            }
            const hot = state.hotActivity.get(sessionID);
            if (hot !== undefined && hot > lastActivityAt)
                lastActivityAt = hot;
            if (signal.aborted)
                return;
            if (waitState.outcome) {
                outcome = waitState.outcome;
                break;
            }
            const now = Date.now();
            const hotAfter = state.hotActivity.get(sessionID);
            if (hotAfter !== undefined && hotAfter > lastActivityAt)
                lastActivityAt = hotAfter;
            if (now - lastActivityAt >= timeoutMs) {
                stalled = true;
                break;
            }
            await Promise.race([sleep(pollMs, signal), waitSignal]);
        }
        if (signal.aborted)
            return;
        if (stalled) {
            await withWorkerLifecycle(ctx, slug, async () => {
                if (signal.aborted)
                    return;
                const last = Math.max(lastActivityAt, state.hotActivity.get(sessionID) ?? 0);
                const logDir = worker.logDir || defaultLogDir(slug);
                const duration = stallDurationLabel(timeoutSec);
                const currentWorker = (await readWorkers(ctx))[slug];
                const pending = currentWorker?.pendingTool;
                const pendingLine = pending ? ` Pending tool: ${pending.name}: ${pending.summary}.` : "";
                const message = `Worker ${slug} stalled: no activity for ${duration} (session ${sessionID}). Its session was interrupted to free the worker slot.${pendingLine} Worktree: ${worker.worktree}. Activity log: ${activityLogPath({ logDir, slug })}. Run log: ${logDir}. Inspect the worktree and log, then resume with feature_send.`;
                const finalized = await transitionAttempt(ctx, slug, attemptId, (current) => {
                    current.status = "stalled";
                    current.report = message;
                    current.lastActivityAt = Math.max(current.lastActivityAt ?? 0, last);
                    current.logDir = current.logDir || logDir;
                });
                if (!finalized)
                    return;
                try {
                    await ctx.session.interrupt({ sessionID, resume: false });
                }
                catch {
                    // Best effort: the worker is already marked stalled and its slot is free.
                }
                if (signal.aborted)
                    return;
                await notifyParent(ctx, finalized, { kind: "unknown", fields: {}, raw: message });
            });
            return;
        }
        if (outcome?.kind === "rejected") {
            const error = outcome.error;
            await transitionAttempt(ctx, slug, attemptId, (current) => {
                current.status = "failed";
                current.report = `Worker monitor failed: ${errorText(error)}`;
                current.lastActivityAt = Date.now();
            });
            return;
        }
        if (outcome?.kind !== "resolved")
            return;
        const messages = await ctx.session.context({ sessionID });
        if (signal.aborted)
            return;
        const assistant = extractLastAssistant(messages);
        const text = assistant?.text ?? "";
        const report = parseReport(text);
        let model = "unknown";
        if (assistant?.model) {
            const parsed = parseModel(assistant.model);
            if (parsed)
                model = modelLabel(parsed);
        }
        const current = (await readWorkers(ctx))[slug];
        if (signal.aborted)
            return;
        if (!current || current.status !== "running" || attemptIdOf(current) !== attemptId)
            return;
        let gate;
        if (report.kind === "DONE") {
            gate = await runGate({
                worktree: current.worktree,
                branch: current.branch,
                base: current.base,
                verify: current.verify,
                timeoutSec: config.feature.gateTimeoutSec,
            });
            if (signal.aborted)
                return;
        }
        const finalized = await transitionAttempt(ctx, slug, attemptId, (latest) => {
            latest.model = model;
            latest.report = text;
            latest.lastActivityAt = Math.max(latest.lastActivityAt ?? 0, Date.now());
            if (gate) {
                latest.gate = gate;
                latest.status = gate.status === "FAIL" ? "failed" : "done";
            }
            else if (report.kind === "NEEDS-ANSWER") {
                latest.status = "needs-answer";
                latest.lastQuestion = report.fields.question ?? report.raw;
            }
            else {
                latest.status = "failed";
            }
        });
        if (!finalized)
            return;
        if (signal.aborted)
            return;
        await notifyParent(ctx, finalized, report);
    }
    catch (error) {
        if (!signal.aborted) {
            await transitionAttempt(ctx, slug, attemptId, (current) => {
                current.status = "failed";
                current.report = `Worker monitor failed: ${errorText(error)}`;
                current.lastActivityAt = Date.now();
            });
        }
    }
    finally {
        const currentState = contextStates.get(ctx);
        if (currentState && currentState.monitors.get(slug) === handle)
            currentState.monitors.delete(slug);
    }
}
export function formatWorkerReport(worker, report) {
    const activityAt = workerActivityTime(worker);
    const lines = [
        `[feature worker report: ${worker.slug}]`,
        `status: ${worker.status}`,
        `tier: ${worker.tier}`,
        `branch: ${worker.branch}`,
        `worktree: ${worker.worktree}`,
        `log path: ${workerLogCell(worker)}`,
        `last activity: ${formatActivityAge(activityAt)}${activityAt !== undefined ? ` (${new Date(activityAt).toISOString()})` : ""}`,
        `model actually used: ${worker.model ?? "unknown"}`,
    ];
    if (worker.gate)
        lines.push(`gate: ${worker.gate.summary}`);
    if (worker.pendingTool)
        lines.push(`pending tool: ${worker.pendingTool.name}: ${worker.pendingTool.summary}`);
    lines.push(`activity log: ${activityLogPath(worker)}`);
    if (report.kind === "NEEDS-ANSWER") {
        lines.push(`question: ${report.fields.question ?? report.raw}`);
        if (report.fields.options)
            lines.push(`options: ${report.fields.options}`);
        if (report.fields.progress)
            lines.push(`progress: ${report.fields.progress}`);
    }
    if (report.fields.advisor)
        lines.push(`advisor: ${report.fields.advisor}`);
    if (report.fields.verified)
        lines.push(`verified: ${report.fields.verified}`);
    if (report.fields.open)
        lines.push(`open: ${report.fields.open}`);
    lines.push("", report.raw);
    return lines.join("\n");
}
export async function statusWorkers(ctx) {
    const workers = await readWorkers(ctx);
    const state = contextStates.get(ctx);
    const merged = Object.values(workers).map((worker) => {
        const copy = { ...worker };
        if (copy.status === "running" && copy.sessionID) {
            const hot = state?.hotActivity.get(copy.sessionID);
            if (typeof hot === "number" && hot > (copy.lastActivityAt ?? 0)) {
                copy.lastActivityAt = hot;
                if (hot > copy.updatedAt)
                    copy.updatedAt = hot;
            }
        }
        return copy;
    });
    return merged.sort((a, b) => b.updatedAt - a.updatedAt);
}
export function formatRoster(workers, stallTimeoutSec = 1_200, now = Date.now()) {
    if (workers.length === 0)
        return "No feature workers have been dispatched yet.";
    const lines = [
        "| Worker | Tier | Branch | Status | Last activity | Log |",
        "| --- | --- | --- | --- | --- | --- |",
    ];
    for (const worker of workers) {
        const status = workerStatusCell(worker, stallTimeoutSec, now);
        const age = formatActivityAge(workerActivityTime(worker), now);
        lines.push(`| \`${worker.slug}\` | ${worker.tier} | \`${worker.branch}\` | ${status} | ${age} | ${workerLogCell(worker)} |`);
    }
    const pending = workers.filter((worker) => worker.pendingTool);
    if (pending.length > 0) {
        lines.push("");
        for (const worker of pending) {
            lines.push(`- pending: \`${worker.slug}\`: ${worker.pendingTool.name}: ${worker.pendingTool.summary}`);
        }
    }
    return lines.join("\n");
}
export async function gateWorker(ctx, config, slug, verifyOverride) {
    const workers = await readWorkers(ctx);
    const worker = workers[slug];
    if (!worker)
        return `Unknown worker: ${slug}. Use feature_status to list workers.`;
    const attemptId = attemptIdOf(worker);
    const gate = await runGate({
        worktree: worker.worktree,
        branch: worker.branch,
        base: worker.base,
        verify: verifyOverride ?? worker.verify,
        timeoutSec: config.feature.gateTimeoutSec,
    });
    await withStorageLock(ctx, async () => {
        const currentWorkers = await readWorkers(ctx);
        const current = currentWorkers[slug];
        if (!current)
            return;
        if (attemptIdOf(current) !== attemptId)
            return;
        current.gate = gate;
        current.updatedAt = Date.now();
        currentWorkers[slug] = current;
        await writeWorkers(ctx, currentWorkers);
    });
    return gate.summary;
}
