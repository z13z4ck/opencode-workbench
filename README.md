<p align="center">
  <img src="assets/banner.svg" alt="opencode-workbench: background feature workers in isolated worktrees, a fresh-context advisor with model attribution, and the ICM Architect skill for OpenCode" width="100%">
</p>

# opencode-workbench

An OpenCode V2 plugin that ports the useful parts of [claude-plugins](https://github.com/z13z4ck/claude-plugins) for OpenCode: **background feature workers in isolated worktrees**, a **fresh-context advisor** with policy and report gating, and the **ICM Architect skill**.

> Status: early `0.1.4`. Targets OpenCode `2.6.x`.

## Install

The `dist/` build output is committed so GitHub installs do not need a build step:

```sh
opencode plugin add github:z13z4ck/opencode-workbench
```

Or use a local checkout in `~/.config/opencode/opencode.jsonc` or project `.opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-workbench",
      "options": {
        // all options are optional; see Configuration
      },
    },
  ],
}
```

Run `npm install && npm run compile` after changing files under `src/` when using a local checkout.

## What you get

### Feature workers

Ask the main session for a feature, change or revision. The policy tells it to delegate work over a few minutes (or independent features that can run in parallel) with the `feature_dispatch` tool instead of doing it in the main conversation.

- Each worker is a separate OpenCode session running one of three subagent tiers: `feature-builder` (default), `feature-builder-sonnet` (light) or `feature-builder-deep` (deep/hard/cross-cutting work).
- `feature_dispatch` creates a git worktree under `<repo>/.opencode/worktrees/<slug>` and a branch `crew/<slug>` from the repository default branch (or a base you name), then prompts the worker there. The worktree directory is added to `.git/info/exclude`.
- The worker gets a self-contained brief, plans checks per acceptance criterion, consults the advisor itself with `workbench_advisor`, verifies, commits on its branch, and returns a fixed `DONE` or `NEEDS-ANSWER` report. Both prompts require early and incremental commits: commit as soon as edits compile or a focused check passes, commit again at milestones, and commit before long verification runs, so a stall never leaves hours of uncommitted work.
- A background monitor waits for the worker with an inactivity watchdog (`feature.workerStallTimeoutSec`, default 1200s). It polls `session.get` `time.updated` as the liveness baseline and treats tool/session hook activity as hints. Each tool start/finish (name, sanitized input, status/error) is appended to `activity.jsonl` in the worker's run log directory, and the pending tool is shown in `feature_status` and stall reports. If a session stops reporting activity for the timeout, the worker is atomically marked `stalled` (only if it is still `running` for the same attempt), its session is interrupted with `resume: false`, the `maxWorkers` slot is freed, and the parent session receives a single report with the pending tool, activity log, worktree and run log path. A tool still in flight at timeout does not exempt the worker.
- Reports are delivered to the parent session as a synthetic notification. The report includes the model actually used (read from the session message), the worker's `advisor:` line, last activity, log path and the gate result.
- Every dispatch must pass a `verify` command, or explicitly `none exist`; a missing `verify` is rejected before any worktree or session is created. On `DONE`, the gate re-runs the brief's `verify` command in the worktree at the committed branch head: the worktree must be clean and at the branch head. It returns `GATE: PASS ...`, `GATE: FAIL ...` or `gate skipped` (only when the brief explicitly said `none exist` or for legacy records).
- `feature_send` resumes an existing worker with an answer or revision and starts watching again under a new attempt ID; this also safely resumes stalled, cancelled or failed workers. When resuming a stalled worker it prepends a recovery note naming the pending tool call and instructing the worker not to retry that same call blindly (prefer native read/grep/glob tools or a different approach). `feature_cancel` cancels a running worker by slug or session ID, atomically invalidates its attempt, frees its slot and best-effort interrupts its session.
- Nothing is merged, pushed or deleted automatically. `feature_gate` can re-run a gate on demand; `feature_status` shows the roster with last activity age, stale marker, log path and gate outcome.

Workers have full file/shell access except `question`, `git push *`, `git merge *` and `git reset --hard *` are denied. Workers never see the main conversation, so briefs must stand alone.

### Advisor

A read-only `workbench-advisor` subagent gives a fresh-context second opinion. It reads files in the caller's directory (including a worker's worktree) and answers with:

```
MODEL: <provider/model>
VERDICT: Proceed | Change | Stop ...
REASONING: ...
RECOMMENDED PATH: ...
RISKS: ...
```

The `workbench_advisor` tool creates an advisor child session, waits for its reply, and returns the actual model that answered (read from the session message, not just the requested model). It tries the configured model chain in order:

1. `advisor.models.<kind>` (`general`, `review`, `plan`, `design`, `debug`, `triage`, `fix`)
2. `advisor.models.general`
3. `advisor.model`
4. `advisor.fallbacks` in order
5. if none are configured, the session/inherited default model

Policy is injected into main sessions on each model request through the `context` hook. The plugin tracks distinct files edited through `edit`, `write`, `patch` and `apply_patch`; after the configured threshold (`feature.fileThreshold`, default 4) with no successful advisor consultation in that session, each request gets a review reminder. When a session goes idle with unreviewed edits (`experimental.idle` hook, no background work running), it is held once for that turn with a synthetic message asking for a verification review through `workbench_advisor (kind: review)`. A successful `workbench_advisor` call clears the pending edits and re-arms the hold; a failed call does not. A new user prompt (`prompt` hook) also re-arms the once-per-turn hold.

### ICM Architect

The vendored [icm-architect](https://github.com/RinDig/icm-architect) skill (MIT, copyright Jake Van Clief) is registered when `icm.enabled` is true (default). It ships the full `SKILL.md`, references, templates and scripts from `z13z4ck/claude-plugins`, pinned to upstream commit `8bc2f5610d3843b3ffa31a142effe6b6337fef3c` with that repo's MIT patches. Ask "ICM this", "map this repo", "audit this folder" or use `/icm <request>`.

## Tools

| Tool | Purpose |
| --- | --- |
| `feature_dispatch` | Spawn a background feature worker in its own worktree/branch. Parameters: `slug`, `brief`, `tier` (`sonnet`, `opus`, `deep`), `base`, `verify`. Returns immediately with the worker session ID. |
| `feature_send` | Resume a worker with an answer or revision: `slug` or `session_id`, `message`. Works for stalled, cancelled and failed workers with a new attempt ID. |
| `feature_cancel` | Cancel a running worker: `slug` or `session_id`. Marks it cancelled, frees its slot and best-effort interrupts its session. |
| `feature_status` | Show the `Worker | Tier | Branch | Status | Last activity | Log` roster with stale marker and gate outcome. |
| `feature_gate` | Re-run the verify command gate for `slug` (optional `verify` override). |
| `workbench_advisor` | Ask the advisor: `question`, optional `kind`, optional `context`. Redacts secrets when `advisor.redactSecrets` is true and clamps context. |
| `workbench_status` | Show advisor routing, consult counters, worker roster and unreviewed edit counts. |

## Commands

`/feature`, `/feature-status`, `/feature-cancel`, `/feature-gate`, `/advisor`, `/advisor-review-plan`, `/advisor-status`, `/advisor-health`, `/icm`.

## Configuration

### Suggested model routing

| Slot | Suggested model | Effort |
| --- | --- | --- |
| `feature-builder` | DeepSeek V4.1 Flash 1214 | `high` |
| `feature-builder-sonnet` | DeepSeek V4.1 Flash 1214 | `low` |
| `feature-builder-deep` | DeepSeek V4.1 Flash 1214 | `max` |
| `workbench-advisor` | Kimi K3.1 Pro | `high` |

The local configuration uses these models through Venice AI; the block below shows the exact `provider/model#variant` IDs.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-workbench",
      "options": {
        "advisor": {
          "mode": "advisory", // advisory | required | off
          "role": "read-only", // read-only | full
          "model": "venice/obliteratus-kimi-k3-1-pro#high",
          "fallbacks": [],
          "redactSecrets": true,
          "maxContextChars": 48000,
        },
        "feature": {
          "maxWorkers": 4,
          "gateTimeoutSec": 600,
          "workerStallTimeoutSec": 1200, // alias: workerTimeoutSec; 1..86400
          "fileThreshold": 4,
          // "base": "main",
        },
        "models": {
          "worker": "venice/deepseek-v4-1-flash-1214-unrestricted#high",
          "worker_sonnet": "venice/deepseek-v4-1-flash-1214-unrestricted#low",
          "worker_deep": "venice/deepseek-v4-1-flash-1214-unrestricted#max",
          "advisor": "venice/obliteratus-kimi-k3-1-pro#high",
        },
        "icm": { "enabled": true },
      },
    },
  ],
}
```

- Model references use OpenCode's `provider/model` with optional `#variant`, or the object form `{ "providerID", "id", "variant" }`.
- `models` also accepts agent IDs as aliases: `feature-builder` → `worker`, `feature-builder-sonnet` → `worker_sonnet`, `feature-builder-deep` → `worker_deep`, `workbench-advisor` → `advisor`.
- Without a configured model, workers and the advisor inherit the session model.
- `feature.workerStallTimeoutSec` (alias `feature.workerTimeoutSec`) defaults to 1200 seconds and is clamped to 1..86400. A running worker with no activity for this long is marked `stalled`, interrupted and reported to the parent; `feature_send` resumes it with a new attempt.
- Set `advisor.enabled: false` / `advisor.mode: "off"`, `feature.enabled: false`, or `icm.enabled: false` to disable individual features; commands, tools, agents and the skill are hidden accordingly.
- Only configure variant names the selected model supports in OpenCode; an unsupported variant fails that model attempt and the advisor chain moves to the next candidate.

## Limitations

- Worktrees live under `<repo>/.opencode/worktrees/<slug>` and contain tracked files only; untracked project config/dependencies are not copied. Make sure the plugin is configured globally (`~/.config/opencode/opencode.jsonc`) or committed in the repository so workers can load it in their worktree; otherwise the worker session cannot resolve its agent. Run installs/builds inside the worktree if the project needs them.
- Workers are separate sessions (not nested child sessions), because OpenCode's session-create API ignores `location` when `parentID` is set. Reports are delivered to the parent with `ctx.session.synthetic`.
- Enforcement is advisory: policy injection, edit tracking, review reminder and a once-per-turn `experimental.idle` hold. There are no `PreToolUse` / `SubagentStart` / `SubagentStop` equivalents (plan gate, background-dispatch deny, worker wait hold), and the stop-audit depends on OpenCode's experimental hook. The stall watchdog polls `session.get` and listens to tool/session hooks, then interrupts a stalled session; incremental commits limit lost work. The gate runs the configured verify command with your user permissions; treat it as a check, not a sandbox.
- macOS/Linux shell commands are supported. Windows is not tested.
- External model behavior depends on the configured provider. Advisor context is redacted best-effort before it leaves the local session.

## Development

```sh
npm install
npm test          # builds and runs unit + integration tests
npm run typecheck
npm run compile
```

See `src/tests/plugin.test.ts` for registration, advisor routing/redaction, feature dispatch/gate, stall watchdog/cancel/resume and hook tests.

## License

MIT © Aziz (z13z4ck). The vendored `icm-architect` skill retains its MIT license in `skills/icm-architect/LICENSE`.
