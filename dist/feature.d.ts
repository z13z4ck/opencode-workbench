import type { WorkbenchConfig } from "./config.js";
type Ctx = any;
export type WorkerTier = "sonnet" | "opus" | "deep";
export interface GateResult {
    status: "PASS" | "FAIL" | "skipped";
    summary: string;
    head?: string;
    filesChanged?: number;
    log?: string;
}
export type WorkerStatus = "running" | "stalled" | "cancelled" | "needs-answer" | "done" | "failed";
export interface WorkerRecord {
    slug: string;
    branch: string;
    base: string;
    worktree: string;
    sessionID?: string;
    parentSessionID: string;
    tier: WorkerTier;
    agent: string;
    status: WorkerStatus;
    createdAt: number;
    updatedAt: number;
    attemptId?: number;
    lastActivityAt?: number;
    logDir?: string;
    verify?: string;
    gate?: GateResult;
    report?: string;
    model?: string;
    lastQuestion?: string;
    pendingTool?: {
        name: string;
        summary: string;
        at: number;
    };
}
/** Record live activity for a session; hot in memory and throttled to storage. Fail-open for callers. */
export declare function recordWorkerActivity(ctx: Ctx, sessionID: string | undefined, at?: number): Promise<void>;
export interface WorkerToolEvent {
    tool?: unknown;
    input?: unknown;
    status?: unknown;
    error?: unknown;
}
export declare function activityLogPath(worker: {
    logDir?: string;
    slug: string;
}): string;
/** Append one sanitized tool lifecycle entry to the worker's run directory and update its pending tool. Fail-open. */
export declare function recordWorkerToolActivity(ctx: Ctx, sessionID: string | undefined, phase: "start" | "finish", event?: WorkerToolEvent): Promise<void>;
export declare function stopMonitor(ctx: Ctx, slug: string): void;
export declare function disposeMonitors(ctx: Ctx): void;
export declare function activeMonitorCount(ctx: Ctx): number;
export interface RunResult {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
}
export declare function runProcess(command: string, args: string[], cwd: string, timeoutMs?: number): Promise<RunResult>;
export declare function gitRoot(directory: string): Promise<string | undefined>;
export declare function slugify(input: string): string;
export declare function readWorkers(ctx: Ctx): Promise<Record<string, WorkerRecord>>;
export interface Stats {
    consults: number;
    lastConsult?: {
        at: number;
        kind: string;
        model: string;
        ok: boolean;
    };
    featureDispatches: number;
}
export declare function readStats(ctx: Ctx): Promise<Stats>;
export declare function updateStats(ctx: Ctx, update: (stats: Stats) => void): Promise<Stats>;
export declare function recordConsult(ctx: Ctx, kind: string, model: string, ok: boolean): Promise<void>;
export declare function readEditedFiles(ctx: Ctx): Promise<Record<string, string[]>>;
export declare function recordEdit(ctx: Ctx, sessionID: string | undefined, file: string | undefined): Promise<void>;
export declare function unreviewedEdits(ctx: Ctx): Promise<Record<string, number>>;
/** Successful consultation: the pending change set is reviewed and the turn's stop-audit re-arms. */
export declare function clearEdits(ctx: Ctx, sessionID: string | undefined): Promise<void>;
/**
 * Atomically claim this turn's stop-audit hold: returns the pending files when the session has
 * at least `threshold` unreviewed edits and was not held yet this turn, marking it held.
 */
export declare function claimStopAudit(ctx: Ctx, sessionID: string | undefined, threshold: number): Promise<string[] | undefined>;
/** A new real user prompt starts a new turn, so the stop-audit may hold once again. */
export declare function clearAuditNudged(ctx: Ctx, sessionID: string | undefined): Promise<void>;
export interface AssistantMessage {
    text: string;
    model?: unknown;
    agent?: string;
}
export declare function extractLastAssistant(messages: unknown): AssistantMessage | undefined;
export interface ParsedReport {
    kind: "DONE" | "NEEDS-ANSWER" | "unknown";
    fields: Record<string, string>;
    raw: string;
}
export declare function parseReport(text: string): ParsedReport;
export declare function runGate(input: {
    worktree: string;
    branch: string;
    base: string;
    verify?: string;
    timeoutSec: number;
}): Promise<GateResult>;
export interface DispatchInput {
    slug?: string;
    brief?: string;
    tier?: WorkerTier;
    base?: string;
    verify?: string;
    sessionID?: string;
    message?: string;
}
export interface DispatchResult {
    ok: boolean;
    content: string;
    worker?: WorkerRecord;
}
export declare function dispatchFeature(ctx: Ctx, config: WorkbenchConfig, callerSessionID: string | undefined, input: DispatchInput): Promise<DispatchResult>;
export declare function cancelWorker(ctx: Ctx, input: {
    slug?: string;
    sessionID?: string;
}): Promise<{
    ok: boolean;
    content: string;
    worker?: WorkerRecord;
}>;
export declare function monitorWorker(ctx: Ctx, config: WorkbenchConfig, slug: string, expectedAttemptId?: number): Promise<void>;
export declare function formatWorkerReport(worker: WorkerRecord, report: ParsedReport): string;
export declare function statusWorkers(ctx: Ctx): Promise<WorkerRecord[]>;
export declare function formatRoster(workers: WorkerRecord[], stallTimeoutSec?: number, now?: number): string;
export declare function gateWorker(ctx: Ctx, config: WorkbenchConfig, slug: string, verifyOverride?: string): Promise<string>;
export {};
