export const ADVISOR_KINDS = ["general", "review", "plan", "design", "debug", "triage", "fix"];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function str(value) {
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
function num(value, fallback, min, max) {
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (!Number.isFinite(parsed))
        return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}
function bool(value, fallback) {
    return typeof value === "boolean" ? value : fallback;
}
function modelSpec(value) {
    if (typeof value === "string" && value.trim())
        return value.trim();
    if (isRecord(value)) {
        const providerID = str(value.providerID) ?? str(value.provider);
        const id = str(value.id) ?? str(value.model);
        if (providerID && id) {
            return { providerID, id, variant: str(value.variant) };
        }
    }
    return undefined;
}
function modelMap(value) {
    const out = {};
    if (!isRecord(value))
        return out;
    for (const [key, raw] of Object.entries(value)) {
        const spec = modelSpec(raw);
        if (spec)
            out[key] = spec;
    }
    return out;
}
function oneOf(value, allowed, fallback) {
    return typeof value === "string" && allowed.includes(value) ? value : fallback;
}
const MODEL_ALIASES = {
    "feature-builder": "worker",
    "feature-builder-sonnet": "worker_sonnet",
    "feature-builder-deep": "worker_deep",
    "workbench-advisor": "advisor",
    feature_builder: "worker",
    feature_builder_sonnet: "worker_sonnet",
    feature_builder_deep: "worker_deep",
    workbench_advisor: "advisor",
};
function normalizeModels(models) {
    const out = { ...models };
    for (const [key, value] of Object.entries(models)) {
        const alias = MODEL_ALIASES[key];
        if (alias && out[alias] === undefined)
            out[alias] = value;
    }
    return out;
}
export function normalizeConfig(raw) {
    const root = isRecord(raw) ? raw : {};
    const advisorRaw = isRecord(root.advisor) ? root.advisor : {};
    const featureRaw = isRecord(root.feature) ? root.feature : {};
    const icmRaw = isRecord(root.icm) ? root.icm : {};
    const enabled = bool(advisorRaw.enabled, true);
    const mode = oneOf(advisorRaw.mode, ["advisory", "required", "off"], "advisory");
    const fallbackSource = advisorRaw.fallbacks ?? advisorRaw.fallback;
    const fallbacksRaw = Array.isArray(fallbackSource) ? fallbackSource : fallbackSource !== undefined ? [fallbackSource] : [];
    const fallbacks = fallbacksRaw.map(modelSpec).filter((item) => Boolean(item));
    return {
        advisor: {
            enabled: enabled && mode !== "off",
            mode,
            role: oneOf(advisorRaw.role, ["read-only", "full"], "read-only"),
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
    };
}
