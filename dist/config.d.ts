export type AdvisorMode = "advisory" | "required" | "off";
export type AdvisorRole = "read-only" | "full";
export type ModelSpec = string | {
    providerID?: string;
    id?: string;
    provider?: string;
    model?: string;
    variant?: string;
};
export interface AdvisorConfig {
    enabled: boolean;
    mode: AdvisorMode;
    role: AdvisorRole;
    model?: ModelSpec;
    models: Record<string, ModelSpec>;
    fallbacks: ModelSpec[];
    redactSecrets: boolean;
    maxContextChars: number;
}
export interface FeatureConfig {
    enabled: boolean;
    maxWorkers: number;
    gateTimeoutSec: number;
    workerStallTimeoutSec: number;
    fileThreshold: number;
    base?: string;
}
export interface WorkbenchConfig {
    advisor: AdvisorConfig;
    feature: FeatureConfig;
    icm: {
        enabled: boolean;
    };
    models: Record<string, ModelSpec>;
}
export declare const ADVISOR_KINDS: readonly ["general", "review", "plan", "design", "debug", "triage", "fix"];
export type AdvisorKind = (typeof ADVISOR_KINDS)[number];
export declare function normalizeConfig(raw: unknown): WorkbenchConfig;
