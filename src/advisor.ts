import type { AdvisorKind, WorkbenchConfig } from "./config.js"
import { clearEdits, extractLastAssistant, recordConsult, markConsulted } from "./feature.js"
import { modelLabel, parseModel, resolveAdvisorChain } from "./models.js"
import { buildAdvisorPrompt } from "./prompts.js"
import { clampText, redactSecrets } from "./redact.js"

type Ctx = any

export interface AdvisorInput {
  question?: string
  context?: string
  kind?: string
}

export interface AdvisorResult {
  ok: boolean
  content: string
  model?: string
  attempted: Array<{ model: string; error: string }>
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === "string" ? error : JSON.stringify(error)
}

function prepareInput(config: WorkbenchConfig, question: string, context?: string): { question: string; context?: string } {
  let q = question.trim()
  let c = context?.trim()
  if (config.advisor.redactSecrets) {
    q = redactSecrets(q).text
    if (c) c = redactSecrets(c).text
  }
  if (c) c = clampText(c, config.advisor.maxContextChars).text
  return { question: q, ...(c ? { context: c } : {}) }
}

async function callerDirectory(ctx: Ctx, callerSessionID: string | undefined): Promise<string> {
  if (callerSessionID) {
    try {
      const session = await ctx.session.get({ sessionID: callerSessionID })
      const dir = session?.location?.directory
      if (typeof dir === "string" && dir) return dir
    } catch {
      // Fall back to the plugin location.
    }
  }
  return ctx.location.directory
}

export async function consultAdvisor(
  ctx: Ctx,
  config: WorkbenchConfig,
  callerSessionID: string | undefined,
  input: AdvisorInput,
): Promise<AdvisorResult> {
  if (!config.advisor.enabled) return { ok: false, content: "Advisor is disabled in plugin configuration.", attempted: [] }
  const rawQuestion = typeof input.question === "string" ? input.question.trim() : ""
  if (!rawQuestion) return { ok: false, content: "workbench_advisor: `question` is required.", attempted: [] }
  const kind = (["general", "review", "plan", "design", "debug", "triage", "fix"] as const).includes(String(input.kind) as AdvisorKind)
    ? (input.kind as AdvisorKind)
    : "general"
  const prepared = prepareInput(config, rawQuestion, typeof input.context === "string" ? input.context : undefined)
  const prompt = buildAdvisorPrompt(kind, prepared.question, prepared.context)
  const chain = resolveAdvisorChain(config.advisor, kind)
  const candidates = chain.length > 0 ? chain : [undefined]
  const directory = await callerDirectory(ctx, callerSessionID)
  const attempted: Array<{ model: string; error: string }> = []

  for (const candidate of candidates) {
    const requested = candidate ? modelLabel(candidate) : "(inherited/session model)"
    let child: any
    try {
      child = await ctx.session.create({
        ...(callerSessionID ? { parentID: callerSessionID } : {}),
        title: `advisor: ${kind}`,
        agent: "workbench-advisor",
        ...(candidate ? { model: candidate } : {}),
        location: { directory },
        metadata: { source: "opencode-workbench", advisorKind: kind },
      })
      if (!child?.id) throw new Error("session create returned no id")
      await ctx.session.prompt({ sessionID: child.id, text: prompt })
      await ctx.session.wait({ sessionID: child.id })
      const messages = await ctx.session.context({ sessionID: child.id })
      const assistant = extractLastAssistant(messages)
      if (!assistant?.text) throw new Error("advisor returned no text response")
      const parsed = parseModel(assistant.model)
      const actual = parsed ? modelLabel(parsed) : requested
      await recordConsult(ctx, kind, actual, true)
      await markConsulted(ctx, callerSessionID)
      await clearEdits(ctx, callerSessionID)
      const text = /(^|\n)MODEL:/i.test(assistant.text) ? assistant.text : `MODEL: ${actual}\n${assistant.text}`
      return {
        ok: true,
        model: actual,
        attempted,
        content: `[workbench advisor | kind: ${kind} | model: ${actual}]\n\n${text}`,
      }
    } catch (error) {
      attempted.push({ model: requested, error: errorText(error) })
      if (child?.id) {
        try {
          await ctx.session.remove({ sessionID: child.id })
        } catch {
          // Best effort cleanup of an unusable child session.
        }
      }
    }
  }

  const details = attempted.map((item) => `- ${item.model}: ${item.error}`).join("\n")
  await recordConsult(ctx, kind, chain.map(modelLabel).join(" -> ") || "(default)", false)
  return {
    ok: false,
    attempted,
    content: `Advisor consultation failed for every configured model (kind: ${kind}).\n${details}\n\nCheck the configured model IDs and provider access in plugin options, or configure advisor.model / advisor.fallbacks.`,
  }
}
