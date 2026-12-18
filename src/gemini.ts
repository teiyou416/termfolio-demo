import { type Provider, type ProviderEvent, UpstreamError } from "./provider.ts";
import { sseData } from "./sse.ts";

export interface GeminiOptions {
  apiKey: string;
  model: string;
  baseURL: string;
  fetch: typeof fetch;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name?: string; args?: Record<string, unknown> };
  [key: string]: unknown;
}

interface GeminiChunk {
  candidates?: { content?: { parts?: GeminiPart[] } }[];
}

export function geminiProvider(options: GeminiOptions): Provider {
  return async function* ({ system, messages, tools, toolRound, maxOutputTokens, signal }): AsyncGenerator<ProviderEvent> {
    const contents: unknown[] = messages.map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: message.text }],
    }));
    if (toolRound) {
      contents.push(toolRound.modelTurn, {
        role: "user",
        parts: toolRound.results.map((result) => ({
          functionResponse: { name: result.name, response: { content: result.content } },
        })),
      });
    }
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { maxOutputTokens, temperature: 0.3 },
    };
    if (tools && tools.length > 0) {
      body.tools = [{ functionDeclarations: tools }];
      // After a tool round the declarations stay, so the earlier calls still make
      // sense to the API, but calling again is switched off: one round only.
      body.toolConfig = { functionCallingConfig: { mode: toolRound ? "NONE" : "AUTO" } };
    }

    const url = `${options.baseURL}/v1beta/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`;
    const response = await options.fetch(url, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": options.apiKey },
      body: JSON.stringify(body),
    });
    if (!response.ok || !response.body) {
      const detail = (await response.text().catch(() => "")).slice(0, 500);
      throw new UpstreamError(response.status, detail);
    }

    const parts: GeminiPart[] = [];
    let calledTools = false;
    for await (const data of sseData(response.body)) {
      let chunk: GeminiChunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      for (const candidate of chunk.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
          parts.push(part);
          if (part.functionCall?.name) {
            calledTools = true;
            yield { type: "tool_call", call: { name: part.functionCall.name, args: part.functionCall.args ?? {} } };
          } else if (part.text && !part.thought) {
            yield { type: "text", text: part.text };
          }
        }
      }
    }
    if (calledTools) yield { type: "model_turn", modelTurn: { role: "model", parts } };
  };
}
