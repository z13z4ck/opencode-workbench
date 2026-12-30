import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { consultAdvisor } from "./advisor.js";
import { normalizeConfig } from "./config.js";
import { cancelWorker, claimStopAudit, clearAuditNudged, disposeMonitors, dispatchFeature, formatRoster, gateWorker, monitorWorker, readStats, readWorkers, recordEdit, recordWorkerActivity, recordWorkerToolActivity, statusWorkers, unreviewedEdits, } from "./feature.js";
import { advisorAgentModel, workerModel } from "./models.js";
import { COMMANDS, agentSpecs, buildPolicyInjection, buildStatusText, buildStopAuditMessage } from "./prompts.js";
function permissionsFor(access, key) {
    if (access === "full") {
        const rules = [
            { action: "*", resource: "*", effect: "allow" },
            { action: "question", resource: "*", effect: "deny" },
            { action: "shell", resource: "git push *", effect: "deny" },
            { action: "shell", resource: "git merge *", effect: "deny" },
            { action: "shell", resource: "git reset --hard *", effect: "deny" },
        ];
        if (key === "advisor")
            rules.push({ action: "workbench_advisor", resource: "*", effect: "deny" });
        return rules;
    }
    const rules = [
        { action: "*", resource: "*", effect: "deny" },
        { action: "external_directory", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "glob", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "websearch", resource: "*", effect: "allow" },
        { action: "skill", resource: "*", effect: "allow" },
    ];
    if (key === "advisor") {
        rules.push({ action: "workbench_*", resource: "*", effect: "allow" });
        rules.push({ action: "workbench_advisor", resource: "*", effect: "deny" });
    }
    return rules;
}
function isWorkerAgent(agent) {
    return agent.startsWith("feature-builder");
}
async function loadIcmSkill() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = path.dirname(here);
    const skillPath = path.join(root, "skills", "icm-architect", "SKILL.md");
    try {
        const raw = await fs.readFile(skillPath, "utf8");
        const content = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
        const descriptionMatch = /^description:\s*(.+)$/m.exec(raw);
        const description = descriptionMatch?.[1]?.trim() ||
            "Design or restructure a workspace, repo or folder into an ICM workspace where folder structure is the agent architecture.";
        return { path: skillPath, content, description };
    }
    catch {
        return undefined;
    }
}
function extractEditedPaths(toolName, input, result) {
    const paths = new Set();
    const add = (value) => {
        if (typeof value === "string" && value.trim())
            paths.add(value.trim());
    };
    const record = input && typeof input === "object" ? input : undefined;
    if (record) {
        for (const key of ["filePath", "path", "file", "filename"])
            add(record[key]);
    }
    if (toolName === "patch" || toolName === "apply_patch") {
        const resultRecord = result && typeof result === "object" ? result : undefined;
        const metadata = resultRecord?.metadata && typeof resultRecord.metadata === "object"
            ? resultRecord.metadata
            : undefined;
        if (Array.isArray(metadata?.files)) {
            for (const item of metadata.files) {
                if (!item || typeof item !== "object")
                    continue;
                const file = item;
                if (typeof file.file === "string" && file.file.trim())
                    add(file.file);
                else if (typeof file.relativePath === "string" && file.relativePath.trim())
                    add(file.relativePath);
                else
                    add(file.filePath);
                add(file.from);
            }
        }
        if (record && typeof record.patchText === "string") {
            for (const match of record.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm))
                add(match[1]);
            for (const match of record.patchText.matchAll(/^\*\*\* Move to: (.+)$/gm))
                add(match[1]);
        }
    }
    return [...paths];
}
function resolveEditPath(file, baseDir) {
    const trimmed = file.trim();
    if (!trimmed)
        return "";
    if (!baseDir)
        return trimmed;
    return path.resolve(baseDir, trimmed.replaceAll("\\", "/"));
}
async function sessionDirectory(ctx, sessionID) {
    if (sessionID) {
        try {
            const session = (await ctx.session.get({ sessionID }));
            const dir = session?.location?.directory;
            if (typeof dir === "string" && dir)
                return dir;
        }
        catch {
            // Fall back to the plugin location.
        }
    }
    const fallback = ctx.location?.directory;
    return typeof fallback === "string" && fallback ? fallback : undefined;
}
export default Plugin.define({
    id: "workbench",
    async setup(ctx) {
        const config = normalizeConfig(ctx.options);
        // ---- Agents ---------------------------------------------------------
        await ctx.agent.transform((editor) => {
            for (const spec of agentSpecs(config)) {
                const model = spec.key === "advisor"
                    ? advisorAgentModel(config)
                    : spec.key === "worker_sonnet"
                        ? workerModel(config, "sonnet")
                        : spec.key === "worker_deep"
                            ? workerModel(config, "deep")
                            : workerModel(config, "opus");
                editor.update(spec.id, (agent) => {
                    agent.name = spec.name;
                    agent.description = spec.description;
                    agent.mode = spec.mode;
                    agent.system = spec.system;
                    agent.permissions = permissionsFor(spec.access, spec.key);
                    agent.color = spec.key === "advisor" ? "#e11d48" : "#0ea5e9";
                    if ((spec.key === "advisor" && !config.advisor.enabled) || (isWorkerAgent(spec.id) && !config.feature.enabled)) {
                        agent.hidden = true;
                    }
                    if (model) {
                        agent.model = model;
                    }
                });
            }
        });
        // ---- Skills ---------------------------------------------------------
        if (config.icm.enabled) {
            const icm = await loadIcmSkill();
            if (icm) {
                await ctx.skill.transform((editor) => {
                    editor.add({
                        id: Skill.ID.make("icm-architect"),
                        name: Skill.Name.make("ICM Architect"),
                        description: icm.description,
                        autoinvoke: true,
                        path: icm.path,
                        content: icm.content,
                    });
                });
            }
        }
        // ---- Commands -------------------------------------------------------
        await ctx.command.transform((editor) => {
            for (const command of COMMANDS) {
                if (command.name.startsWith("feature") && !config.feature.enabled)
                    continue;
                if (command.name.startsWith("advisor") && !config.advisor.enabled)
                    continue;
                if (command.name === "icm" && !config.icm.enabled)
                    continue;
                editor.add({
                    name: command.name,
                    description: command.description,
                    execute: async ({ sessionID, prompt, delivery }) => {
                        const args = (prompt.text ?? "").trim();
                        const text = args ? command.template.replaceAll("$ARGUMENTS", args) : command.fallback;
                        if (command.agent) {
                            try {
                                await ctx.session.switchAgent({ sessionID, agent: command.agent });
                            }
                            catch {
                                // Still send the prompt if the agent is unavailable.
                            }
                        }
                        await ctx.session.prompt({ sessionID, text, delivery });
                    },
                });
            }
        });
        // ---- Tools ----------------------------------------------------------
        await ctx.tool.transform((editor) => {
            if (config.advisor.enabled) {
                editor.add({
                    name: "workbench_advisor",
                    description: "Consult the fresh-context workbench advisor agent for a decision, plan review, stalled bug or change-set verification. The advisor reads files itself in this session's directory and returns MODEL / VERDICT / REASONING / RECOMMENDED PATH / RISKS. Tries configured model routes and fallbacks in order.",
                    input: {
                        type: "object",
                        properties: {
                            question: { type: "string", description: "The question, decision, plan or finding to review." },
                            kind: {
                                type: "string",
                                enum: ["general", "review", "plan", "design", "debug", "triage", "fix"],
                                description: "Consultation kind; selects the configured advisor model route.",
                            },
                            context: { type: "string", description: "Optional evidence, code excerpt, diff path or finding text." },
                        },
                        required: ["question"],
                        additionalProperties: false,
                    },
                    options: { codemode: true },
                    execute: async (rawInput, context) => {
                        const input = (rawInput ?? {});
                        const result = await consultAdvisor(ctx, config, context?.sessionID, input);
                        return { content: result.content };
                    },
                });
            }
            if (config.feature.enabled) {
                editor.add({
                    name: "feature_dispatch",
                    description: "Dispatch a self-contained feature brief to a background feature worker (feature-builder, -sonnet or -deep) in its own git worktree and crew/<slug> branch. Returns immediately with a sessionID; the worker's DONE/NEEDS-ANSWER report and GATE result arrive in this session later.",
                    input: {
                        type: "object",
                        properties: {
                            slug: { type: "string", description: "Short kebab-case feature slug; branch crew/<slug> and worktree are created from it." },
                            brief: {
                                type: "string",
                                description: "Self-contained brief: goal, acceptance criteria, owned files/areas incl. tests, files not to touch, decisions already made, and verify command(s).",
                            },
                            tier: {
                                type: "string",
                                enum: ["sonnet", "opus", "deep"],
                                description: "Worker tier: sonnet (light), opus (default), deep (hard/large/cross-cutting work).",
                            },
                            base: { type: "string", description: "Base branch/ref; defaults to the repository default branch." },
                            verify: {
                                type: "string",
                                description: "Full verification command the gate re-runs at the branch head, or 'none exist' when no meaningful check exists.",
                            },
                        },
                        required: ["brief", "verify"],
                        additionalProperties: false,
                    },
                    options: { codemode: true },
                    execute: async (rawInput, context) => {
                        const input = (rawInput ?? {});
                        const result = await dispatchFeature(ctx, config, context?.sessionID, {
                            slug: input.slug,
                            brief: input.brief,
                            tier: input.tier,
                            base: input.base,
                            verify: input.verify,
                        });
                        return { content: result.content };
                    },
                });
                editor.add({
                    name: "feature_send",
                    description: "Send an answer or revision to an existing background feature worker session and resume watching it until its next DONE or NEEDS-ANSWER report. Also resumes stalled, cancelled or failed workers with a new attempt.",
                    input: {
                        type: "object",
                        properties: {
                            slug: { type: "string", description: "Worker slug shown in feature_status." },
                            session_id: { type: "string", description: "Worker session ID, if the slug is not known." },
                            message: { type: "string", description: "The answer or revision instructions for the worker." },
                        },
                        required: ["message"],
                        additionalProperties: false,
                    },
                    options: { codemode: true },
                    execute: async (rawInput, context) => {
                        const input = (rawInput ?? {});
                        const result = await dispatchFeature(ctx, config, context?.sessionID, {
                            slug: input.slug,
                            sessionID: input.session_id,
                            message: input.message,
                        });
                        return { content: result.content };
                    },
                });
                editor.add({
                    name: "feature_cancel",
                    description: "Cancel a running background feature worker: atomically marks it cancelled, frees its worker slot and best-effort interrupts its session. Accepts slug or session_id.",
                    input: {
                        type: "object",
                        properties: {
                            slug: { type: "string", description: "Worker slug shown in feature_status." },
                            session_id: { type: "string", description: "Worker session ID, if the slug is not known." },
                        },
                        additionalProperties: false,
                    },
                    options: { codemode: true },
                    execute: async (rawInput) => {
                        const input = (rawInput ?? {});
                        const result = await cancelWorker(ctx, {
                            slug: typeof input.slug === "string" ? input.slug : undefined,
                            sessionID: typeof input.session_id === "string" ? input.session_id : undefined,
                        });
                        return { content: result.content };
                    },
                });
                editor.add({
                    name: "feature_status",
                    description: "Show the feature worker roster: worker, tier, branch, status, last activity age, stale marker, gate result and worker log path.",
                    input: { type: "object", additionalProperties: false },
                    options: { codemode: true },
                    execute: async () => {
                        const workers = await statusWorkers(ctx);
                        return { content: formatRoster(workers, config.feature.workerStallTimeoutSec) };
                    },
                });
                editor.add({
                    name: "feature_gate",
                    description: "Re-run the brief's full verification command at a feature worker's committed branch head, checking the worktree is clean and at the branch head. Returns GATE: PASS, GATE: FAIL or gate skipped.",
                    input: {
                        type: "object",
                        properties: {
                            slug: { type: "string", description: "Worker slug from feature_status." },
                            verify: { type: "string", description: "Optional verify command override." },
                        },
                        required: ["slug"],
                        additionalProperties: false,
                    },
                    options: { codemode: true },
                    execute: async (rawInput) => {
                        const input = (rawInput ?? {});
                        const slug = typeof input.slug === "string" ? input.slug.trim() : "";
                        if (!slug)
                            return { content: "feature_gate: `slug` is required." };
                        return { content: await gateWorker(ctx, config, slug, typeof input.verify === "string" ? input.verify : undefined) };
                    },
                });
            }
            editor.add({
                name: "workbench_status",
                description: "Show opencode-workbench configuration: advisor routing, consultation counters, feature worker roster (last activity, stale marker, log path) and unreviewed edit counts.",
                input: { type: "object", properties: { verbose: { type: "boolean" } }, additionalProperties: false },
                options: { codemode: true },
                execute: async () => {
                    const stats = await readStats(ctx);
                    const workers = await statusWorkers(ctx);
                    const edits = await unreviewedEdits(ctx);
                    return {
                        content: buildStatusText(config, {
                            consults: stats.consults,
                            ...(stats.lastConsult ? { lastConsult: stats.lastConsult } : {}),
                            workers: workers.map((worker) => ({
                                slug: worker.slug,
                                tier: worker.tier,
                                branch: worker.branch,
                                status: worker.status,
                                ...(worker.gate ? { gate: worker.gate } : {}),
                                ...(worker.model ? { model: worker.model } : {}),
                                updatedAt: worker.updatedAt,
                                createdAt: worker.createdAt,
                                ...(worker.lastActivityAt !== undefined ? { lastActivityAt: worker.lastActivityAt } : {}),
                                ...(worker.logDir ? { logDir: worker.logDir } : {}),
                                ...(worker.pendingTool ? { pendingTool: worker.pendingTool } : {}),
                            })),
                            unreviewedEdits: edits,
                        }),
                    };
                },
            });
        });
        // ---- Hooks ----------------------------------------------------------
        // Policy injection, review reminder and stop-audit are all fail-open.
        const injectPolicy = async (event) => {
            if (config.feature.enabled && typeof event.sessionID === "string") {
                await recordWorkerActivity(ctx, event.sessionID);
            }
            if (typeof event.agent !== "string")
                return;
            if (event.agent === "workbench-advisor" || isWorkerAgent(event.agent))
                return;
            if (event.agent === "explore")
                return;
            event.system.push({ type: "text", text: buildPolicyInjection(config) });
            if (config.advisor.enabled && config.feature.fileThreshold > 0) {
                const sessionID = typeof event.sessionID === "string" ? event.sessionID : undefined;
                if (sessionID) {
                    try {
                        const workers = await readWorkers(ctx);
                        const active = Object.values(workers).filter((worker) => worker.status === "running" || worker.status === "needs-answer");
                        if (active.length > 0) {
                            event.system.push({ type: "text", text: `[opencode-workbench roster]\n${formatRoster(active, config.feature.workerStallTimeoutSec)}` });
                        }
                        const edits = await unreviewedEdits(ctx);
                        const count = edits[sessionID] ?? 0;
                        if (count >= config.feature.fileThreshold) {
                            event.system.push({
                                type: "text",
                                text: `[opencode-workbench review reminder] You edited ${count} distinct files since the last advisor consultation in this session. Get a verification review with workbench_advisor (kind: review) before finishing and quote its MODEL, VERDICT and RISKS lines.`,
                            });
                        }
                    }
                    catch {
                        // Policy injection is fail-open.
                    }
                }
            }
        };
        await ctx.session.hook("context", injectPolicy);
        // A real user prompt starts a new turn: re-arm the stop-audit hold and note activity.
        await ctx.session.hook("prompt", async (event) => {
            if (config.feature.enabled && event.sessionID) {
                await recordWorkerActivity(ctx, String(event.sessionID));
            }
            try {
                await clearAuditNudged(ctx, event.sessionID);
            }
            catch {
                // Re-arming the stop-audit is fail-open.
            }
        });
        if (config.feature.enabled) {
            await ctx.session.hook("experimental.step", async (event) => {
                if (event.sessionID)
                    await recordWorkerActivity(ctx, String(event.sessionID));
            });
        }
        // Stop audit: hold the turn once when it ends with unreviewed edits.
        // Injected input keeps the session running in the same execution.
        if (config.advisor.enabled && config.feature.fileThreshold > 0) {
            await ctx.session.hook("experimental.idle", async (event) => {
                try {
                    // Only this session's own background work will wake it again. Descendant jobs
                    // wake the descendant, so they must not suppress this session's stop-audit.
                    if (event.background.some((job) => String(job.sessionID) === String(event.sessionID)))
                        return;
                    const sessionID = String(event.sessionID);
                    const files = await claimStopAudit(ctx, sessionID, config.feature.fileThreshold);
                    if (!files)
                        return;
                    await ctx.session.synthetic({
                        sessionID,
                        text: buildStopAuditMessage(files),
                        description: "advisor review reminder",
                        metadata: { source: "opencode-workbench", kind: "stop-audit" },
                    });
                }
                catch {
                    // Stop audit is fail-open.
                }
            });
        }
        // ---- Tool hooks: activity, edit tracking and consultation state ----
        await ctx.tool.hook("execute.before", async (event) => {
            if (!config.feature.enabled)
                return;
            const sessionID = event.sessionID ? String(event.sessionID) : undefined;
            await recordWorkerActivity(ctx, sessionID);
            await recordWorkerToolActivity(ctx, sessionID, "start", event);
        });
        await ctx.tool.hook("execute.after", async (event) => {
            if (config.feature.enabled) {
                const sessionID = event.sessionID ? String(event.sessionID) : undefined;
                await recordWorkerActivity(ctx, sessionID);
                await recordWorkerToolActivity(ctx, sessionID, "finish", event);
            }
            if (event.status !== "completed")
                return;
            const toolName = String(event.tool ?? "");
            if (!["edit", "write", "patch", "apply_patch"].includes(toolName))
                return;
            // The advisor is read-only by default; any edits it makes are its own.
            if (String(event.agent ?? "") === "workbench-advisor")
                return;
            const files = extractEditedPaths(toolName, event.input, event.result);
            if (files.length === 0)
                return;
            const baseDir = await sessionDirectory(ctx, event.sessionID);
            for (const file of files) {
                await recordEdit(ctx, event.sessionID, resolveEditPath(file, baseDir)).catch(() => { });
            }
        });
        // ---- Recover monitors for running workers after a reload -----------
        if (config.feature.enabled) {
            try {
                const workers = await readWorkers(ctx);
                for (const worker of Object.values(workers)) {
                    if (worker.status === "running" && worker.sessionID) {
                        void monitorWorker(ctx, config, worker.slug);
                    }
                }
            }
            catch {
                // Storage recovery is best effort.
            }
        }
        return () => {
            disposeMonitors(ctx);
            // Other registrations are disposed by OpenCode when the plugin unloads.
        };
    },
});
