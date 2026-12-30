import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "../index.js";
import { normalizeConfig } from "../config.js";
import { activeMonitorCount, monitorWorker } from "../feature.js";
import { agentSpecs, buildWorkerPrompt } from "../prompts.js";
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
            get: async (input) => {
                const session = state.sessions.get(input?.sessionID);
                if (!session)
                    throw new Error(`session not found: ${input?.sessionID}`);
                if (behavior?.sessionGet)
                    return behavior.sessionGet(input, session);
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
            wait: async (input) => {
                if (behavior?.wait)
                    return behavior.wait(input);
            },
            interrupt: async (input) => {
                state.interrupts.push(input);
                if (behavior?.interrupt)
                    return behavior.interrupt(input);
                return { interrupted: true };
            },
            context: async (input) => {
                if (behavior?.context)
                    return behavior.context(input);
                return state.messages.get(input?.sessionID) ?? [];
            },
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
async function load(options, directory, behavior, seed) {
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
        interrupts: [],
    };
    if (seed)
        await seed(state);
    const ctx = makeFakeCtx(directory, options, state, behavior);
    const dispose = await plugin.setup(ctx);
    return { state, ctx, dispose: typeof dispose === "function" ? dispose : async () => { } };
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = () => res();
        reject = rej;
    });
    return { promise, resolve, reject };
}
function deferredValue() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}
function deferredWaitBehavior() {
    const waits = [];
    const behavior = {
        wait: () => {
            const next = deferred();
            waits.push(next);
            return next.promise;
        },
    };
    return { waits, behavior };
}
async function cleanupWorktrees(state) {
    for (const session of state.created) {
        if (session.location?.directory)
            await fs.rm(session.location.directory, { recursive: true, force: true });
    }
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
        for (const name of ["workbench_advisor", "feature_dispatch", "feature_send", "feature_cancel", "feature_status", "feature_gate", "workbench_status"]) {
            assert.ok(state.tools.has(name), `missing tool ${name}`);
        }
        for (const name of ["feature", "feature-status", "feature-cancel", "feature-gate", "advisor", "advisor-review-plan", "advisor-status", "advisor-health", "icm"]) {
            assert.ok(state.commands.has(name), `missing command ${name}`);
        }
        assert.ok(state.hooks.context);
        assert.ok(state.hooks.prompt);
        assert.ok(state.hooks["experimental.step"]);
        assert.ok(state.hooks["experimental.idle"]);
        assert.equal(state.hooks.compaction, undefined);
        assert.ok(state.toolHooks["execute.before"]);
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
        assert.ok(status.content.includes("| Worker | Tier | Branch | Status | Last activity | Log |"));
        assert.ok(status.content.includes("| `demo` | opus | `crew/demo` | done (gate PASS) |"));
        assert.ok(status.content.includes(path.join("opencode-workbench", "runs", "demo")));
        const outside = await state.tools.get("feature_dispatch").execute({ slug: "outside", brief: "x", verify: "node check.mjs" }, { sessionID: "parent_outside", signal: new AbortController().signal });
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
async function simulatedEdit(state, sessionID, file, agent = "build", tool = "edit") {
    await state.toolHooks["execute.after"]({
        status: "completed",
        tool,
        input: { path: file },
        sessionID,
        agent,
    });
}
async function contextTexts(state, sessionID, agent = "build") {
    const event = { agent, sessionID, system: [] };
    await state.hooks.context(event);
    return event.system.map((part) => String(part.text));
}
test("edit tracking counts distinct files, ignores .git and the advisor, and serializes parallel updates", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-edits-"));
    try {
        const { state } = await load({}, dir);
        const files = Array.from({ length: 20 }, (_, index) => `/repo/src/file-${index}.ts`);
        await Promise.all(files.map((file) => simulatedEdit(state, "s_parallel", file)));
        const edits = state.storage.get("workbench:edits");
        assert.equal(edits.s_parallel.length, 20);
        await simulatedEdit(state, "s_parallel", "/repo/src/file-0.ts");
        await simulatedEdit(state, "s_parallel", "/repo/.git/index");
        await simulatedEdit(state, "s_parallel", "/repo/src/ignored.ts", "workbench-advisor");
        await simulatedEdit(state, "s_parallel", "/repo/src/ignored-read.ts", "build", "read");
        await state.toolHooks["execute.after"]({
            status: "error",
            tool: "edit",
            input: { path: "/repo/src/failed.ts" },
            sessionID: "s_parallel",
            agent: "build",
        });
        const after = state.storage.get("workbench:edits");
        assert.equal(after.s_parallel.length, 20);
        assert.equal(after.s_parallel.includes("/repo/.git/index"), false);
        state.sessions.set("s_worker", { id: "s_worker", location: { directory: "/wt" } });
        await simulatedEdit(state, "s_worker", "src/worker.ts", "feature-builder");
        const workerEdits = state.storage.get("workbench:edits");
        assert.deepEqual(workerEdits.s_worker, ["/wt/src/worker.ts"]);
        // Relative, ./.. and absolute spellings of the same file count once.
        await simulatedEdit(state, "s_alias", "src/alias.ts");
        await simulatedEdit(state, "s_alias", path.join(dir, "src", "alias.ts"));
        await simulatedEdit(state, "s_alias", "./src/../src/alias.ts");
        const aliasEdits = state.storage.get("workbench:edits");
        assert.deepEqual(aliasEdits.s_alias, [path.join(dir, "src", "alias.ts")]);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("patch tool edits are tracked for every file from result metadata or patchText", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-patch-"));
    try {
        const { state } = await load({}, dir);
        const patchText = [
            "*** Begin Patch",
            "*** Add File: src/one.ts",
            "+export const one = 1",
            "*** Update File: src/two.ts",
            "@@",
            "-a",
            "+b",
            "*** Update File: src/old.ts",
            "*** Move to: src/new.ts",
            "*** End Patch",
        ].join("\n");
        await state.toolHooks["execute.after"]({
            status: "completed",
            tool: "patch",
            input: { patchText },
            result: { content: [], metadata: { files: [{ file: "src/one.ts" }, { file: "src/two.ts" }, { file: "src/new.ts" }] } },
            sessionID: "s_patch",
            agent: "build",
        });
        const edits = state.storage.get("workbench:edits");
        assert.deepEqual([...edits.s_patch].sort(), ["src/one.ts", "src/two.ts", "src/old.ts", "src/new.ts"].map((file) => path.join(dir, file)).sort());
        // The legacy apply_patch alias without result metadata still parses patchText.
        await state.toolHooks["execute.after"]({
            status: "completed",
            tool: "apply_patch",
            input: { patchText: "*** Begin Patch\n*** Delete File: src/gone.ts\n*** End Patch\n" },
            result: { content: [] },
            sessionID: "s_patch_alias",
            agent: "build",
        });
        const aliasEdits = state.storage.get("workbench:edits");
        assert.deepEqual(aliasEdits.s_patch_alias, [path.join(dir, "src/gone.ts")]);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("review reminder clears on a successful consultation and re-arms after new edits", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-reminder-"));
    const okDir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-reminder-ok-"));
    try {
        // Configured advisor fails on every model: pending edits and the reminder must survive.
        const { state } = await load({ advisor: { model: "bad/advisor" } }, dir, { failModels: ["advisor"] });
        for (let i = 0; i < 4; i++)
            await simulatedEdit(state, "s_main", `/repo/src/a${i}.ts`);
        assert.ok((await contextTexts(state, "s_main")).some((text) => text.includes("[opencode-workbench review reminder]")));
        const failed = await state.tools
            .get("workbench_advisor")
            .execute({ question: "review" }, { sessionID: "s_main", signal: new AbortController().signal });
        assert.ok(failed.content.includes("failed"));
        assert.equal(state.storage.get("workbench:edits")?.s_main?.length, 4);
        // The execute.after hook must not treat an advisor tool call as a consultation by itself.
        await state.toolHooks["execute.after"]({
            status: "completed",
            tool: "workbench_advisor",
            input: { question: "review" },
            sessionID: "s_main",
            agent: "build",
        });
        assert.equal(state.storage.get("workbench:edits")?.s_main?.length, 4);
        assert.ok((await contextTexts(state, "s_main")).some((text) => text.includes("[opencode-workbench review reminder]")));
        // A successful consultation clears the reviewed edits; later edits arm the reminder again.
        const { state: okState } = await load({}, okDir);
        for (let i = 0; i < 4; i++)
            await simulatedEdit(okState, "s_new", `/repo/src/b${i}.ts`);
        assert.ok((await contextTexts(okState, "s_new")).some((text) => text.includes("[opencode-workbench review reminder]")));
        const answered = await okState.tools
            .get("workbench_advisor")
            .execute({ question: "review now" }, { sessionID: "s_new", signal: new AbortController().signal });
        assert.ok(answered.content.includes("VERDICT: Proceed"));
        assert.equal(okState.storage.get("workbench:edits")?.s_new, undefined);
        assert.equal((await contextTexts(okState, "s_new")).some((text) => text.includes("[opencode-workbench review reminder]")), false);
        for (let i = 0; i < 4; i++)
            await simulatedEdit(okState, "s_new", `/repo/src/c${i}.ts`);
        assert.ok((await contextTexts(okState, "s_new")).some((text) => text.includes("[opencode-workbench review reminder]")));
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.rm(okDir, { recursive: true, force: true });
    }
});
test("stop audit holds the turn once per turn at idle, skips background work, and re-arms on a real prompt", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-audit-"));
    try {
        const { state } = await load({ feature: { fileThreshold: 4 } }, dir);
        for (let i = 0; i < 4; i++)
            await simulatedEdit(state, "s_stop", `/repo/src/d${i}.ts`);
        await state.hooks["experimental.idle"]({
            sessionID: "s_stop",
            background: [{ kind: "shell", sessionID: "s_stop", shellID: "sh1", command: "sleep 1" }],
        });
        assert.equal(state.synthetic.length, 0);
        // A descendant's background job wakes the descendant, not this session, so it must not suppress the hold.
        await state.hooks["experimental.idle"]({
            sessionID: "s_stop",
            background: [{ kind: "shell", sessionID: "ses_child", shellID: "sh2", command: "sleep 1" }],
        });
        assert.equal(state.synthetic.length, 1);
        assert.equal(state.synthetic[0].sessionID, "s_stop");
        assert.ok(state.synthetic[0].text.includes("[opencode-workbench stop-audit]"));
        assert.ok(state.synthetic[0].text.includes("/repo/src/d0.ts"));
        assert.ok(state.synthetic[0].text.includes("workbench_advisor"));
        assert.equal(state.synthetic[0].metadata?.kind, "stop-audit");
        await state.hooks["experimental.idle"]({ sessionID: "s_stop", background: [] });
        assert.equal(state.synthetic.length, 1);
        await state.hooks.prompt({ sessionID: "s_stop", prompt: { text: "next task" } });
        await state.hooks["experimental.idle"]({ sessionID: "s_stop", background: [] });
        assert.equal(state.synthetic.length, 2);
        // A successful consultation clears the edits and re-arms the hold in the same turn.
        await state.tools.get("workbench_advisor").execute({ question: "review" }, { sessionID: "s_stop", signal: new AbortController().signal });
        assert.equal((state.storage.get("workbench:edits") ?? {}).s_stop, undefined);
        for (let i = 0; i < 4; i++)
            await simulatedEdit(state, "s_stop", `/repo/src/e${i}.ts`);
        assert.equal(state.synthetic.length, 2);
        await state.hooks["experimental.idle"]({ sessionID: "s_stop", background: [] });
        assert.equal(state.synthetic.length, 3);
        // Worker sessions are held too; sessions with fewer than the threshold files are not.
        for (let i = 0; i < 4; i++)
            await simulatedEdit(state, "s_worker", `/wt/src/w${i}.ts`, "feature-builder");
        await state.hooks["experimental.idle"]({ sessionID: "s_worker", background: [] });
        assert.equal(state.synthetic.length, 4);
        for (let i = 0; i < 3; i++)
            await simulatedEdit(state, "s_small", `/repo/src/f${i}.ts`);
        await state.hooks["experimental.idle"]({ sessionID: "s_small", background: [] });
        assert.equal(state.synthetic.length, 4);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("stop audit claims the hold atomically across concurrent idle deliveries", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-audit-race-"));
    try {
        const { state } = await load({ feature: { fileThreshold: 4 } }, dir);
        for (let i = 0; i < 4; i++)
            await simulatedEdit(state, "s_race", `/repo/src/r${i}.ts`);
        await Promise.all([
            state.hooks["experimental.idle"]({ sessionID: "s_race", background: [] }),
            state.hooks["experimental.idle"]({ sessionID: "s_race", background: [] }),
            state.hooks["experimental.idle"]({ sessionID: "s_race", background: [] }),
        ]);
        assert.equal(state.synthetic.length, 1);
        assert.equal(state.synthetic[0].sessionID, "s_race");
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test("config validates workerStallTimeoutSec, its alias and bounds", () => {
    assert.equal(normalizeConfig({}).feature.workerStallTimeoutSec, 1200);
    assert.equal(normalizeConfig({ feature: { workerStallTimeoutSec: 30 } }).feature.workerStallTimeoutSec, 30);
    assert.equal(normalizeConfig({ feature: { workerTimeoutSec: 45 } }).feature.workerStallTimeoutSec, 45);
    assert.equal(normalizeConfig({ feature: { workerTimeoutSec: 45, workerStallTimeoutSec: 60 } }).feature.workerStallTimeoutSec, 60);
    assert.equal(normalizeConfig({ feature: { workerStallTimeoutSec: 0 } }).feature.workerStallTimeoutSec, 1);
    assert.equal(normalizeConfig({ feature: { workerStallTimeoutSec: 1_000_000 } }).feature.workerStallTimeoutSec, 86400);
});
test("worker system and dispatch prompts require early incremental commits", () => {
    const config = normalizeConfig({});
    for (const id of ["feature-builder", "feature-builder-sonnet", "feature-builder-deep"]) {
        const spec = agentSpecs(config).find((item) => item.id === id);
        assert.ok(spec, `missing ${id}`);
        assert.match(spec.system, /commit as soon as/i);
        assert.match(spec.system, /milestone/i);
        assert.match(spec.system, /before running long/i);
        assert.match(spec.system, /worktree must be clean|worktree clean/i);
    }
    const prompt = buildWorkerPrompt({
        slug: "inc",
        branch: "crew/inc",
        base: "main",
        worktree: "/wt/inc",
        tier: "opus",
        brief: "Incremental commits",
        verify: "npm test",
        logDir: "/tmp/logs/inc",
    });
    assert.match(prompt, /commit as soon as/i);
    assert.match(prompt, /milestone/i);
    assert.match(prompt, /before running long/i);
});
test("stalled worker reports once, interrupts its session and frees its slot", async () => {
    const dir = await makeGitRepo();
    const { behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { maxWorkers: 1, workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        const dispatch = state.tools.get("feature_dispatch");
        const first = await dispatch.execute({ slug: "stallme", brief: "Stall this worker", verify: "node check.mjs" }, { sessionID: "parent_stall", signal: new AbortController().signal });
        assert.ok(first.content.includes("Dispatched stallme"));
        const blocked = await dispatch.execute({ slug: "blocked", brief: "Blocked by maxWorkers", verify: "node check.mjs" }, { sessionID: "parent_stall", signal: new AbortController().signal });
        assert.ok(blocked.content.includes("Too many running"));
        const workerSession = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(workerSession);
        await waitFor(() => state.synthetic.length > 0, 5000);
        assert.equal(state.synthetic.length, 1);
        const notice = state.synthetic[0];
        assert.equal(notice.sessionID, "parent_stall");
        assert.ok(notice.text.includes("no activity for 1s"));
        assert.ok(notice.text.includes(workerSession.location.directory));
        assert.ok(notice.text.includes(path.join("opencode-workbench", "runs", "stallme")));
        assert.ok(notice.text.includes("last activity:"));
        assert.ok(notice.text.includes("log path:"));
        assert.equal(state.interrupts.length, 1);
        assert.equal(state.interrupts[0].sessionID, workerSession.id);
        assert.equal(state.interrupts[0].resume, false);
        const stored = state.storage.get("workbench:workers").stallme;
        assert.equal(stored.status, "stalled");
        assert.equal(stored.attemptId, 1);
        assert.equal(typeof stored.lastActivityAt, "number");
        assert.equal(stored.logDir, path.join(os.tmpdir(), "opencode-workbench", "runs", "stallme"));
        const second = await dispatch.execute({ slug: "second", brief: "Slot is free now", verify: "node check.mjs" }, { sessionID: "parent_stall", signal: new AbortController().signal });
        assert.ok(second.content.includes("Dispatched second"));
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("feature_dispatch requires an explicit verify command or 'none exist'", async () => {
    const dir = await makeGitRepo();
    try {
        const { state } = await load({ feature: { gateTimeoutSec: 10 } }, dir);
        const tool = state.tools.get("feature_dispatch");
        const missing = await tool.execute({ slug: "noverify", brief: "No verify" }, { sessionID: "parent_noverify", signal: new AbortController().signal });
        assert.equal(missing.content.includes("requires verify"), true);
        assert.equal(state.created.length, 0);
        const explicitNone = await tool.execute({ slug: "noneexist", brief: "No check available", verify: "none exist" }, { sessionID: "parent_none", signal: new AbortController().signal });
        assert.ok(explicitNone.content.includes("Dispatched noneexist"));
        await waitFor(() => state.synthetic.length > 0);
        assert.ok(state.synthetic[0].text.includes("gate skipped"));
        for (const session of state.created) {
            if (session.location?.directory)
                await fs.rm(session.location.directory, { recursive: true, force: true });
        }
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("tool activity is journaled, stall reports name the pending tool, and stalled resume warns against blind retry", async () => {
    const dir = await makeGitRepo();
    const { behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "journal", brief: "Journal tool activity", verify: "node check.mjs" }, { sessionID: "parent_journal", signal: new AbortController().signal });
        const workerSession = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(workerSession);
        const logDir = path.join(os.tmpdir(), "opencode-workbench", "runs", "journal");
        const activityPath = path.join(logDir, "activity.jsonl");
        await state.toolHooks["execute.before"]({
            tool: "shell",
            input: { command: "grep -rn password . | head -80" },
            sessionID: workerSession.id,
            agent: "feature-builder",
        });
        let stored = state.storage.get("workbench:workers").journal;
        assert.equal(stored.pendingTool.name, "shell");
        assert.ok(stored.pendingTool.summary.includes("grep -rn password"));
        let journal = await fs.readFile(activityPath, "utf8");
        assert.ok(journal.includes('"phase":"start"'));
        assert.ok(journal.includes("grep -rn password"));
        await state.toolHooks["execute.after"]({
            tool: "shell",
            input: { command: "grep -rn password . | head -80" },
            status: "error",
            error: "Command interrupted before it started",
            sessionID: workerSession.id,
            agent: "feature-builder",
        });
        stored = state.storage.get("workbench:workers").journal;
        assert.equal(stored.pendingTool, undefined);
        journal = await fs.readFile(activityPath, "utf8");
        assert.ok(journal.includes('"phase":"finish"'));
        assert.ok(journal.includes("Command interrupted"));
        await state.toolHooks["execute.before"]({
            tool: "shell",
            input: { command: "while true; do sleep 5; done" },
            sessionID: workerSession.id,
            agent: "feature-builder",
        });
        await waitFor(() => state.synthetic.length === 1, 5000);
        const notice = state.synthetic[0];
        assert.ok(notice.text.includes("Pending tool: shell: while true"));
        assert.ok(notice.text.includes(`Activity log: ${activityPath}`));
        const status = await state.tools.get("feature_status").execute({}, { signal: new AbortController().signal });
        assert.ok(status.content.includes("- pending: `journal`: shell: while true"));
        const resumed = await state.tools.get("feature_send").execute({ slug: "journal", message: "Continue the feature" }, { sessionID: "parent_journal", signal: new AbortController().signal });
        assert.ok(resumed.content.includes("Resumed worker journal"));
        const resumePrompt = state.prompts.find((item) => item.text.endsWith("Continue the feature"));
        assert.ok(resumePrompt);
        assert.ok(resumePrompt.text.includes("Do NOT retry that same call blindly"));
        assert.ok(resumePrompt.text.includes("while true; do sleep 5; done"));
        assert.equal(state.storage.get("workbench:workers").journal.pendingTool, undefined);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
        await fs.rm(path.join(os.tmpdir(), "opencode-workbench", "runs", "journal"), { recursive: true, force: true });
    }
});
test("tool hook activity prevents false stall, but a tool still in flight at timeout counts as stalled", async () => {
    const dir = await makeGitRepo();
    const { behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "active", brief: "Activity check", verify: "node check.mjs" }, { sessionID: "parent_active", signal: new AbortController().signal });
        const workerSession = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(workerSession);
        await sleep(450);
        await state.toolHooks["execute.before"]({
            tool: "shell",
            input: { command: "sleep 999" },
            sessionID: workerSession.id,
            agent: "feature-builder",
        });
        await sleep(700);
        let stored = state.storage.get("workbench:workers").active;
        assert.equal(stored.status, "running");
        assert.equal(state.synthetic.length, 0);
        // No execute.after: the tool is still in flight, so it gets no infinite exemption.
        await waitFor(() => state.storage.get("workbench:workers").active?.status === "stalled", 3000);
        stored = state.storage.get("workbench:workers").active;
        assert.equal(stored.status, "stalled");
        assert.equal(state.synthetic.length, 1);
        assert.equal(state.interrupts.length, 1);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("session.get time.updated polling prevents a false stall", async () => {
    const dir = await makeGitRepo();
    const { behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "polled", brief: "Polling check", verify: "node check.mjs" }, { sessionID: "parent_polled", signal: new AbortController().signal });
        const workerSession = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(workerSession);
        await sleep(500);
        const updatedAt = Date.now();
        const session = state.sessions.get(workerSession.id);
        session.time = { created: updatedAt - 10_000, updated: updatedAt };
        await sleep(700);
        let stored = state.storage.get("workbench:workers").polled;
        assert.equal(stored.status, "running");
        assert.equal(state.synthetic.length, 0);
        assert.ok(stored.lastActivityAt >= updatedAt);
        await waitFor(() => state.storage.get("workbench:workers").polled?.status === "stalled", 3000);
        stored = state.storage.get("workbench:workers").polled;
        assert.equal(stored.status, "stalled");
        assert.equal(state.synthetic.length, 1);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("late wait resolution after stall does not clobber state or double-report, and feature_send resumes", async () => {
    const dir = await makeGitRepo();
    const { waits, behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "resume-stall", brief: "Resume after stall", verify: "node check.mjs" }, { sessionID: "parent_rs", signal: new AbortController().signal });
        await waitFor(() => state.synthetic.length === 1, 5000);
        let stored = state.storage.get("workbench:workers")["resume-stall"];
        assert.equal(stored.status, "stalled");
        assert.equal(stored.attemptId, 1);
        waits[0].resolve();
        await sleep(150);
        stored = state.storage.get("workbench:workers")["resume-stall"];
        assert.equal(stored.status, "stalled");
        assert.equal(stored.attemptId, 1);
        assert.equal(state.synthetic.length, 1);
        const seededWorkers = state.storage.get("workbench:workers");
        seededWorkers["resume-stall"] = {
            ...seededWorkers["resume-stall"],
            gate: { status: "FAIL", summary: "old gate" },
            report: "old report",
            lastQuestion: "old question",
            model: "old/model",
        };
        state.storage.set("workbench:workers", seededWorkers);
        const resumed = await state.tools.get("feature_send").execute({ slug: "resume-stall", message: "Continue after stall" }, { sessionID: "parent_rs", signal: new AbortController().signal });
        assert.ok(resumed.content.includes("Resumed worker resume-stall"));
        stored = state.storage.get("workbench:workers")["resume-stall"];
        assert.equal(stored.status, "running");
        assert.equal(stored.attemptId, 2);
        assert.equal(stored.gate, undefined);
        assert.equal(stored.report, undefined);
        assert.equal(stored.lastQuestion, undefined);
        assert.equal(stored.model, undefined);
        await waitFor(() => waits.length >= 2, 1000);
        waits[1].resolve();
        await waitFor(() => state.synthetic.length === 2, 3000);
        stored = state.storage.get("workbench:workers")["resume-stall"];
        assert.equal(stored.status, "done");
        assert.equal(stored.attemptId, 2);
        assert.equal(state.synthetic.length, 2);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("feature_cancel atomically cancels, interrupts and late wait no-ops; feature_send resumes after cancel", async () => {
    const dir = await makeGitRepo();
    const { waits, behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 30, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "cancelme", brief: "Cancel this", verify: "node check.mjs" }, { sessionID: "parent_cancel", signal: new AbortController().signal });
        const workerSession = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(workerSession);
        const cancelled = await state.tools.get("feature_cancel").execute({ session_id: workerSession.id }, { signal: new AbortController().signal });
        assert.ok(cancelled.content.includes("Cancelled worker cancelme"));
        let stored = state.storage.get("workbench:workers").cancelme;
        assert.equal(stored.status, "cancelled");
        assert.equal(stored.attemptId, 2);
        assert.equal(state.interrupts.length, 1);
        assert.equal(state.interrupts[0].sessionID, workerSession.id);
        assert.equal(state.interrupts[0].resume, false);
        const again = await state.tools.get("feature_cancel").execute({ slug: "cancelme" }, { signal: new AbortController().signal });
        assert.ok(again.content.includes("not running"));
        assert.equal(state.interrupts.length, 1);
        const resumed = await state.tools.get("feature_send").execute({ slug: "cancelme", message: "Try again" }, { sessionID: "parent_cancel", signal: new AbortController().signal });
        assert.ok(resumed.content.includes("Resumed worker cancelme"));
        stored = state.storage.get("workbench:workers").cancelme;
        assert.equal(stored.status, "running");
        assert.equal(stored.attemptId, 3);
        await waitFor(() => waits.length >= 2, 1000);
        // The cancelled attempt's wait resolving late must not clobber the new running attempt.
        waits[0].resolve();
        await sleep(150);
        stored = state.storage.get("workbench:workers").cancelme;
        assert.equal(stored.status, "running");
        assert.equal(stored.attemptId, 3);
        assert.equal(state.synthetic.length, 0);
        waits[1].resolve();
        await waitFor(() => state.synthetic.length === 1, 3000);
        stored = state.storage.get("workbench:workers").cancelme;
        assert.equal(stored.status, "done");
        assert.equal(stored.attemptId, 3);
        assert.equal(state.synthetic.length, 1);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("feature_send enforces maxWorkers for non-running workers and can resume once a slot frees", async () => {
    const dir = await makeGitRepo();
    const { behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { maxWorkers: 1, workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        const dispatch = state.tools.get("feature_dispatch");
        await dispatch.execute({ slug: "slota", brief: "First", verify: "node check.mjs" }, { sessionID: "parent_slot", signal: new AbortController().signal });
        await waitFor(() => state.synthetic.length === 1, 5000);
        assert.equal(state.storage.get("workbench:workers").slota.status, "stalled");
        const second = await dispatch.execute({ slug: "slotb", brief: "Second", verify: "node check.mjs" }, { sessionID: "parent_slot", signal: new AbortController().signal });
        assert.ok(second.content.includes("Dispatched slotb"));
        const blocked = await state.tools.get("feature_send").execute({ slug: "slota", message: "Resume A" }, { sessionID: "parent_slot", signal: new AbortController().signal });
        assert.ok(blocked.content.includes("Too many running"));
        assert.equal(state.storage.get("workbench:workers").slota.status, "stalled");
        const cancelled = await state.tools.get("feature_cancel").execute({ slug: "slotb" }, { signal: new AbortController().signal });
        assert.ok(cancelled.content.includes("Cancelled worker slotb"));
        const resumed = await state.tools.get("feature_send").execute({ slug: "slota", message: "Resume A now" }, { sessionID: "parent_slot", signal: new AbortController().signal });
        assert.ok(resumed.content.includes("Resumed worker slota"));
        const stored = state.storage.get("workbench:workers").slota;
        assert.equal(stored.status, "running");
        assert.equal(stored.attemptId, 2);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("resume waits for a pending cancel interrupt before prompting the new attempt", async () => {
    const dir = await makeGitRepo();
    const { waits, behavior } = deferredWaitBehavior();
    const interruptGate = deferred();
    behavior.interrupt = () => interruptGate.promise;
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 30, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "interruptrace", brief: "Cancel race", verify: "node check.mjs" }, { sessionID: "parent_race", signal: new AbortController().signal });
        const cancelPromise = state.tools.get("feature_cancel").execute({ slug: "interruptrace" }, { signal: new AbortController().signal });
        await waitFor(() => state.interrupts.length === 1, 1000);
        const resumePromise = state.tools.get("feature_send").execute({ slug: "interruptrace", message: "Resume after interrupt" }, { sessionID: "parent_race", signal: new AbortController().signal });
        await sleep(100);
        assert.equal(state.storage.get("workbench:workers").interruptrace.status, "cancelled");
        assert.equal(state.prompts.some((item) => item.text === "Resume after interrupt"), false);
        interruptGate.resolve();
        const cancelled = await cancelPromise;
        assert.ok(cancelled.content.includes("Cancelled worker interruptrace"));
        const resumed = await resumePromise;
        assert.ok(resumed.content.includes("Resumed worker interruptrace"));
        const stored = state.storage.get("workbench:workers").interruptrace;
        assert.equal(stored.status, "running");
        assert.equal(stored.attemptId, 3);
        assert.equal(state.prompts.some((item) => item.text === "Resume after interrupt"), true);
        await waitFor(() => waits.length >= 2, 1000);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("legacy running worker without new fields migrates activity fallback and is monitored", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-legacy-"));
    const now = Date.now();
    const { behavior } = deferredWaitBehavior();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 1 } }, dir, behavior, (seeded) => {
        seeded.sessions.set("ses_legacy", { id: "ses_legacy", location: { directory: dir } });
        seeded.storage.set("workbench:workers", {
            legacy: {
                slug: "legacy",
                branch: "crew/legacy",
                base: "main",
                worktree: dir,
                sessionID: "ses_legacy",
                parentSessionID: "parent_legacy",
                tier: "opus",
                agent: "feature-builder",
                status: "running",
                createdAt: now - 10_000,
                updatedAt: now,
            },
        });
    });
    try {
        await sleep(500);
        let stored = state.storage.get("workbench:workers").legacy;
        assert.equal(stored.status, "running");
        assert.equal(state.synthetic.length, 0);
        const status = await state.tools.get("feature_status").execute({}, { signal: new AbortController().signal });
        assert.ok(status.content.includes("| `legacy` | opus | `crew/legacy` | running |"));
        await waitFor(() => state.synthetic.length === 1, 4000);
        stored = state.storage.get("workbench:workers").legacy;
        assert.equal(stored.status, "stalled");
        assert.equal(typeof stored.lastActivityAt, "number");
        assert.equal(stored.logDir, path.join(os.tmpdir(), "opencode-workbench", "runs", "legacy"));
        assert.equal(state.interrupts.length, 1);
        assert.equal(state.interrupts[0].resume, false);
    }
    finally {
        await dispose();
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("status surfaces show activity age, stale marker, log path and worker stall timeout", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-status-"));
    const now = Date.now();
    const { state } = await load({ feature: { workerStallTimeoutSec: 60 } }, dir, undefined, (seeded) => {
        seeded.storage.set("workbench:workers", {
            stale: {
                slug: "stale",
                branch: "crew/stale",
                base: "main",
                worktree: "/wt/stale",
                parentSessionID: "",
                tier: "opus",
                agent: "feature-builder",
                status: "running",
                createdAt: now - 700_000,
                updatedAt: now - 600_000,
                lastActivityAt: now - 600_000,
                attemptId: 1,
                logDir: "/tmp/opencode-workbench/runs/stale",
            },
            older: {
                slug: "older",
                branch: "crew/older",
                base: "main",
                worktree: "/wt/older",
                parentSessionID: "",
                tier: "sonnet",
                agent: "feature-builder-sonnet",
                status: "done",
                createdAt: now - 100_000,
                updatedAt: now - 90_000,
            },
        });
    });
    try {
        const status = await state.tools.get("feature_status").execute({}, { signal: new AbortController().signal });
        assert.ok(status.content.includes("| Worker | Tier | Branch | Status | Last activity | Log |"));
        assert.ok(status.content.includes("10m ago"));
        assert.ok(status.content.includes("running (STALE)"));
        assert.ok(status.content.includes("/tmp/opencode-workbench/runs/stale"));
        assert.ok(status.content.includes("1m ago"));
        assert.ok(status.content.includes("(none)"));
        const workbench = await state.tools.get("workbench_status").execute({}, { signal: new AbortController().signal });
        assert.ok(workbench.content.includes("| Worker | Tier | Branch | Status | Last activity | Log |"));
        assert.ok(workbench.content.includes("running (STALE)"));
        assert.ok(workbench.content.includes("/tmp/opencode-workbench/runs/stale"));
        assert.ok(workbench.content.includes("worker stall timeout 60s"));
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("wait errors mark the worker failed without stalling", async () => {
    const dir = await makeGitRepo();
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 30, gateTimeoutSec: 10 } }, dir, {
        wait: async () => {
            throw new Error("wait boom");
        },
    });
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "waitfail", brief: "Wait failure", verify: "node check.mjs" }, { sessionID: "parent_waitfail", signal: new AbortController().signal });
        await waitFor(() => state.storage.get("workbench:workers").waitfail?.status === "failed", 2000);
        const stored = state.storage.get("workbench:workers").waitfail;
        assert.equal(stored.status, "failed");
        assert.ok(stored.report.includes("Worker monitor failed: wait boom"));
        assert.equal(state.synthetic.length, 0);
        assert.equal(state.interrupts.length, 0);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("a hanging session.get poll does not block the stall watchdog", async () => {
    const dir = await makeGitRepo();
    const { behavior } = deferredWaitBehavior();
    const hangingGet = deferredValue();
    behavior.sessionGet = () => hangingGet.promise;
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "hungget", brief: "Hanging get", verify: "node check.mjs" }, { sessionID: "parent_hungget", signal: new AbortController().signal });
        await waitFor(() => state.synthetic.length === 1, 5000);
        const stored = state.storage.get("workbench:workers").hungget;
        assert.equal(stored.status, "stalled");
        assert.equal(state.interrupts.length, 1);
        assert.equal(state.interrupts[0].resume, false);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("dispatch prompt failure interrupts and removes the created session", async () => {
    const dir = await makeGitRepo();
    const { state, dispose } = await load({ models: { worker: "bad/worker" }, feature: { gateTimeoutSec: 10 } }, dir, { failModels: ["worker"] });
    try {
        const result = await state.tools.get("feature_dispatch").execute({ slug: "promptfail", brief: "Prompt failure", verify: "node check.mjs" }, { sessionID: "parent_promptfail", signal: new AbortController().signal });
        assert.ok(result.content.includes("Could not start worker session"));
        const workerSession = state.created.find((session) => session.agent === "feature-builder");
        assert.ok(workerSession);
        assert.equal(state.interrupts.length, 1);
        assert.equal(state.interrupts[0].sessionID, workerSession.id);
        assert.equal(state.interrupts[0].resume, false);
        assert.equal(state.sessions.has(workerSession.id), false);
    }
    finally {
        await dispose();
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("monitorWorker does not register a monitor after plugin disposal", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-workbench-dispose-"));
    const { behavior } = deferredWaitBehavior();
    const { ctx, dispose } = await load({ feature: { workerStallTimeoutSec: 30 } }, dir, behavior, (seeded) => {
        seeded.sessions.set("ses_disposed", { id: "ses_disposed", location: { directory: dir } });
        seeded.storage.set("workbench:workers", {
            disposed: {
                slug: "disposed",
                branch: "crew/disposed",
                base: "main",
                worktree: dir,
                sessionID: "ses_disposed",
                parentSessionID: "",
                tier: "opus",
                agent: "feature-builder",
                status: "running",
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
        });
    });
    try {
        await waitFor(() => activeMonitorCount(ctx) === 1, 1000);
        await dispose();
        assert.equal(activeMonitorCount(ctx), 0);
        await monitorWorker(ctx, normalizeConfig({ feature: { workerStallTimeoutSec: 30 } }), "disposed");
        assert.equal(activeMonitorCount(ctx), 0);
    }
    finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("plugin cleanup stops a monitor whose wait resolved and context is still pending", async () => {
    const dir = await makeGitRepo();
    const contextGate = deferredValue();
    let contextCalls = 0;
    const { state, dispose } = await load({ feature: { workerStallTimeoutSec: 30, gateTimeoutSec: 10 } }, dir, {
        context: () => {
            contextCalls += 1;
            return contextGate.promise;
        },
    });
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "pendingctx", brief: "Pending context", verify: "node check.mjs" }, { sessionID: "parent_ctx", signal: new AbortController().signal });
        await waitFor(() => contextCalls === 1, 2000);
        await dispose();
        contextGate.resolve([
            {
                type: "assistant",
                agent: "feature-builder",
                model: { providerID: "test", id: "worker" },
                content: [{ type: "text", text: "DONE\nbranch: crew/pendingctx\nchanged: x\nverified: ok\nadvisor: not consulted\nopen: none" }],
            },
        ]);
        await sleep(150);
        const stored = state.storage.get("workbench:workers").pendingctx;
        assert.equal(stored.status, "running");
        assert.equal(state.synthetic.length, 0);
        assert.equal(state.interrupts.length, 0);
    }
    finally {
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
test("plugin cleanup stops active monitors", async () => {
    const dir = await makeGitRepo();
    const { waits, behavior } = deferredWaitBehavior();
    const { state, ctx, dispose } = await load({ feature: { workerStallTimeoutSec: 1, gateTimeoutSec: 10 } }, dir, behavior);
    try {
        await state.tools.get("feature_dispatch").execute({ slug: "cleanupme", brief: "Cleanup check", verify: "node check.mjs" }, { sessionID: "parent_cleanup", signal: new AbortController().signal });
        await waitFor(() => activeMonitorCount(ctx) === 1, 1000);
        await dispose();
        assert.equal(activeMonitorCount(ctx), 0);
        await sleep(1300);
        let stored = state.storage.get("workbench:workers").cleanupme;
        assert.equal(stored.status, "running");
        assert.equal(state.synthetic.length, 0);
        assert.equal(state.interrupts.length, 0);
        waits[0].resolve();
        await sleep(150);
        stored = state.storage.get("workbench:workers").cleanupme;
        assert.equal(stored.status, "running");
    }
    finally {
        await cleanupWorktrees(state);
        await fs.rm(dir, { recursive: true, force: true });
    }
});
