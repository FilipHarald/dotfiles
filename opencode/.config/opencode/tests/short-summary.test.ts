import { describe, expect, test } from "bun:test"
import { buildPrompt, buildTranscript, fitHistory, fitSummary, parseModel, renderMessage, summarize, timeAgo } from "../short-summary/summary"

const messages = [
  { type: "idle", time: { created: 1 } },
  { type: "user", text: "Build a sidebar", time: { created: 2 } },
  { type: "assistant", content: [
    { type: "reasoning", text: "secret reasoning" },
    { type: "text", text: "I inspected the code." },
    { type: "tool", name: "read", state: { input: "secret input", output: "secret output" } },
  ], time: { created: 3 } },
  { type: "synthetic", text: "A note", description: "note", time: { created: 4 } },
  { type: "user", text: "Make the refresh clickable", time: { created: 5 } },
  { type: "assistant", content: [{ type: "text", text: "The latest implementation is ready and tested with a separate refresh icon." }], time: { created: 6 } },
]

describe("short summary", () => {
  test("relative age transitions", () => {
    const ages = [0, 1, 5, 59, 60, 1380, 1440, 7200, 14*1440, 30*1440, 90*1440, 365*1440, 730*1440]
    expect(ages.map(m => timeAgo(0, m * 60000))).toEqual([
      "<1 min ago", "1 min ago", "5 min ago", "59 min ago", "1 hr ago", "23 hr ago",
      "1 day ago", "5 days ago", "2 weeks ago", "1 month ago", "3 months ago", "1 year ago", "2 years ago",
    ])
  })

  test("uses the input window and retains the latest text", async () => {
    const chat = "Start" + " hello".repeat(50000) + " latest"
    expect(await fitHistory(chat)).toBe(chat)
    const tail = await fitHistory(chat, { input: 4200, context: 400000 })
    expect(tail).not.toContain("Start")
    expect(tail.endsWith(" latest")).toBe(true)
  })

  test("renders only safe message content", () => {
    const rendered = renderMessage(messages[2])!
    expect(rendered).toBe("Assistant: I inspected the code. [tools: read]")
    expect(rendered).not.toContain("secret")
    expect(renderMessage(messages[0])).toBeUndefined()
    expect(renderMessage({ type: "assistant", content: [{ type: "reasoning", text: "hidden" }] })).toBeUndefined()
  })

  test("selects newest whole blocks in chronological order", () => {
    const full = buildTranscript([...messages].reverse(), 10000)
    expect(full.included).toBe(5)
    expect(full.total).toBe(5)
    expect(full.truncated).toBe(false)
    expect(full.text).toBe(messages.slice(1).map(renderMessage).join("\n\n"))
    const last = renderMessage(messages[5])!
    const previous = renderMessage(messages[4])!
    const tight = buildTranscript(messages, last.length + previous.length + 2)
    expect(tight.text).toBe(`${previous}\n\n${last}`)
    expect(tight.truncated).toBe(true)
    const tail = buildTranscript(messages, 20)
    expect(tail.text).toBe(`…${last.slice(-20)}`)
    expect(tail.included).toBe(1)
    expect(tail.truncated).toBe(true)
  })

  test("fits and cleans summaries", () => {
    expect(fitSummary("  ##  Hello\n world  ", 30)).toBe("Hello world")
    const result = fitSummary(" - alpha beta gamma delta", 13)
    expect(result).toBe("alpha beta…")
    expect(result.length).toBeLessThanOrEqual(13)
    expect(fitSummary("longword", 4)).toBe("lon…")
    expect(fitSummary("longword", 0)).toBe("")
  })

  test("parses models and describes transcript ordering accurately", () => {
    expect(parseModel("openai/family/model")).toEqual({ providerID: "openai", id: "family/model" })
    expect(() => parseModel("openai")).toThrow()
    expect(() => parseModel("/model")).toThrow()
    expect(buildPrompt("hi", 20)).toContain("20 characters")
  })

  test("summarizes once using the requested model and safe transcript", async () => {
    const calls: unknown[] = []
    const synced: string[] = []
    const options = { model: "openai/gpt-6-luna", maxChars: 24, budgetChars: 24000 }
    const deps = {
      sync: async (id: string) => { synced.push(id) },
      list: (_id: string) => messages,
      generate: async (input: unknown) => { calls.push(input); return { text: "# A long summary of the latest completed work" } },
    }
    const result = await summarize(deps, "session-a", options)
    expect(synced).toEqual(["session-a"])
    expect(calls).toHaveLength(1)
    const call = calls[0] as { model: unknown; prompt: string }
    expect(call.model).toEqual({ providerID: "openai", id: "gpt-6-luna" })
    expect(call.prompt).toContain("Make the refresh clickable")
    expect(call.prompt).not.toContain("secret reasoning")
    expect(result.text.length).toBeLessThanOrEqual(24)
    expect(result.text.endsWith("…")).toBe(true)
    expect(result.included).toBe(5)
    expect((await summarize({ ...deps, generate: async () => ({ data: { text: "Nested result" } }) }, "a", options)).text).toBe("Nested result")
    await expect(summarize({ ...deps, list: () => [] }, "a", options)).rejects.toThrow("no conversation to summarize")
    await expect(summarize({ ...deps, generate: async () => ({}) }, "a", options)).rejects.toThrow("model returned no text")
  })
})
