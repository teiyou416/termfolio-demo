import { type Provider, type ProviderEvent, UpstreamError } from "./provider.ts";
import { sseData } from "./sse.ts";

export interface OpenAIOptions {
  apiKey: string;
  model: string;
  /** Base URL ending in the API version, e.g. https://api.openai.com/v1 */
  baseURL: string;
  fetch: typeof fetch;
}

interface ToolCallFragment {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  /** Vendor extensions, e.g. Gemini's `extra_content` carrying a thought signature. */
  [key: string]: unknown;
}

interface Delta {
  content?: string | null;
  tool_calls?: ToolCallFragment[];
}

interface AssistantToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  [key: string]: unknown;
}

interface AssistantTurn {
  role: "assistant";
  content: string | null;
  tool_calls: AssistantToolCall[];
}

interface PendingCall {
  index: number | undefined;
  id: string;
  name: string;
  arguments: string;
  extra: Record<string, unknown>;
}

/**
 * Any service that speaks the OpenAI Chat Completions API: OpenAI itself,
 * OpenRouter, DeepSeek, Ollama, Gemini's compatibility endpoint and others.
 */
export function openaiProvider(options: OpenAIOptions): Provider {
  // OpenAI's own newer models reject `max_tokens`; most compatible servers only know that name.
  const maxTokensKey = /(^|\.)openai\.com$/.test(new URL(options.baseURL).hostname) ? "max_completion_tokens" : "max_tokens";

  return async function* ({ system, messages, tools, toolRound, maxOutputTokens, signal }): AsyncGenerator<ProviderEvent> {
    const chat: unknown[] = [
      { role: "system", content: system },
      ...messages.map((message) => ({ role: message.role, content: message.text })),
    ];
    if (toolRound) {
      const turn = toolRound.modelTurn as AssistantTurn;
      chat.push(turn);
      // Results are in the order of the calls, which is how they find their ids.
      toolRound.results.forEach((result, index) => {
        chat.push({ role: "tool", tool_call_id: turn.tool_calls[index]?.id, content: result.content });
      });
    }
    const body: Record<string, unknown> = {
      model: options.model,
      messages: chat,
      stream: true,
      [maxTokensKey]: maxOutputTokens,
    };
    if (tools && tools.length > 0) {
      body.tools = tools.map((tool) => ({ type: "function", function: tool }));
      // After a tool round the model must answer: one round only.
      body.tool_choice = toolRound ? "none" : "auto";
    }

    const response = await options.fetch(`${options.baseURL}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok || !response.body) {
      const detail = (await response.text().catch(() => "")).slice(0, 500);
      throw new UpstreamError(response.status, detail);
    }

    // Tool calls arrive in fragments with the arguments as pieces of a JSON string.
    // OpenAI keys the fragments of one call by `index`. Some compatible servers
    // send no index and one whole call per fragment, each with its own id.
    const pending: PendingCall[] = [];
    const slotFor = (fragment: ToolCallFragment): PendingCall => {
      const last = pending.at(-1);
      const current = typeof fragment.index === "number" ? pending.findLast((call) => call.index === fragment.index) : last;
      const startsNewCall = !current || (fragment.id !== undefined && current.id !== "" && fragment.id !== current.id);
      if (!startsNewCall) return current;
      const call: PendingCall = { index: fragment.index, id: "", name: "", arguments: "", extra: {} };
      pending.push(call);
      return call;
    };
    let text = "";
    for await (const data of sseData(response.body)) {
      if (data === "[DONE]") break;
      let delta: Delta | undefined;
      try {
        delta = JSON.parse(data).choices?.[0]?.delta;
      } catch {
        continue;
      }
      if (delta?.content) {
        text += delta.content;
        yield { type: "text", text: delta.content };
      }
      for (const fragment of delta?.tool_calls ?? []) {
        const call = slotFor(fragment);
        const { index: _index, id, type: _type, function: fn, ...extra } = fragment;
        if (id) call.id = id;
        if (fn?.name) call.name += fn.name;
        if (fn?.arguments) call.arguments += fn.arguments;
        // Unknown fields are replayed as they came: the server may require them back.
        Object.assign(call.extra, extra);
      }
    }

    const calls = pending.filter((call) => call?.name);
    if (calls.length === 0) return;
    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(call.arguments || "{}");
        if (typeof parsed === "object" && parsed !== null) args = parsed;
      } catch {
        // Malformed arguments reach the tool as none, and it reports what is missing.
      }
      yield { type: "tool_call", call: { name: call.name, args } };
    }
    const modelTurn: AssistantTurn = {
      role: "assistant",
      content: text || null,
      tool_calls: calls.map((call, index) => ({
        ...call.extra,
        id: call.id || `call_${index}`,
        type: "function",
        function: { name: call.name, arguments: call.arguments || "{}" },
      })),
    };
    yield { type: "model_turn", modelTurn };
  };
}
