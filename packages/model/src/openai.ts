/**
 * @kern/model — OpenAI-compatible chat completions adapter.
 *
 * Speaks the `POST {baseUrl}/chat/completions` dialect with SSE streaming.
 * This one dialect covers OpenAI, Ollama, LM Studio, vLLM, SGLang, OpenRouter
 * (chat), and most proxies — which is why it is the first and default adapter.
 *
 * Provider quirks are absorbed here so agent-core only sees normalized
 * `ModelStreamEvent`s. All failures throw `KernError.model(...)` with a
 * classified kind for the retry policy.
 */

import type {
  ChatMessage,
  Logger,
  ModelAdapter,
  ModelInfo,
  ModelRequest,
  ModelStreamEvent,
  ModelToolSchema,
  StopReason,
  TokenCounts,
  ToolCallBlock,
} from "@kern/protocol";
import { KernError, nullLogger } from "@kern/protocol";

export interface OpenAIAdapterOptions {
  provider: string;
  modelId: string;
  baseUrl: string;
  apiKey?: string;
  contextWindow: number;
  maxOutputTokens: number;
  temperature?: number;
  supportsThinking?: boolean;
  inputCostPer1M?: number;
  outputCostPer1M?: number;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
}

interface SSEChoice {
  delta?: {
    content?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  message?: {
    content?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: Array<{
      id?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
}

interface SSEChunk {
  choices?: SSEChoice[];
  error?: { message?: string; code?: number | string; type?: string };
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

export function createOpenAIAdapter(options: OpenAIAdapterOptions): ModelAdapter {
  const logger = options.logger ?? nullLogger;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");

  const info: ModelInfo = {
    provider: options.provider,
    modelId: options.modelId,
    contextWindow: options.contextWindow,
    maxOutputTokens: options.maxOutputTokens,
    supportsParallelToolCalls: true,
  };
  if (options.supportsThinking !== undefined) info.supportsThinking = options.supportsThinking;
  if (options.inputCostPer1M !== undefined) info.inputCostPer1M = options.inputCostPer1M;
  if (options.outputCostPer1M !== undefined) info.outputCostPer1M = options.outputCostPer1M;

  return {
    info,
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const maxRetries = options.maxRetries ?? 0;
      let attempt = 0;

      while (true) {
        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        if (request.signal?.aborted) ctrl.abort();
        else request.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();

        let caughtError: unknown = null;
        try {
          yield* doStream(ctrl.signal);
          return;
        } catch (error) {
          caughtError = error;
        } finally {
          clearTimeout(timer);
          request.signal?.removeEventListener("abort", onAbort);
        }

        const kernErr = caughtError instanceof KernError ? caughtError : toKernError(caughtError, undefined, options);
        const isTransient = kernErr.kind !== undefined && (["rate_limit", "overloaded", "network", "timeout"] as string[]).includes(kernErr.kind) && attempt < maxRetries;
        if (!isTransient || request.signal?.aborted) {
          throw kernErr;
        }
        attempt += 1;
        const delayMs = Math.round(Math.pow(2, attempt) * 400 + Math.random() * 250);
        logger.warn("model_request_retry", { provider: options.provider, model: options.modelId, attempt, kind: kernErr.kind, delayMs });
        await new Promise((r) => setTimeout(r, delayMs));
        if (request.signal?.aborted) throw KernError.model("cancelled", "Model request aborted");
      }

      async function* doStream(signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
        const body = toOpenAIBody(request, options);
        let res: Response;
        const authToken = options.apiKey?.trim().replace(/^bearer\s+/i, "");
        try {
          res = await fetchImpl(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
            },
            body: JSON.stringify(body),
            signal,
          });
        } catch (error) {
          throw toKernError(error, undefined, options);
        }

        if (!res.ok || !res.body) {
          const text = await readErrorBody(res);
          throw toKernError(new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`), res.status, options);
        }

        const pending = new Map<number, { id: string; name: string; args: string }>();
        let finishReason: string | null = null;
        const contentType = (res.headers?.get?.("content-type") ?? "").toLowerCase();

        if (contentType.includes("application/json")) {
          let payload: SSEChunk;
          try {
            payload = (await res.json()) as SSEChunk;
          } catch (error) {
            throw KernError.model("malformed_response", `Invalid JSON response from ${options.provider}: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (payload.error?.message) {
            const errCode = typeof payload.error.code === "number" ? payload.error.code : undefined;
            throw toKernError(new Error(payload.error.message), errCode, options);
          }
          if (payload.usage) {
            yield { type: "usage", usage: toTokenCounts(payload.usage) };
          }
          const choice = payload.choices?.[0];
          const msg = choice?.message;
          if (typeof msg?.content === "string" && msg.content.length > 0) {
            yield { type: "text_delta", delta: msg.content };
          }
          const reasoning = msg?.reasoning_content ?? msg?.reasoning;
          if (typeof reasoning === "string" && reasoning.length > 0) {
            yield { type: "reasoning_delta", delta: reasoning };
          }
          const msgToolCalls = msg?.tool_calls ?? [];
          for (let i = 0; i < msgToolCalls.length; i++) {
            const tc = msgToolCalls[i]!;
            const call: ToolCallBlock = {
              type: "tool_call",
              id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
              name: tc.function?.name ?? "",
              arguments: parseArgs(tc.function?.arguments ?? ""),
            };
            yield { type: "tool_call_complete", call };
          }
          finishReason = choice?.finish_reason ?? null;
          yield { type: "finished", reason: mapStopReason(finishReason, msgToolCalls.length > 0) };
          return;
        }

        for await (const eventText of sseEvents(res.body)) {
          if (eventText === "[DONE]") break;
          let chunk: SSEChunk;
          try {
            chunk = JSON.parse(eventText) as SSEChunk;
          } catch {
            continue; // blank / keepalive / non-JSON frame
          }
          if (chunk.error?.message) {
            const errCode = typeof chunk.error.code === "number" ? chunk.error.code : undefined;
            throw toKernError(new Error(chunk.error.message), errCode, options);
          }
          if (chunk.usage) {
            yield { type: "usage", usage: toTokenCounts(chunk.usage) };
          }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta;
          if (typeof delta?.content === "string" && delta.content.length > 0) {
            yield { type: "text_delta", delta: delta.content };
          }
          const reasoning = delta?.reasoning_content ?? delta?.reasoning;
          if (typeof reasoning === "string" && reasoning.length > 0) {
            yield { type: "reasoning_delta", delta: reasoning };
          }
          for (const tc of delta?.tool_calls ?? []) {
            const idx = typeof tc.index === "number" ? tc.index : 0;
            const slot = pending.get(idx) ?? { id: "", name: "", args: "" };
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name = tc.function.name;
            if (typeof tc.function?.arguments === "string") {
              slot.args += tc.function.arguments;
              yield { type: "tool_call_delta", callId: slot.id || `idx:${idx}`, delta: tc.function.arguments };
            }
            pending.set(idx, slot);
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }

        for (const [, slot] of [...pending.entries()].sort(([a], [b]) => a - b)) {
          const call: ToolCallBlock = {
            type: "tool_call",
            id: slot.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            name: slot.name,
            arguments: parseArgs(slot.args),
          };
          yield { type: "tool_call_complete", call };
        }
        yield { type: "finished", reason: mapStopReason(finishReason, pending.size > 0) };
      }
    },
  };
}

function toOpenAIBody(request: ModelRequest, options: OpenAIAdapterOptions): Record<string, unknown> {
  const maxOutput = request.maxOutputTokens ?? options.maxOutputTokens;
  const body: Record<string, unknown> = {
    model: options.modelId,
    messages: [{ role: "system", content: request.systemPrompt }, ...request.messages.flatMap(toOpenAIMessages)],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxOutput,
    temperature: request.temperature ?? options.temperature ?? 0.2,
  };

  if (request.tools.length > 0) {
    body.tools = request.tools.map(toOpenAITool);
    body.tool_choice = "auto";
  }

  const wantsReasoning = request.thinkingLevel && request.thinkingLevel !== "off" && (options.supportsThinking ?? true);
  if (wantsReasoning) {
    body.reasoning_effort = request.thinkingLevel;
  }
  return body;
}

function toOpenAIMessages(message: ChatMessage): Array<Record<string, unknown>> {
  if (message.role === "tool") {
    const blocks = message.content.filter((b) => b.type === "tool_result");
    if (blocks.length === 0) {
      return [{ role: "tool", tool_call_id: "", content: "" }];
    }
    return blocks.map((block) => ({
      role: "tool",
      tool_call_id: block.toolCallId,
      content: block.content.map((c) => c.text).join("\n"),
    }));
  }
  const texts: string[] = [];
  const toolCalls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
  for (const block of message.content) {
    if (block.type === "text") texts.push(block.text);
    else if (block.type === "tool_call") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {}),
        },
      });
    }
  }
  const out: Record<string, unknown> = {
    role: message.role,
    content: texts.length > 0 ? texts.join("\n") : (message.role === "assistant" && toolCalls.length > 0 ? null : ""),
  };
  if (toolCalls.length > 0) out["tool_calls"] = toolCalls;
  return [out];
}

function toOpenAITool(tool: ModelToolSchema): Record<string, unknown> {
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  };
}

function parseArgs(raw: string): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { _raw: raw }; // malformed JSON still reaches validation as invalid args
  }
}

function toTokenCounts(usage: NonNullable<SSEChunk["usage"]>): TokenCounts {
  const input = usage.prompt_tokens ?? (usage.total_tokens !== undefined && usage.completion_tokens === undefined ? usage.total_tokens : 0);
  const output = usage.completion_tokens ?? 0;
  const counts: TokenCounts = { input, output };
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
  if (cached !== undefined) counts.cacheRead = cached;
  if (usage.prompt_cache_miss_tokens !== undefined) counts.cacheWrite = usage.prompt_cache_miss_tokens;
  return counts;
}

function mapStopReason(finish: string | null, hasToolCalls: boolean): StopReason {
  if (hasToolCalls) return "tool_use";
  switch (finish) {
    case "stop":
      return "stop";
    case "tool_calls":
      return "tool_use";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "stop";
  }
}

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        for (const line of part.split(/\r?\n/)) {
          const text = line.trim();
          if (text.startsWith("data:")) {
            const payload = text.slice(5).trim();
            if (payload) yield payload;
          }
        }
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const payload = tail.slice(5).trim();
      if (payload) yield payload;
    }
  } finally {
    reader.releaseLock();
  }
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return res.statusText;
  }
}

function extractUpstreamDetail(message: string): string {
  const withoutHttp = message.replace(/^HTTP\s+\d+:\s*/i, "").trim();
  if (!withoutHttp) return "";
  try {
    const parsed = JSON.parse(withoutHttp) as {
      detail?: unknown;
      message?: unknown;
      title?: unknown;
      error?: { message?: unknown; detail?: unknown };
    };
    const candidate =
      typeof parsed?.error?.message === "string"
        ? parsed.error.message
        : typeof parsed?.detail === "string"
          ? parsed.detail
          : typeof parsed?.message === "string"
            ? parsed.message
            : typeof parsed?.title === "string"
              ? parsed.title
              : "";
    if (candidate.trim()) return candidate.trim().slice(0, 200);
  } catch {
    // non-JSON error body
  }
  return withoutHttp.slice(0, 200);
}

function toKernError(error: unknown, status: number | undefined, options: OpenAIAdapterOptions): KernError {
  if (error instanceof KernError) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return KernError.model("cancelled", "Model request aborted");
  }
  const message = error instanceof Error ? error.message : String(error);
  if (status === 401 || status === 403) {
    const detail = extractUpstreamDetail(message);
    const suffix = detail ? `: ${detail}` : "";
    return KernError.model(
      "auth",
      `Authentication failed for provider ${options.provider} (HTTP ${status})${suffix}. Check your API key or model/account permissions.`,
      { status, ...(detail ? { detail } : {}) },
    );
  }
  if (status === 429) {
    return KernError.model("rate_limit", `Rate limited by provider ${options.provider}`, { status });
  }
  if (status === 413 || /context.*(too|long|exceed)|maximum.*context|token.*limit|prompt.*too.*long/i.test(message)) {
    return KernError.model("context_length", `Context window exceeded for provider ${options.provider}`, { status, detail: message.slice(0, 300) });
  }
  if (status !== undefined && status >= 500) {
    return KernError.model("overloaded", `Provider ${options.provider} unavailable (HTTP ${status})`, { status });
  }
  if (status === 408) {
    return KernError.model("timeout", `Request to provider ${options.provider} timed out (HTTP ${status})`, { status });
  }
  if (status === 400 || status === 404 || status === 422) {
    return KernError.model("invalid_request", `Invalid request to provider ${options.provider} (HTTP ${status}): ${message.slice(0, 300)}`, { status });
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network/i.test(message)) {
    return KernError.model("network", `Cannot reach ${options.baseUrl}: ${message}`);
  }
  return KernError.model("unknown", `Model call failed: ${message}`);
}
