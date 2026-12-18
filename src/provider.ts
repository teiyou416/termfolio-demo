export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

/** A tool the model may call, described the way model APIs expect. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  name: string;
  content: string;
}

/**
 * One round of tool use, replayed to the model so it can write the answer.
 * `modelTurn` is the model's own output for that round in the provider's wire
 * format; it is passed back untouched because providers attach data to it
 * (such as thought signatures) that must survive the round trip.
 */
export interface ToolRound {
  modelTurn: unknown;
  results: ToolResult[];
}

export interface ProviderRequest {
  system: string;
  messages: ChatMessage[];
  /** Tools on offer. Omit or leave empty for a plain answer. */
  tools?: ToolSpec[];
  /** A finished tool round. When present the model must answer in text. */
  toolRound?: ToolRound;
  maxOutputTokens: number;
  signal: AbortSignal;
}

export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: ToolCall }
  /** Sent once at the end of a turn that contained tool calls. */
  | { type: "model_turn"; modelTurn: unknown };

/** A model backend: streams one model turn as text and tool calls. */
export type Provider = (request: ProviderRequest) => AsyncIterable<ProviderEvent>;

/** The model API answered with an error status. */
export class UpstreamError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`upstream status ${status}: ${detail}`);
    this.status = status;
  }
}
