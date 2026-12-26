import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "../index.js";
function makeFakeCtx(directory, options, state, behavior) {
    let seq = 0;
    const registration = { dispose: async () => { } };
    const ctx = {
        location: { directory, project: { id: "proj_test", directory, canonical: directory } },
        options,
        storage: {
            get: async (key) => state.storage.get(key),
            set: async (key, value) => state.storage.set(key, JSON.parse(JSON.stringify(value))),
            remove: async (key) => state.storage.delete(key),
        },
        agent: {
            transform: async (callback) => {
                const editor = {
                    list: () => [...state.agents.values()],
                    get: (id) => state.agents.get(id),
                    update: (id, update) => {
                        const agent = state.agents.get(id) ?? {
                            id,
                            name: id,
                            request: { settings: {}, headers: {}, body: {} },
                            mode: "primary",
                            hidden: false,
                            permissions: [],
                        };
                        update(agent);
                        state.agents.set(id, agent);
                    },
                    remove: (id) => state.agents.delete(id),
                    default: () => { },
                };
                callback(editor);
                return registration;
            },
        },
        skill: {
            transform: async (callback) => {
                callback({
                    list: () => state.skills,
                    get: (id) => state.skills.find((skill) => skill.id === id),
                    add: (skill) => state.skills.push(skill),
                    update: () => { },
                    remove: () => { },
                });
                return registration;
            },
        },
        command: {
            transform: async (callback) => {
                callback({ add: (definition) => state.commands.set(definition.name, definition) });
                return registration;
            },
        },
        tool: {
            transform: async (callback) => {
                callback({
                    namespace: () => { },
                    add: (tool) => state.tools.set(tool.name, tool),
                    list: () => [...state.tools.values()],
                    get: (id) => state.tools.get(id),
                    update: () => { },
                    remove: () => { },
                });
                return registration;
            },
            hook: async (name, callback) => {
                state.toolHooks[name] = callback;
                return registration;
            },
        },
        session: {
            hook: async (name, callback) => {
                state.hooks[name] = callback;
                return registration;
            },
            create: async (input) => {
                const id = `ses_fake_${++seq}`;
                const session = { id, ...input };
                state.sessions.set(id, session);
                state.created.push(session);
                return session;
            },
            get: async ({ sessionID }) => {
                const session = state.sessions.get(sessionID);
                if (!session)
                    throw new Error(`session not found: ${sessionID}`);
                return session;
            },
            prompt: async ({ sessionID, text }) => {
                state.prompts.push({ sessionID, text });
                const session = state.sessions.get(sessionID);
                if (!session)
                    throw new Error(`session not found: ${sessionID}`);
                if (behavior?.failModels?.includes(session.model?.id))
                    throw new Error(`model ${session.model.id} unavailable`);
                if (session.agent === "workbench-advisor") {
                    state.messages.set(sessionID, [
                        {
                            type: "assistant",
                            agent: "workbench-advisor",
                            model: session.model ?? { providerID: "fallback", id: "model" },
                            content: [
                                {
                                    type: "text",
                                    text: "MODEL: test/advisor\nVERDICT: Proceed\nREASONING: The evidence is sufficient.\nRECOMMENDED PATH: Continue.\nRISKS: Low.",
                                },
                            ],
                        },
                    ]);
                }
                else if (String(session.agent).startsWith("feature-builder")) {
                    state.messages.set(sessionID, [
                        {
                            type: "assistant",
                            agent: session.agent,
                            model: session.model ?? { providerID: "test", id: "worker" },
                            content: [
                                {
                                    type: "text",
                                    text: "DONE\nbranch: crew/demo\nchanged: demo\nverified: ok\nthe check passed; log /tmp/x\nadvisor: not consulted: no open decision\nopen: none",
                                },
                            ],
                        },
                    ]);
                }
            },
            wait: async () => { },
            context: async ({ sessionID }) => state.messages.get(sessionID) ?? [],
            synthetic: async (input) => {
                state.synthetic.push(input);
                return { id: "inbox_synthetic" };
            },
            remove: async ({ sessionID }) => {
                state.sessions.delete(sessionID);
            },
            switchAgent: async () => { },
        },
    };
    return ctx;
}
async function load(options, directory, behavior) {
    const state = {
        agents: new Map(),
        skills: [],
        commands: new Map(),
        tools: new Map(),
        hooks: {},
        toolHooks: {},
        storage: new Map(),
        sessions: new Map(),
        messages: new Map(),
        prompts: [],
        synthetic: [],
        created: [],
    };
    const ctx = makeFakeCtx(directory, options, state, behavior);
    await plugin.setup(ctx);
    return { state, ctx };
}
async function waitFor(predicate, timeoutMs = 3000) {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs)
            throw new Error("timed out waiting for condition");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}
async function makeGitRepo() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-repo-"));
    const git = async (args) => {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        await promisify(execFile)("git", args, { cwd: dir });
    };
    await git(["init", "-q", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await fs.writeFile(path.join(dir, "README.md"), "hello\n");
    await git(["add", "README.md"]);
    await git(["commit", "-q", "-m", "init"]);
    await fs.writeFile(path.join(dir, "check.mjs"), "process.exit(0)\n");
    await git(["add", "check.mjs"]);
    await git(["commit", "-q", "-m", "check"]);
    return dir;
}
test("plugin registers feature workers, advisor, commands, tools and the ICM skill", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-plugin-"));
    try {
        const { state } = await load({
            advisor: { model: "alpha/advisor#high", models: { review: "beta/reviewer#max" }, fallbacks: ["gamma/fallback"] },
            models: {
                worker: "alpha/worker#high",
                worker_sonnet: "alpha/worker-sonnet",
                worker_deep: "alpha/worker-deep#max",
                advisor: "alpha/advisor#high",
            },
        }, dir);
        for (const id of ["feature-builder", "feature-builder-sonnet", "feature-builder-deep", "workbench-advisor"]) {
            assert.ok(state.agents.has(id), `missing agent ${id}`);
        }
        assert.equal(state.agents.get("feature-builder").mode, "subagent");
        assert.equal(state.agents.get("feature-builder").model.id, "worker");
        assert.equal(state.agents.get("feature-builder").model.variant, "high");
        assert.equal(state.agents.get("feature-builder-sonnet").model.id, "worker-sonnet");
        assert.equal(state.agents.get("feature-builder-deep").model.variant, "max");
        assert.equal(state.agents.get("workbench-advisor").model.id, "advisor");
        assert.equal(state.agents.get("workbench-advisor").permissions.some((rule) => rule.action === "edit" && rule.effect === "allow"), false);
        assert.ok(state.agents.get("workbench-advisor").permissions.some((rule) => rule.action === "read" && rule.effect === "allow"));
        assert.ok(state.agents.get("feature-builder").permissions.some((rule) => rule.action === "question" && rule.effect === "deny"));
        assert.ok(state.agents.get("feature-builder").permissions.some((rule) => rule.action === "shell" && rule.resource === "git push *" && rule.effect === "deny"));
        const skill = state.skills.find((item) => item.id === "icm-architect");
        assert.ok(skill, "missing icm-architect skill");
        assert.ok(skill.path.endsWith(path.join("skills", "icm-architect", "SKILL.md")));
        assert.ok(skill.content.includes("# ICM Architect"));
        assert.equal(skill.content.startsWith("---"), false);
        const skillDir = path.dirname(skill.path);
        for (const relative of ["references/core.md", "references/forms.md", "assets/templates/entry.md", "scripts/links.py"]) {
            await fs.access(path.join(skillDir, relative));
        }
        for (const name of ["workbench_advisor", "feature_dispatch", "feature_send", "feature_status", "feature_gate", "workbench_status"]) {
            assert.ok(state.tools.has(name), `missing tool ${name}`);
        }
        for (const name of ["feature", "feature-status", "feature-gate", "advisor", "advisor-review-plan", "advisor-status", "advisor-health", "icm"]) {
            assert.ok(state.commands.has(name), `missing command ${name}`);
        }
        assert.ok(state.hooks.context);
        assert.ok(state.hooks.compaction);
        assert.ok(state.toolHooks["execute.after"]);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("features and advisor can be disabled independently", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-plugin-off-"));
    try {
        const { state } = await load({ feature: { enabled: false }, advisor: { enabled: false }, icm: { enabled: false } }, dir);
        assert.equal(state.agents.get("feature-builder").hidden, true);
        assert.equal(state.agents.get("workbench-advisor").hidden, true);
        assert.equal(state.skills.length, 0);
        assert.equal(state.tools.has("workbench_advisor"), false);
        assert.equal(state.tools.has("feature_dispatch"), false);
        assert.equal(state.tools.has("workbench_status"), true);
        assert.equal(state.commands.has("feature"), false);
        assert.equal(state.commands.has("advisor"), false);
        assert.equal(state.commands.has("icm"), false);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("advisor tool creates a fresh advisor session, redacts context and reports the actual model", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-advisor-"));
    try {
        const { state } = await load({
            advisor: {
                model: "bad/advisor",
                models: { review: "bad/reviewer", general: "good/advisor#high" },
                redactSecrets: true,
            },
        }, dir, { failModels: ["reviewer"] });
        state.sessions.set("parent_1", { id: "parent_1", location: { directory: dir } });
        state.sessions.set("parent_2", { id: "parent_2", location: { directory: dir } });
        const tool = state.tools.get("workbench_advisor");
        const result = await tool.execute({
            question: "Is this finding real?",
            kind: "review",
            context: "aws=AKIAIOSFODNN7EXAMPLE password='super-secret-password-123'",
        }, { sessionID: "parent_1", signal: new AbortController().signal });
        assert.ok(result.content.includes("[workbench advisor | kind: review"));
        assert.ok(result.content.includes("VERDICT: Proceed"));
        assert.equal(result.content.includes("AKIAIOSFODNN7EXAMPLE"), false);
        assert.equal(result.content.includes("super-secret-password-123"), false);
        const advisorPrompts = state.prompts.filter((item) => item.text.includes("Is this finding real?"));
        assert.ok(advisorPrompts.length >= 1);
        assert.ok(advisorPrompts[0].text.includes("[REDACTED"));
        assert.ok(state.created.length >= 1);
        assert.equal(state.created[0].agent, "workbench-advisor");
        const status = state.tools.get("workbench_status");
        const text = await status.execute({}, { signal: new AbortController().signal });
        assert.ok(text.content.includes("Advisor consults: 1"));
        assert.ok(text.content.includes("good/advisor#high"));
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("advisor failure reports every attempted model", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-advisor-fail-"));
    try {
        const { state } = await load({ advisor: { model: "bad/one", models: { general: "bad/two" }, fallbacks: ["bad/three"] } }, dir, { failModels: ["one", "two", "three"] });
        state.sessions.set("parent_1", { id: "parent_1", location: { directory: dir } });
        const result = await state.tools.get("workbench_advisor").execute({ question: "hello" }, { sessionID: "parent_1", signal: new AbortController().signal });
        assert.ok(result.content.includes("failed"));
        assert.ok(result.content.includes("bad/one"));
        assert.ok(result.content.includes("bad/two"));
        assert.ok(result.content.includes("bad/three"));
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("feature_dispatch creates a worktree, runs a worker report and the gate, then notifies the parent session", async () => {
    const dir = await makeGitRepo();
    try {
        const { state } = await load({ models: { worker: "alpha/worker#high" }, feature: { gateTimeoutSec: 10 } }, dir);
        const tool = state.tools.get("feature_dispatch");
        const result = await tool.execute({ slug: "demo", brief: "Add a demo feature", tier: "opus", verify: "node check.mjs" }, { sessionID: "parent_feature", signal: new AbortController().signal });
        assert.ok(result.content.includes("Dispatched demo"));
        assert.ok(result.content.includes("crew/demo"));
        const worker = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(worker);
        assert.ok(worker.location.directory.includes("demo"));
        await waitFor(() => state.synthetic.length > 0);
        const notice = state.synthetic[0];
        assert.equal(notice.sessionID, "parent_feature");
        assert.ok(notice.text.includes("GATE: PASS crew/demo"));
        assert.ok(notice.text.includes("model actually used: alpha/worker#high"));
        const status = await state.tools.get("feature_status").execute({}, { signal: new AbortController().signal });
        assert.ok(status.content.includes("| `demo` | opus | `crew/demo` | done (gate PASS) |"));
        const outside = await state.tools.get("feature_dispatch").execute({ slug: "outside", brief: "x" }, { sessionID: "parent_outside", signal: new AbortController().signal });
        assert.ok(outside.content.includes("Dispatched outside"));
        await waitFor(() => state.synthetic.length > 1);
        for (const session of state.created) {
            if (session.location?.directory)
                await fs.rm(session.location.directory, { recursive: true, force: true });
        }
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("feature_gate fails dirty worktrees and passes a clean committed branch", async () => {
    const dir = await makeGitRepo();
    try {
        const { state } = await load({ feature: { gateTimeoutSec: 10 } }, dir);
        const result = await state.tools.get("feature_dispatch").execute({ slug: "gatecheck", brief: "Check gate", verify: "node check.mjs" }, { sessionID: "parent_gate", signal: new AbortController().signal });
        assert.ok(result.content.includes("Dispatched gatecheck"));
        await waitFor(() => state.synthetic.length > 0);
        assert.ok(state.synthetic[0].text.includes("GATE: PASS crew/gatecheck"));
        const worker = state.created.find((session) => session.agent === "feature-builder");
        await fs.writeFile(path.join(worker.location.directory, "dirty.txt"), "dirty\n");
        const gate = await state.tools.get("feature_gate").execute({ slug: "gatecheck" }, { signal: new AbortController().signal });
        assert.ok(gate.content.includes("GATE: FAIL crew/gatecheck"));
        assert.ok(gate.content.includes("uncommitted"));
        await fs.rm(worker.location.directory, { recursive: true, force: true });
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("context hook injects policy for main sessions but not advisor or workers", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-hooks-"));
    try {
        const { state } = await load({ advisor: { mode: "required" } }, dir);
        const hook = state.hooks.context;
        const mainEvent = { agent: "build", sessionID: "s1", system: [] };
        await hook(mainEvent);
        assert.equal(mainEvent.system.length, 1);
        assert.ok(String(mainEvent.system[0].text).includes("[opencode-workbench policy]"));
        assert.ok(String(mainEvent.system[0].text).includes("workbench_advisor"));
        assert.ok(String(mainEvent.system[0].text).includes("feature_dispatch"));
        const workerEvent = { agent: "feature-builder", sessionID: "s2", system: [] };
        await hook(workerEvent);
        assert.equal(workerEvent.system.length, 0);
        const advisorEvent = { agent: "workbench-advisor", sessionID: "s3", system: [] };
        await hook(advisorEvent);
        assert.equal(advisorEvent.system.length, 0);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
