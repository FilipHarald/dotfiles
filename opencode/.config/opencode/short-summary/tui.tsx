/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Context, SlotMap } from "@opencode/plugin/tui/context"
import { createSignal, onCleanup, Show } from "solid-js"
import { summarize, timeAgo, type SummaryOptions } from "./summary"

type Summary = { status: "idle" | "loading" | "done" | "error"; text?: string; error?: string; at?: number }

function ShortSummary(props: {
  context: Context
  input: SlotMap["sidebar.content"]
  settings: { readonly collapsed: boolean }
  toggle(): void
  summaries: { readonly bySession: Record<string, Summary> }
  refresh(sessionID: string): void
}) {
  const current = () => props.summaries.bySession[props.input.sessionID]
  const body = () => {
    const summary = current()
    if (summary?.status === "loading") return "Summarizing…"
    if (summary?.status === "error") return `Error: ${summary.error}`
    if (summary?.status === "done") return summary.text ?? ""
    return "Click ↻ to summarize"
  }
  const color = () => current()?.status === "error"
    ? props.context.theme.text.feedback.error.base
    : current()?.status === "done" ? props.context.theme.text.base : props.context.theme.text.muted

  return (
    <box flexDirection="column" paddingRight={2} marginTop={1}>
      <box flexDirection="row" width="100%">
        <box onMouseUp={(event) => {
          if (event.button !== 0) return
          event.stopPropagation?.()
          props.toggle()
        }}>
          <text fg={props.context.theme.text.muted}>{props.settings.collapsed ? "▶ short summary" : "▼ short summary"}</text>
        </box>
        <box flexGrow={1} />
        <box onMouseUp={(event) => {
          if (event.button !== 0) return
          event.stopPropagation?.()
          props.refresh(props.input.sessionID)
        }}>
          <text fg={props.context.theme.text.muted}>↻</text>
        </box>
      </box>
      <Show when={!props.settings.collapsed}>
        <text wrapMode="word" fg={color()}>{body()}</text>
        <Show when={current()?.status === "done" && current()?.at}>
          {(at) => {
            const [now, setNow] = createSignal(Date.now())
            const timer = setInterval(() => setNow(Date.now()), 10000)
            onCleanup(() => clearInterval(timer))
            return <text fg={props.context.theme.text.muted}>{timeAgo(at(), now())}</text>
          }}
        </Show>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "local.short-summary",
  setup(context) {
    if (context.options.enabled === false) return
    const options: SummaryOptions = {
      model: context.options.model ?? "openai/gpt-6-luna",
      maxChars: context.options.maxChars ?? 240,
      budgetChars: context.options.budgetChars,
    }
    const [settings, updateSettings] = context.storage.store("settings", {
      initial: { collapsed: context.options.collapsed === true },
    })
    const [summaries, updateSummaries] = context.storage.memory("summaries", {
      initial: { bySession: {} as Record<string, Summary> },
    })
    const refresh = async (sessionID: string) => {
      if (settings.collapsed) void updateSettings((draft) => { draft.collapsed = false })
      if (summaries.bySession[sessionID]?.status === "loading") return
      updateSummaries((draft) => { draft.bySession[sessionID] = { status: "loading" } })
      try {
        const result = await summarize({
          sync: (id) => context.data.session.message.sync(id),
          list: (id) => context.data.session.message.list(id),
          generate: async (input) => {
            const c = context.client as any
            const call = c.experimental?.generate?.text ?? c.generate?.text
            if (!call) throw new Error("generate.text unavailable")
            return await call(input)
          },
        }, sessionID, {
          ...options,
          limits: context.data.location.model.list(context.location ?? context.data.location.default())
            ?.find(m => `${m.providerID}/${m.id}` === options.model)?.limit,
        })
        updateSummaries((draft) => {
          draft.bySession[sessionID] = { status: "done", text: result.text, at: Date.now() }
        })
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0].slice(0, 120) || "unknown error"
        updateSummaries((draft) => { draft.bySession[sessionID] = { status: "error", error: message } })
        context.ui.toast.show({ message: `short summary failed: ${message}`, variant: "error" })
      }
    }
    return context.ui.slot({
      prepend: "sidebar.content",
      render: (input) => <ShortSummary context={context} input={input} settings={settings} summaries={summaries}
        toggle={() => { void updateSettings((draft) => { draft.collapsed = !draft.collapsed }) }}
        refresh={refresh} />,
    })
  },
})
