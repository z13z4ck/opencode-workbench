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
export interface WorkerRecord {
    slug: string;
    branch: string;
    base: string;
    worktree: string;
    sessionID?: string;
    parentSessionID: string;
    tier: WorkerTier;
    agent: string;
    status: "running" | "needs-answer" | "done" | "failed";
    createdAt: number;
    updatedAt: number;
    verify?: string;
    gate?: GateResult;
    report?: string;
    model?: string;
    lastQuestion?: string;
}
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
export declare function markConsulted(ctx: Ctx, sessionID: string | undefined): Promise<void>;
export declare function readEditedFiles(ctx: Ctx): Promise<Record<string, string[]>>;
export declare function recordEdit(ctx: Ctx, sessionID: string | undefined, file: string | undefined): Promise<void>;
export declare function unreviewedEdits(ctx: Ctx): Promise<Record<string, number>>;
export declare function clearEdits(ctx: Ctx, sessionID: string | undefined): Promise<void>;
export declare function activeConsulted(ctx: Ctx, sessionID: string | undefined): Promise<boolean>;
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
export declare function monitorWorker(ctx: Ctx, config: WorkbenchConfig, slug: string): Promise<void>;
export declare function formatWorkerReport(worker: WorkerRecord, report: ParsedReport): string;
export declare function statusWorkers(ctx: Ctx): Promise<WorkerRecord[]>;
export declare function formatRoster(workers: WorkerRecord[]): string;
export declare function gateWorker(ctx: Ctx, config: WorkbenchConfig, slug: string, verifyOverride?: string): Promise<string>;
export {};
