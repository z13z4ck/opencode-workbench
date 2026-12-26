import type { AdvisorConfig, AdvisorKind, WorkbenchConfig as Config } from "./config.js";
export interface ParsedModel {
    providerID: string;
    id: string;
    variant?: string;
}
export declare function parseModel(value: unknown): ParsedModel | undefined;
export declare function modelLabel(model: ParsedModel): string;
export declare function refLabel(model: unknown): string;
/** Ordered advisor model chain: kind route, general route, default model, then fallbacks. */
export declare function resolveAdvisorChain(advisor: AdvisorConfig, kind?: AdvisorKind): ParsedModel[];
/** Explicit model for the workbench advisor agent, if configured. */
export declare function advisorAgentModel(config: Config): ParsedModel | undefined;
export declare function workerModel(config: Config, tier: "sonnet" | "opus" | "deep"): ParsedModel | undefined;
