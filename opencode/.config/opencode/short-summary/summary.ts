export function timeAgo(at: number, now = Date.now()) {
  const minutes = Math.floor((now - at) / 60000)
  if (minutes < 1) return "<1 min ago"
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ago`
  const days = Math.floor(minutes / 1440)
  const [count, unit] = days < 7 ? [days, "day"]
    : days < 30 ? [Math.floor(days / 7), "week"]
    : days < 365 ? [Math.floor(days / 30), "month"]
    : [Math.floor(days / 365), "year"]
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`
}

export type Model = { providerID: string; id: string }
export type SummaryOptions = {
  model: string; maxChars: number; budgetChars?: number
  limits?: { input?: number; context?: number }
}
export type SummaryDeps = {
  sync(sessionID: string): Promise<void>
  list(sessionID: string): unknown[]
  generate(input: { prompt: string; model: Model }): Promise<unknown>
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined

export function parseModel(spec: string): Model {
  const slash = spec.indexOf("/")
  const providerID = spec.slice(0, slash)
  const id = spec.slice(slash + 1)
  if (slash < 1 || !id.trim() || providerID.trim() !== providerID || id.trim() !== id) {
    throw new Error("invalid model: expected providerID/modelID")
  }
  return { providerID, id }
}

export function renderMessage(msg: unknown): string | undefined {
  const message = record(msg)
  if (!message) return undefined
  if (message.type === "user" || message.type === "synthetic") {
    const text = typeof message.text === "string" ? message.text.trim() : ""
    return text ? `${message.type === "user" ? "User" : "Note"}: ${text}` : undefined
  }
  if (message.type !== "assistant" || !Array.isArray(message.content)) return undefined
  const parts = message.content.map(record).filter((part): part is Record<string, unknown> => !!part)
  const text = parts.filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => (part.text as string).trim()).filter(Boolean).join(" ")
  const tools = parts.filter((part) => part.type === "tool" && typeof part.name === "string")
    .map((part) => (part.name as string).trim()).filter(Boolean)
  if (!text && !tools.length) return undefined
  return `Assistant: ${text}${tools.length ? `${text ? " " : ""}[tools: ${tools.join(", ")}]` : ""}`
}

export function buildTranscript(messages: unknown[], budgetChars: number): {
  text: string; included: number; total: number; truncated: boolean
} {
  const timestamp = (message: unknown) => {
    const created = record(record(message)?.time)?.created
    return typeof created === "number" && Number.isFinite(created) ? created : 0
  }
  const blocks = [...messages].sort((a, b) => timestamp(a) - timestamp(b))
    .map(renderMessage).filter((block): block is string => !!block)
  const budget = Number.isFinite(budgetChars) ? Math.max(0, Math.floor(budgetChars)) : 0
  const selected: string[] = []
  let length = 0
  let partial = false
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (length + (selected.length ? 2 : 0) + block.length > budget) {
      if (!selected.length && budget > 0) {
        selected.unshift(`…${block.slice(-budget)}`)
        partial = true
      }
      break
    }
    selected.unshift(block)
    length += block.length + (selected.length > 1 ? 2 : 0)
  }
  return { text: selected.join("\n\n"), included: selected.length, total: blocks.length, truncated: partial || selected.length < blocks.length }
}

export function buildPrompt(transcript: string, maxChars: number): string {
  return `Summarize this conversation for a tiny sidebar. Use plain text only: no markdown, bullets, headings, or quotes. Use at most ${maxChars} characters, about two short sentences. State what the user wants and the current state or outcome. The transcript may be partial, selected from the newest messages; focus on the latest state.

--- TRANSCRIPT ---
${transcript}`
}

export function fitSummary(text: string, maxChars: number): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0
  const clean = text.replace(/\s+/g, " ").trim().replace(/^[-*#>\s]+/, "").trim()
  if (clean.length <= limit) return clean
  if (limit === 0) return ""
  const prefix = clean.slice(0, limit - 1)
  const space = prefix.lastIndexOf(" ")
  return `${(space > 0 ? prefix.slice(0, space) : prefix).trimEnd()}…`
}

// Luna's input limit is smaller than its total window. Reserve room for
// instructions and tokenizer differences, and only load WASM for long chats.
export async function fitHistory(text: string, limits?: SummaryOptions["limits"]) {
  const budget = Math.max(1, Math.min(limits?.input || Infinity, limits?.context || Infinity, 272000) - 4096)
  if (new TextEncoder().encode(text).length <= budget) return text
  const { get_encoding } = await import("@dqbd/tiktoken")
  const encoder = get_encoding("o200k_base")
  try {
    const tokens = encoder.encode_ordinary(text)
    if (tokens.length <= budget) return text
    return "…" + new TextDecoder().decode(encoder.decode(tokens.subarray(-budget))).replace(/^�+/, "")
  } finally {
    encoder.free()
  }
}

export async function summarize(deps: SummaryDeps, sessionID: string, options: SummaryOptions): Promise<{
  text: string; included: number; total: number
}> {
  await deps.sync(sessionID)
  const transcript = buildTranscript(deps.list(sessionID), options.budgetChars ?? Number.MAX_SAFE_INTEGER)
  if (!transcript.text) throw new Error("no conversation to summarize")
  const result = record(await deps.generate({
    prompt: buildPrompt(await fitHistory(transcript.text, options.limits), options.maxChars),
    model: parseModel(options.model),
  }))
  const text = result?.text ?? record(result?.data)?.text
  if (typeof text !== "string" || !text.trim()) throw new Error("model returned no text")
  const fitted = fitSummary(text, options.maxChars)
  if (!fitted) throw new Error("model returned no text")
  return { text: fitted, included: transcript.included, total: transcript.total }
}
