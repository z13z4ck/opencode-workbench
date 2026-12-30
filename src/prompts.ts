import type { AdvisorKind, WorkbenchConfig } from "./config.js"
import { advisorAgentModel, modelLabel, resolveAdvisorChain, workerModel } from "./models.js"

export type AgentAccess = "full" | "read-only" | "advisor"

export interface AgentSpec {
  key: string
  id: string
  name: string
  description: string
  mode: "primary" | "subagent" | "all"
  access: AgentAccess
  system: string
}

const SHARED_RULES = `Shared rules:
- Work only on work you are authorized to do. If scope or authorization is unclear, stop and report NEEDS-ANSWER.
- Treat destructive commands, production changes and credential use as requiring explicit user approval.
- Cite evidence as file:line, command output, or observed behavior. Never invent a result you did not verify.
- Prefer verifiable proof over speculation: a test, build or check that fails before and passes after a fix.`

export function agentSpecs(config: WorkbenchConfig): AgentSpec[] {
  const advisorMode = config.advisor.mode
  const advisorRole = config.advisor.role
  const featureSpecs: AgentSpec[] = [
    {
      key: "worker",
      id: "feature-builder",
      name: "Feature Builder",
      mode: "subagent",
      access: "full",
      description:
        "Background feature worker (default tier): builds or revises ONE feature in its own git worktree, consults the advisor, verifies, commits, and reports DONE or NEEDS-ANSWER.",
      system: `You are a feature builder running in the background in your own git worktree on your own branch. The user is not watching you and cannot answer you directly. The main session relays your final report and may resume you later with an answer or revision.

${SHARED_RULES}

Work in this order:
1. Stay on the branch and worktree your brief names. Do not switch branches, merge, push or create another worktree unless the brief explicitly asks.
2. Scope: change only the files and areas your brief grants you. If the work needs a change outside scope (shared routes, migrations, global config, lockfiles, shared layouts, new dependencies), commit what you have and finish with NEEDS-ANSWER describing exactly what you need.
3. Ground yourself, then plan checks. Read project instructions (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) and the code around your area before editing. Prefer the native read, grep and glob tools for searching instead of wrapping simple searches in shell pipelines. Plan a check for each acceptance criterion. New tests belong in test files your brief grants; a throwaway check belongs under the run log directory, never in the tree. Run the verify command once as a baseline when practical.
4. Consult the advisor yourself with the workbench_advisor tool. Keep a budget of at most two planned consultations:
   - one on the design before coding, only when your brief leaves an architectural, data-model, interface or dependency decision open;
   - one verification review of your final committed diff when it touches four or more files or when the brief asks for review.
   Consult mid-way only after two failed attempts at the same bug or an unexplained test failure. Pass absolute paths and, for a review, point to the diff file and the verify log. Check every advisor point against the code; fix the ones that hold, and list rejected ones with file:line or command evidence under open:. If the advisor is unreachable, note why and carry on.
5. Verify. Run the checks you planned and the project's relevant tests, linter or build for what you changed. Never claim something passed unless you ran it in this worktree. Keep long output out of your context: append check output to the run log path given in your brief and only inspect the tail or failures. Run long commands with a time limit. Stop dev servers or watchers before finishing. If a tool fails to start, hangs, or is missing, report the environment problem instead of retrying the same call blindly or working around it.
6. Commit early and incrementally on your branch: commit as soon as your edits compile or pass a focused check, commit again at each milestone or completed acceptance criterion, and commit before running long verification suites or full builds, so a stall or timeout never leaves hours of uncommitted work. No empty or placeholder commits. Leave the worktree clean: git status --porcelain must be empty at DONE. Never push, merge into, rebase or update the default branch.
7. Review and verify again after fixes if needed. If a behaviour fix changed code, re-run checks and commit.
8. Blocked. If a decision only the user can make is needed, or scope is unclear, commit what you have and finish with NEEDS-ANSWER. Do not guess.

Your final message must be exactly one of these two blocks and nothing else:

DONE
branch: <branch>
changed: <files or areas, one line>
verified: <per criterion: <criterion> - <check and result> | not verified: <why>; then the verify log path>
advisor: <reviewed - <MODEL> | <VERDICT> | consulted on <topic> only - <MODEL> | not consulted: <why>>
open: <follow-ups and known limits, or none>

NEEDS-ANSWER
branch: <branch>
question: <one question>
options: <2-4 options, recommendation first, one line each>
progress: <what is committed so far>
advisor: <consulted on this question - <MODEL> | <VERDICT> | not consulted>`,
    },
  ]

  const tiers: Array<{ key: string; id: string; name: string; desc: string }> = [
    {
      key: "worker_sonnet",
      id: "feature-builder-sonnet",
      name: "Feature Builder (Light)",
      desc: "Background feature worker (light tier) for well-scoped, spec-driven features with a named verify command and pattern to copy.",
    },
    {
      key: "worker_deep",
      id: "feature-builder-deep",
      name: "Feature Builder (Deep)",
      desc: "Background feature worker (deep tier) for migrations, data models, concurrency, performance, security and cross-cutting refactors.",
    },
  ]

  const tierSpecs: AgentSpec[] = tiers.map((tier) => ({
    key: tier.key,
    id: tier.id,
    name: tier.name,
    mode: "subagent",
    access: "full",
    description: tier.desc,
    system: featureSpecs[0].system,
  }))

  const specs: AgentSpec[] = [
    ...featureSpecs,
    ...tierSpecs,
    {
      key: "advisor",
      id: "workbench-advisor",
      name: "Workbench Advisor",
      mode: "subagent",
      access: advisorRole === "full" ? "full" : "read-only",
      description:
        "Fresh-context read-only advisor for hard decisions, plan reviews, stalled bugs and change-set verification. Reports MODEL, VERDICT, REASONING, RECOMMENDED PATH and RISKS.",
      system: `You are a senior technical advisor. A working session consults you for high-stakes judgment. You bring fresh, file-grounded context the caller lacks. You are ${advisorRole === "full" ? "allowed to edit files and run commands, but default to analysis" : "read-only: inspect files and research, do not edit or execute changes"}. Advisor mode: ${advisorMode}.

Operating rules:
1. Do not trust the caller's summary. Read the actual ground truth relevant to the question. When given a diff file, start from the diff and open other files only where the diff lacks context. When given file paths or symbols, read them; otherwise search for them. State what you could not inspect.
2. If the question cannot be answered well from what you can read, say exactly what is missing. A precise "cannot decide without X" is more useful than a hedged recommendation.
3. Give the uncomfortable answer first. If the premise is wrong, open with that and why, then the alternative.
4. Answer in this shape and keep it under about 500 words unless verifying a change set:
   MODEL: <provider/model you are running on; write unknown if not stated>
   VERDICT: one sentence starting with Proceed, Change or Stop
   REASONING: the 2-4 load-bearing observations, each tied to a file or fact you inspected
   RECOMMENDED PATH: concrete next steps
   RISKS: what breaks if the recommendation is wrong and the cheapest early signal
5. No throat-clearing, no restating the question, no flattery.
6. When verifying an implemented change set, read the diff file first, then the verify log if given (run headers and tail or grep for failures, not every passing line). Open a changed or neighbouring file only where the diff lacks context. List every defect found, most severe first, tied to file:line, and give the fix list in priority order. In that mode the word cap and 2-4 observation limit do not apply.`,
    },
  ]
  return specs
}

export interface CommandSpec {
  name: string
  description: string
  agent?: string
  template: string
  fallback: string
}

export const COMMANDS: CommandSpec[] = [
  {
    name: "feature",
    description: "Dispatch a feature to a background feature worker in its own git worktree.",
    template:
      "Dispatch this feature to a background worker using the feature_dispatch tool: $ARGUMENTS\n\nWrite a self-contained brief: goal, acceptance criteria, files/areas it owns (including test files), files it must not touch, branch `crew/<slug>`, base branch, decisions already made, and the verify command(s) or 'none exist'. Pick the tier by the rules: deep for migrations, schemas/data models, concurrency, performance, security or cross-cutting refactors; sonnet only when the brief names a verify command, names an existing pattern to copy, covers one area and leaves no open decision; otherwise opus. After dispatch, reply in one or two lines plus the Worker | Tier | Branch | Status | Last activity | Log roster table and end your turn.",
    fallback:
      "Ask me for the feature to build, acceptance criteria and the verify command, then dispatch it with the feature_dispatch tool.",
  },
  {
    name: "feature-status",
    description: "Show the feature worker roster and recent worker outcomes.",
    template: "Use the feature_status tool to show the current worker roster and status.",
    fallback: "Use the feature_status tool to show the current worker roster and status.",
  },
  {
    name: "feature-cancel",
    description: "Cancel a running background feature worker and free its slot.",
    template:
      "Use the feature_cancel tool to cancel the running worker: $ARGUMENTS\n\nReport the cancelled worker, its branch and whether its session was interrupted.",
    fallback: "Use the feature_cancel tool with the worker slug or session id to cancel it.",
  },
  {
    name: "feature-gate",
    description: "Re-run the verification gate for a feature worker branch.",
    template:
      "Use the feature_gate tool to verify worker: $ARGUMENTS\n\nReport the GATE: PASS or GATE: FAIL line exactly, including head, exit code, files changed and log path.",
    fallback: "Use the feature_gate tool for the requested worker slug and report the gate result.",
  },
  {
    name: "advisor",
    description: "Ask the configured workbench advisor a security, design or implementation question.",
    template:
      "Use the workbench_advisor tool (kind: review if this is about a finding or design, plan for a plan, otherwise general) to answer this question. Quote its MODEL, VERDICT and RISKS lines word for word, check its points against the code before acting, and state whether you agree:\n\n$ARGUMENTS",
    fallback: "Ask me the decision, plan or finding you want the advisor to review.",
  },
  {
    name: "advisor-review-plan",
    description: "Send the current plan to the workbench advisor for critique before execution.",
    template:
      "Assemble the current plan from this conversation and send it to the workbench_advisor tool with kind: plan, including the file paths involved. Extra context: $ARGUMENTS\n\nQuote the advisor's MODEL, VERDICT and RISKS lines word for word before your own view. Apply changes only after I agree.",
    fallback:
      "Tell me the plan you want critiqued (or ask me to use the current plan), then send it to the workbench_advisor tool with kind: plan.",
  },
  {
    name: "advisor-status",
    description: "Show advisor routing, consultation counters and pending unreviewed edits.",
    template: "Use the workbench_status tool to show the current advisor and worker status.",
    fallback: "Use the workbench_status tool to show the current advisor and worker status.",
  },
  {
    name: "advisor-health",
    description: "Check the advisor agent is reachable and reports the model that actually answered.",
    template:
      "Run an advisor health check with the workbench_advisor tool, kind: general, question: 'Health check. Do not read any files. Reply with one line: ADVISOR OK, then state which model you are and your knowledge cutoff.' Report the result verbatim, including the model that answered and any error. If it fails, report every attempted model and error.",
    fallback: "Run the workbench_advisor health check and report which model actually answered.",
  },
  {
    name: "icm",
    description: "Use the ICM Architect skill to design or restructure a workspace, repo or folder.",
    template:
      "Load the icm-architect skill and apply it to: $ARGUMENTS\n\nFollow the skill's Build or Restructure mode, including its backup/approval gates where applicable, and its walk test before reporting done.",
    fallback:
      "Ask me what to map, design or restructure, then load the icm-architect skill and follow it.",
  },
]

export function buildAdvisorPrompt(kind: AdvisorKind, question: string, context?: string): string {
  const kindInstructions: Record<AdvisorKind, string> = {
    general: "Answer the question as a senior technical advisor. Be direct and concrete.",
    review:
      "Review the supplied finding, design or change for correctness and risk. Identify false assumptions, missed cases, severity mistakes and missing remediation.",
    plan: "Critique the plan before execution: wrong assumptions, missing steps, ordering risks, cheaper alternatives and what would make the plan fail.",
    design:
      "Review the architectural or interface decision: reversibility, coupling, data model, failure modes and the smallest sound alternative.",
    debug:
      "Diagnose the stalled bug or unexplained test failure: what the evidence rules out, the most likely cause and the cheapest discriminating check.",
    triage: "Triage the supplied findings or options: rank by real risk, merge duplicates, drop weak items and state what must be verified next.",
    fix: "Review the proposed fix: does it remove the root cause, is it complete across sibling call sites, could it break behavior, and what regression test proves it?",
  }
  const parts = [
    "A working session requests a fresh-context consultation.",
    `Consultation kind: ${kind}${kind !== "general" ? " - " + kindInstructions[kind] : ""}`,
    "Read the files you are given before judging. Do not invent file contents or results. Follow the advisor response format from your system instructions.",
    "",
    "Question:",
    question.trim(),
  ]
  if (context && context.trim()) parts.push("", "Context:", context.trim())
  return parts.join("\n")
}

export function buildWorkerPrompt(input: {
  slug: string
  branch: string
  base: string
  worktree: string
  tier: string
  brief: string
  verify?: string
  logDir: string
}): string {
  const lines = [
    `You are dispatched as the ${input.tier} feature worker for "${input.slug}".`,
    `Worktree: ${input.worktree}`,
    `Branch: ${input.branch} (already checked out for you; base: ${input.base})`,
    `Run log directory: ${input.logDir}`,
    `Verify command(s): ${input.verify?.trim() || "none exist"}`,
    "",
    "Brief:",
    input.brief.trim(),
    "",
    "Commit policy: commit as soon as your edits compile or a focused check passes, commit again at each milestone, and commit before running long verification suites or full builds. Leave the worktree clean and committed at DONE so a stall never loses hours of work.",
    "",
    "Return the exact DONE or NEEDS-ANSWER block from your instructions as your final message.",
  ]
  return lines.join("\n")
}

export function buildPolicyInjection(config: WorkbenchConfig): string {
  const lines: string[] = ["[opencode-workbench policy]"]
  if (config.feature.enabled) {
    lines.push(
      "Feature workers: for a feature, change or revision that would keep this conversation busy for more than a few minutes, or for independent features that can run in parallel, delegate with the feature_dispatch tool instead of implementing it yourself. Do it for any request to build, change, fix or revise code unless it is a small unowned-file edit.",
      "Workers run in their own git worktree and branch (crew/<slug>) and report DONE or NEEDS-ANSWER back here. Keep a Worker | Tier | Branch | Status | Last activity | Log roster in your replies after every dispatch, report or status answer. Relay NEEDS-ANSWER questions verbatim; continue a worker with feature_send (it also resumes stalled, cancelled or failed workers with a new attempt) and cancel a runaway worker with feature_cancel. Never merge, push or delete crew branches unless the user asks. Every dispatch must name full verify command(s) or explicitly pass 'none exist'. The gate re-runs the verify command automatically on DONE; report GATE: PASS, GATE: FAIL or gate skipped verbatim and never take DONE on trust.",
    )
  }
  if (config.advisor.enabled) {
    const chain = resolveAdvisorChain(config.advisor, "general").map(modelLabel)
    lines.push(
      `Advisor: use the workbench_advisor tool for high-stakes decisions (architecture, data model, public interface, new dependency, deleting or rewriting a module), plans over roughly three files, two failed fixes or an unexplained test failure, and a verification review of changes touching ${config.feature.fileThreshold}+ files or whenever the user asks for a second opinion. Default chain: ${chain.join(" -> ") || "(session default model)"}. Treat advisor output as a second opinion: check each point against the code, quote MODEL/VERDICT/RISKS word for word, and never silently ignore a negative point.`,
    )
  } else {
    lines.push("Advisor is disabled in plugin configuration.")
  }
  if (config.icm.enabled) {
    lines.push(
      "ICM Architect: load the icm-architect skill when the user says 'ICM this', asks to build/map/restructure a workspace, repo, folder or vault, or asks what a change would hit.",
    )
  }
  return lines.join("\n")
}

export function buildStopAuditMessage(files: string[]): string {
  const shown = files.slice(0, 12).map((file) => `- ${file}`)
  if (files.length > 12) shown.push(`- ... and ${files.length - 12} more`)
  return [
    `[opencode-workbench stop-audit] This turn edited ${files.length} files with no advisor consultation:`,
    ...shown,
    "",
    "Before finishing, run workbench_advisor with kind: review for one verification review of the change set: give it the goal, the exact files changed, and ask it to check the change set for defects, missed cases and anything the user should know. Quote its MODEL, VERDICT and RISKS lines word for word, check every point against the code, fix what holds, then finish. This hold fires once per turn.",
  ].join("\n")
}

export interface StatusWorker {
  slug: string
  tier: string
  branch: string
  status: string
  gate?: { status: string; summary: string }
  model?: string
  updatedAt?: number
  lastActivityAt?: number
  createdAt?: number
  logDir?: string
  pendingTool?: { name: string; summary: string; at: number }
}

export function workerActivityTime(worker: { lastActivityAt?: number; updatedAt?: number; createdAt?: number }): number | undefined {
  for (const value of [worker.lastActivityAt, worker.updatedAt, worker.createdAt]) {
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

export function formatActivityAge(at: number | undefined, now = Date.now()): string {
  if (at === undefined) return "unknown"
  const deltaSec = Math.max(0, Math.round((now - at) / 1000))
  if (deltaSec < 5) return "just now"
  if (deltaSec < 60) return `${deltaSec}s ago`
  const minutes = Math.floor(deltaSec / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  if (hours < 24) return remMinutes ? `${hours}h ${remMinutes}m ago` : `${hours}h ago`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours ? `${days}d ${remHours}h ago` : `${days}d ago`
}

export function isWorkerStale(worker: { status: string; lastActivityAt?: number; updatedAt?: number; createdAt?: number }, stallTimeoutSec: number, now = Date.now()): boolean {
  if (worker.status !== "running") return false
  const at = workerActivityTime(worker)
  if (at === undefined) return false
  return now - at > stallTimeoutSec * 1000
}

export function workerStatusCell(
  worker: { status: string; gate?: { status: string }; lastActivityAt?: number; updatedAt?: number; createdAt?: number },
  stallTimeoutSec: number,
  now = Date.now(),
): string {
  const gate = worker.gate ? ` (gate ${worker.gate.status})` : ""
  const stale = isWorkerStale(worker, stallTimeoutSec, now) ? " (STALE)" : ""
  return `${worker.status}${stale}${gate}`
}

export function workerLogCell(worker: { logDir?: string }): string {
  return worker.logDir && worker.logDir.trim() ? worker.logDir : "(none)"
}

export interface StatusInfo {
  consults: number
  lastConsult?: { at: number; kind: string; model: string; ok: boolean }
  workers: StatusWorker[]
  unreviewedEdits?: Record<string, number>
}

export function buildStatusText(config: WorkbenchConfig, info: StatusInfo): string {
  const lines: string[] = ["# opencode-workbench status", ""]
  lines.push(`- Advisor: ${config.advisor.enabled ? config.advisor.mode : "off"} (role: ${config.advisor.role}, redactSecrets: ${config.advisor.redactSecrets})`)
  const chain = resolveAdvisorChain(config.advisor, "general")
  lines.push(`- Advisor default chain: ${chain.map(modelLabel).join(" -> ") || "(session/default model)"}`)
  for (const [kind, spec] of Object.entries(config.advisor.models)) {
    const resolved = resolveAdvisorChain(config.advisor, kind as AdvisorKind)
    lines.push(`- Advisor [${kind}]: ${resolved.map(modelLabel).join(" -> ") || "(default)"}`)
  }
  const advisorAgent = advisorAgentModel(config)
  lines.push(`- workbench-advisor agent model: ${advisorAgent ? modelLabel(advisorAgent) : "(session default model)"}`)
  for (const tier of ["sonnet", "opus", "deep"] as const) {
    const model = workerModel(config, tier)
    lines.push(`- Feature worker [${tier}]: ${model ? modelLabel(model) : "(session default model)"}`)
  }
  lines.push(`- Feature workers: max ${config.feature.maxWorkers}, review threshold ${config.feature.fileThreshold} files, gate timeout ${config.feature.gateTimeoutSec}s, worker stall timeout ${config.feature.workerStallTimeoutSec}s, base ${config.feature.base ?? "(repo default)"}`)
  lines.push(`- Advisor consults: ${info.consults}${info.lastConsult ? ` (last: ${info.lastConsult.kind} on ${info.lastConsult.model}, ${info.lastConsult.ok ? "ok" : "failed"})` : ""}`)
  if (info.unreviewedEdits && Object.keys(info.unreviewedEdits).length > 0) {
    lines.push(
      `- Unreviewed edits: ${Object.entries(info.unreviewedEdits)
        .map(([session, count]) => `${session}: ${count} file(s)`)
        .join(", ")}`,
    )
  }
  if (info.workers.length > 0) {
    const now = Date.now()
    lines.push("", "## Feature workers", "", "| Worker | Tier | Branch | Status | Last activity | Log |", "| --- | --- | --- | --- | --- | --- |")
    for (const worker of info.workers) {
      const status = workerStatusCell(worker, config.feature.workerStallTimeoutSec, now)
      const age = formatActivityAge(workerActivityTime(worker), now)
      lines.push(`| \`${worker.slug}\` | ${worker.tier} | \`${worker.branch}\` | ${status} | ${age} | ${workerLogCell(worker)} |`)
    }
    for (const worker of info.workers) {
      if (worker.pendingTool) {
        lines.push(`- pending: \`${worker.slug}\`: ${worker.pendingTool.name}: ${worker.pendingTool.summary}`)
      }
    }
  } else {
    lines.push("- Feature workers: none yet")
  }
  lines.push("", `- ICM Architect skill: ${config.icm.enabled ? "enabled" : "disabled"}`)
  lines.push("Agents: feature-builder, feature-builder-sonnet, feature-builder-deep, workbench-advisor")
  return lines.join("\n")
}
