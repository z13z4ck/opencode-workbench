export type AdvisorMode = "advisory" | "required" | "off"
export type AdvisorRole = "read-only" | "full"

export type ModelSpec =
  | string
  | {
      providerID?: string
      id?: string
      provider?: string
      model?: string
      variant?: string
    }

export interface AdvisorConfig {
  enabled: boolean
  mode: AdvisorMode
  role: AdvisorRole
  model?: ModelSpec
  models: Record<string, ModelSpec>
  fallbacks: ModelSpec[]
  redactSecrets: boolean
  maxContextChars: number
}

export interface FeatureConfig {
  enabled: boolean
  maxWorkers: number
  gateTimeoutSec: number
  workerStallTimeoutSec: number
  fileThreshold: number
  base?: string
}

export interface WorkbenchConfig {
  advisor: AdvisorConfig
  feature: FeatureConfig
  icm: { enabled: boolean }
  models: Record<string, ModelSpec>
}

export const ADVISOR_KINDS = ["general", "review", "plan", "design", "debug", "triage", "fix"] as const
export type AdvisorKind = (typeof ADVISOR_KINDS)[number]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function modelSpec(value: unknown): ModelSpec | undefined {
  if (typeof value === "string" && value.trim()) return value.trim()
  if (isRecord(value)) {
    const providerID = str(value.providerID) ?? str(value.provider)
    const id = str(value.id) ?? str(value.model)
    if (providerID && id) {
      return { providerID, id, variant: str(value.variant) }
    }
  }
  return undefined
}

function modelMap(value: unknown): Record<string, ModelSpec> {
  const out: Record<string, ModelSpec> = {}
  if (!isRecord(value)) return out
  for (const [key, raw] of Object.entries(value)) {
    const spec = modelSpec(raw)
    if (spec) out[key] = spec
  }
  return out
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

const MODEL_ALIASES: Record<string, string> = {
  "feature-builder": "worker",
  "feature-builder-sonnet": "worker_sonnet",
  "feature-builder-deep": "worker_deep",
  "workbench-advisor": "advisor",
  feature_builder: "worker",
  feature_builder_sonnet: "worker_sonnet",
  feature_builder_deep: "worker_deep",
  workbench_advisor: "advisor",
}

function normalizeModels(models: Record<string, ModelSpec>): Record<string, ModelSpec> {
  const out: Record<string, ModelSpec> = { ...models }
  for (const [key, value] of Object.entries(models)) {
    const alias = MODEL_ALIASES[key]
    if (alias && out[alias] === undefined) out[alias] = value
  }
  return out
}

export function normalizeConfig(raw: unknown): WorkbenchConfig {
  const root = isRecord(raw) ? raw : {}
  const advisorRaw = isRecord(root.advisor) ? root.advisor : {}
  const featureRaw = isRecord(root.feature) ? root.feature : {}
  const icmRaw = isRecord(root.icm) ? root.icm : {}

  const enabled = bool(advisorRaw.enabled, true)
  const mode = oneOf<AdvisorMode>(advisorRaw.mode, ["advisory", "required", "off"], "advisory")
  const fallbackSource = advisorRaw.fallbacks ?? advisorRaw.fallback
  const fallbacksRaw = Array.isArray(fallbackSource) ? fallbackSource : fallbackSource !== undefined ? [fallbackSource] : []
  const fallbacks = fallbacksRaw.map(modelSpec).filter((item): item is ModelSpec => Boolean(item))

  return {
    advisor: {
      enabled: enabled && mode !== "off",
      mode,
      role: oneOf<AdvisorRole>(advisorRaw.role, ["read-only", "full"], "read-only"),
      model: modelSpec(advisorRaw.model),
      models: modelMap(advisorRaw.models),
      fallbacks,
      redactSecrets: bool(advisorRaw.redactSecrets, true),
      maxContextChars: num(advisorRaw.maxContextChars, 48_000, 2_000, 400_000),
    },
    feature: {
      enabled: bool(featureRaw.enabled, true),
      maxWorkers: num(featureRaw.maxWorkers, 4, 1, 16),
      gateTimeoutSec: num(featureRaw.gateTimeoutSec, 600, 5, 7_200),
      workerStallTimeoutSec: num(featureRaw.workerStallTimeoutSec ?? featureRaw.workerTimeoutSec, 1_200, 1, 86_400),
      fileThreshold: num(featureRaw.fileThreshold, 4, 1, 100),
      base: str(featureRaw.base),
    },
    icm: {
      enabled: bool(icmRaw.enabled, true),
    },
    models: normalizeModels({
      ...modelMap(root.models),
      ...modelMap(advisorRaw.agentModels),
      ...modelMap(root.workers),
    }),
  }
}
