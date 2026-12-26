import type { WorkbenchConfig } from "./config.js";
type Ctx = any;
export interface AdvisorInput {
    question?: string;
    context?: string;
    kind?: string;
}
export interface AdvisorResult {
    ok: boolean;
    content: string;
    model?: string;
    attempted: Array<{
        model: string;
        error: string;
    }>;
}
export declare function consultAdvisor(ctx: Ctx, config: WorkbenchConfig, callerSessionID: string | undefined, input: AdvisorInput): Promise<AdvisorResult>;
export {};
