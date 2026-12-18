import type { ChatMessage, Provider, ToolCall, ToolResult } from "./provider.ts";
import { type Tool, ToolError } from "./tools.ts";

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool_start"; id: number; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; id: number; ok: boolean; summary: string };

export interface AgentRequest {
  provider: Provider;
  system: string;
  messages: ChatMessage[];
  tools: Tool[];
  maxOutputTokens: number;
  /** Tool calls honoured per question; the model's extra calls are refused. */
  maxToolCalls: number;
  toolTimeoutMs: number;
  signal: AbortSignal;
}

/**
 * Answers one question. The model gets at most one round of tool calls, run in
 * parallel under a timeout, and must then answer: a visitor is waiting, so the
 * worst case is two model calls plus the slowest tool, never an open-ended loop.
 */
export async function* runAgent(request: AgentRequest): AsyncGenerator<AgentEvent> {
  const { provider, system, messages, tools, maxOutputTokens, signal } = request;
  const specs = tools.map((tool) => tool.spec);

  const calls: ToolCall[] = [];
  let modelTurn: unknown;
  for await (const event of provider({ system, messages, tools: specs, maxOutputTokens, signal })) {
    if (event.type === "text") yield event;
    else if (event.type === "tool_call") calls.push(event.call);
    else modelTurn = event.modelTurn;
  }
  if (calls.length === 0 || modelTurn === undefined) return;

  for (const [id, call] of calls.entries()) yield { type: "tool_start", id, name: call.name, args: call.args };

  // Run every call at once, but report each as soon as it settles.
  const results: ToolResult[] = new Array(calls.length);
  const settled: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  const pending = calls.map(async (call, id) => {
    let ok = true;
    let summary: string;
    let content: string;
    try {
      if (id >= request.maxToolCalls) throw new ToolError("too many tool calls in one question");
      const tool = tools.find((candidate) => candidate.spec.name === call.name);
      if (!tool) throw new ToolError("unknown tool");
      const output = await tool.run(call.args, AbortSignal.any([signal, AbortSignal.timeout(request.toolTimeoutMs)]));
      ({ content, summary } = output);
    } catch (error) {
      ok = false;
      // Only ToolError messages are meant for the model and the visitor.
      summary = error instanceof ToolError ? error.message : (error as Error)?.name === "TimeoutError" ? "timed out" : "failed";
      content = `Error: ${summary}. Answer from SITE CONTENT and say what could not be looked up.`;
    }
    results[id] = { name: call.name, content };
    settled.push({ type: "tool_end", id, ok, summary });
    wake?.();
  });
  for (let reported = 0; reported < calls.length; ) {
    if (settled.length === reported) await new Promise<void>((resolve) => (wake = resolve));
    while (reported < settled.length) yield settled[reported++];
  }
  await Promise.all(pending);

  for await (const event of provider({
    system,
    messages,
    tools: specs,
    toolRound: { modelTurn, results },
    maxOutputTokens,
    signal,
  })) {
    if (event.type === "text") yield event;
  }
}
