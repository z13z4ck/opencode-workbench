import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";
import { consultAdvisor } from "./advisor.js";
import { normalizeConfig } from "./config.js";
import { activeConsulted, dispatchFeature, formatRoster, gateWorker, markConsulted, monitorWorker, readStats, readWorkers, recordEdit, statusWorkers, unreviewedEdits, } from "./feature.js";
import { advisorAgentModel, workerModel } from "./models.js";
import { COMMANDS, agentSpecs, buildPolicyInjection, buildStatusText } from "./prompts.js";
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
function extractEditedPath(input) {
    if (!input || typeof input !== "object")
        return undefined;
    const record = input;
    for (const key of ["filePath", "path", "file", "filename"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim())
            return value.trim();
    }
    return undefined;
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
                            verify: { type: "string", description: "Full verification command the gate re-runs at the branch head." },
                        },
                        required: ["brief"],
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
                    description: "Send an answer or revision to an existing background feature worker session and resume watching it until its next DONE or NEEDS-ANSWER report.",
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
                    name: "feature_status",
                    description: "Show the feature worker roster: worker, tier, branch, status and gate result.",
                    input: { type: "object", additionalProperties: false },
                    options: { codemode: true },
                    execute: async () => {
                        const workers = await statusWorkers(ctx);
                        return { content: formatRoster(workers) };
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
                description: "Show opencode-workbench configuration: advisor routing, consultation counters, feature worker roster and unreviewed edit counts.",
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
                            })),
                            unreviewedEdits: edits,
                        }),
                    };
                },
            });
        });
        // ---- Policy injection ----------------------------------------------
        const injectPolicy = async (event) => {
            if (typeof event.agent !== "string")
                return;
            if (event.agent === "workbench-advisor" || isWorkerAgent(event.agent))
                return;
            if (event.agent === "compaction" || event.agent === "title" || event.agent === "summary" || event.agent === "explore")
                return;
            event.system.push({ type: "text", text: buildPolicyInjection(config) });
            if (config.advisor.enabled && config.feature.fileThreshold > 0) {
                const sessionID = event.sessionID;
                if (sessionID) {
                    try {
                        const workers = await readWorkers(ctx);
                        const active = Object.values(workers).filter((worker) => worker.status === "running" || worker.status === "needs-answer");
                        if (active.length > 0) {
                            event.system.push({ type: "text", text: `[opencode-workbench roster]\n${formatRoster(active)}` });
                        }
                        const edits = await unreviewedEdits(ctx);
                        const count = edits[sessionID] ?? 0;
                        if (count >= config.feature.fileThreshold && !(await activeConsulted(ctx, sessionID))) {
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
        await ctx.session.hook("compaction", injectPolicy);
        // ---- Tool hooks: edit tracking and consultation state --------------
        await ctx.tool.hook("execute.after", (event) => {
            const anyEvent = event;
            if (anyEvent.status !== "completed")
                return;
            const toolName = String(anyEvent.tool ?? "");
            if (["edit", "write", "patch", "apply_patch"].includes(toolName)) {
                const file = extractEditedPath(anyEvent.input);
                void recordEdit(ctx, anyEvent.sessionID, file).catch(() => { });
            }
            if (toolName === "workbench_advisor") {
                void markConsulted(ctx, anyEvent.sessionID).catch(() => { });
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
            // Registrations are disposed by OpenCode when the plugin unloads.
        };
    },
});
