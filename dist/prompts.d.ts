import type { AdvisorKind, WorkbenchConfig } from "./config.js";
export type AgentAccess = "full" | "read-only" | "advisor";
export interface AgentSpec {
    key: string;
    id: string;
    name: string;
    description: string;
    mode: "primary" | "subagent" | "all";
    access: AgentAccess;
    system: string;
}
export declare function agentSpecs(config: WorkbenchConfig): AgentSpec[];
export interface CommandSpec {
    name: string;
    description: string;
    agent?: string;
    template: string;
    fallback: string;
}
export declare const COMMANDS: CommandSpec[];
export declare function buildAdvisorPrompt(kind: AdvisorKind, question: string, context?: string): string;
export declare function buildWorkerPrompt(input: {
    slug: string;
    branch: string;
    base: string;
    worktree: string;
    tier: string;
    brief: string;
    verify?: string;
    logDir: string;
}): string;
export declare function buildPolicyInjection(config: WorkbenchConfig): string;
export declare function buildStopAuditMessage(files: string[]): string;
export interface StatusWorker {
    slug: string;
    tier: string;
    branch: string;
    status: string;
    gate?: {
        status: string;
        summary: string;
    };
    model?: string;
    updatedAt?: number;
    lastActivityAt?: number;
    createdAt?: number;
    logDir?: string;
    pendingTool?: {
        name: string;
        summary: string;
        at: number;
    };
}
export declare function workerActivityTime(worker: {
    lastActivityAt?: number;
    updatedAt?: number;
    createdAt?: number;
}): number | undefined;
export declare function formatActivityAge(at: number | undefined, now?: number): string;
export declare function isWorkerStale(worker: {
    status: string;
    lastActivityAt?: number;
    updatedAt?: number;
    createdAt?: number;
}, stallTimeoutSec: number, now?: number): boolean;
export declare function workerStatusCell(worker: {
    status: string;
    gate?: {
        status: string;
    };
    lastActivityAt?: number;
    updatedAt?: number;
    createdAt?: number;
}, stallTimeoutSec: number, now?: number): string;
export declare function workerLogCell(worker: {
    logDir?: string;
}): string;
export interface StatusInfo {
    consults: number;
    lastConsult?: {
        at: number;
        kind: string;
        model: string;
        ok: boolean;
    };
    workers: StatusWorker[];
    unreviewedEdits?: Record<string, number>;
}
export declare function buildStatusText(config: WorkbenchConfig, info: StatusInfo): string;
