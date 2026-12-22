import { isProviderRequestPreviewCaptured, parseBooleanEnv, providerFetch, withMaxOutputTokens } from "@/lib/ai/providers/shared";
import { attachAbortSignal } from "@/lib/ai/providers/abort";
import { openAiReasoningEffortAttempts, openAiUsesProReasoning } from "@/lib/ai/reasoningProfiles";
import { VOXEL_BUILD_JSON_SCHEMA_NAME } from "@/lib/ai/voxelBuildJsonSchema";
import { consumeSseStream } from "@/lib/ai/providers/sse";
import { tokenBudgetCandidates } from "@/lib/ai/tokenBudgets";
import type { ProviderTelemetryCallbacks } from "@/lib/ai/types";
import {
  mergeCustomRequestBody,
  mergeCustomRequestHeaders,
  type CustomRequestBody,
  type CustomRequestHeaders,
} from "@/lib/ai/customProviderConfig";

type OpenAIChatResponse = {
  choices?: { message?: { content?: unknown } }[];
};

type OpenAIResponsesResponse = {
  output_text?: unknown;
  output?: unknown;
  status?: unknown;
  usage?: unknown;
};

type OpenAIBackgroundStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "incomplete";

type OpenAIResponsesBackgroundResponse = OpenAIResponsesResponse & {
  id?: unknown;
  status?: unknown;
  error?: unknown;
  incomplete_details?: unknown;
};

type OpenAIResponsesStreamEvent = {
  type?: unknown;
  delta?: unknown;
  text?: unknown;
  response?: unknown;
};

type OpenAIChatCompletionsStreamChunk = {
  choices?: { delta?: { content?: unknown } }[];
};

type TextVerbosity = "low" | "medium" | "high";

export type OpenAIBackgroundResponseOptions = {
  openaiResponseId?: string;
  onOpenAIResponseCreated?: (responseId: string) => Promise<void>;
};

export class OpenAIResponseCheckpointError extends Error {
  constructor(responseId: string, cause: unknown) {
    super(`openai_response_checkpoint_failed: ${responseId}`, { cause });
  }
}

function parseIntEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.max(0, Math.floor(parsed));
}

function extractTextFromChatCompletions(data: OpenAIChatResponse): string {
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" ? String((c as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  return "";
}

function extractTextFromResponses(data: OpenAIResponsesResponse): string {
  if (typeof data.output_text === "string") return data.output_text;
  if (data.output_text != null) {
    try {
      return JSON.stringify(data.output_text);
    } catch {
      // ignore
    }
  }
  if (!Array.isArray(data.output)) return "";

  let text = "";
  for (const item of data.output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const t = (part as { text?: unknown }).text;
      if (typeof t === "string") text += t;
    }
  }
  return text;
}

function requestIdFromResponse(res: Response): string | null {
  return (
    res.headers.get("x-request-id") ??
    res.headers.get("request-id") ??
    res.headers.get("x-openai-request-id") ??
    null
  );
}

function backgroundStatusOf(value: unknown): OpenAIBackgroundStatus | null {
  if (value === "queued" || value === "in_progress" || value === "completed" || value === "failed" || value === "cancelled" || value === "incomplete") {
    return value;
  }
  return null;
}

function isBackgroundPending(status: OpenAIBackgroundStatus | null): boolean {
  return status === "queued" || status === "in_progress";
}

function summarizeBackgroundError(data: OpenAIResponsesBackgroundResponse): string | null {
  const errorObj = data.error;
  if (errorObj && typeof errorObj === "object") {
    const message = (errorObj as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  const incomplete = data.incomplete_details;
  if (incomplete && typeof incomplete === "object") {
    const reason = (incomplete as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason.trim()) return reason.trim();
  }
  return null;
}

function extractUsageNumbers(data: OpenAIResponsesResponse): {
  outputTokens: number | null;
  reasoningTokens: number | null;
} {
  const usage = data.usage;
  if (!usage || typeof usage !== "object") {
    return { outputTokens: null, reasoningTokens: null };
  }

  const outputTokensRaw = (usage as { output_tokens?: unknown }).output_tokens;
  const outputTokens =
    typeof outputTokensRaw === "number" && Number.isFinite(outputTokensRaw)
      ? Math.floor(outputTokensRaw)
      : null;

  const outputDetails = (usage as { output_tokens_details?: unknown }).output_tokens_details;
  const reasoningTokensRaw =
    outputDetails && typeof outputDetails === "object"
      ? (outputDetails as { reasoning_tokens?: unknown }).reasoning_tokens
      : undefined;
  const reasoningTokens =
    typeof reasoningTokensRaw === "number" && Number.isFinite(reasoningTokensRaw)
      ? Math.floor(reasoningTokensRaw)
      : null;

  return { outputTokens, reasoningTokens };
}

function formatUsageNumbers(data: OpenAIResponsesResponse): string {
  const usage = extractUsageNumbers(data);
  const parts: string[] = [];
  if (typeof usage.outputTokens === "number") parts.push(`output_tokens=${usage.outputTokens}`);
  if (typeof usage.reasoningTokens === "number") {
    parts.push(`reasoning_tokens=${usage.reasoningTokens}`);
  }
  return parts.length > 0 ? parts.join(", ") : "usage unavailable";
}

function isIncompleteMaxOutputTokensResponse(data: OpenAIResponsesBackgroundResponse): boolean {
  const status = backgroundStatusOf(data.status);
  if (status !== "incomplete") return false;
  const reason = summarizeBackgroundError(data);
  return Boolean(reason && looksLikeTokenLimitError(reason));
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function sleepMs(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    let settled = false;
    const timeoutId = setTimeout(() => {
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransportTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  const cause = err instanceof Error && err.cause ? String(err.cause).toLowerCase() : "";
  return (
    msg.includes("und_err_headers_timeout") ||
    msg.includes("headerstimeouterror") ||
    msg.includes("headers timeout") ||
    cause.includes("und_err_headers_timeout") ||
    cause.includes("headerstimeouterror") ||
    cause.includes("headers timeout")
  );
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: {
    tries: number;
    minDelayMs: number;
    maxDelayMs: number;
    retryOnHeadersTimeout?: boolean;
    onProviderRequest?: () => void;
  },
): Promise<Response> {
  let lastErr: unknown = null;
  for (let i = 0; i < opts.tries; i++) {
    try {
      init.signal?.throwIfAborted();
      opts.onProviderRequest?.();
      const res = await providerFetch(url, init);
      if (res.status >= 500 || res.status === 429) {
        if (i === opts.tries - 1) return res;
        const delay = Math.min(opts.maxDelayMs, opts.minDelayMs * Math.pow(2, i));
        await sleepMs(delay, init.signal ?? undefined);
        continue;
      }
      return res;
    } catch (e) {
      if (isProviderRequestPreviewCaptured(e)) throw e;
      lastErr = e;
      // A headers-timeout can still represent a billed upstream run; avoid
      // duplicating spend by retrying the same request automatically.
      if (isTransportTimeoutError(e) && !opts.retryOnHeadersTimeout) throw e;
      if (i === opts.tries - 1) throw e;
      const delay = Math.min(opts.maxDelayMs, opts.minDelayMs * Math.pow(2, i));
      await sleepMs(delay, init.signal ?? undefined);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("OpenAI request failed");
}

function summarizeTransientError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.trim() || "unknown error";
}

async function pollBackgroundResponse(opts: {
  apiKey: string;
  responseId: string;
  signal: AbortSignal;
  pollIntervalMs: number;
  onTrace?: (message: string) => void;
  customHeaders?: CustomRequestHeaders;
}): Promise<OpenAIResponsesBackgroundResponse> {
  let current: OpenAIResponsesBackgroundResponse = { id: opts.responseId, status: "queued" };
  let status = backgroundStatusOf(current.status);
  let consecutivePollFailures = 0;

  while (isBackgroundPending(status)) {
    if (opts.pollIntervalMs > 0) await sleepMs(opts.pollIntervalMs, opts.signal);

    let res: Response;
    try {
      res = await fetchWithRetry(
        `https://api.openai.com/v1/responses/${encodeURIComponent(opts.responseId)}`,
        {
          method: "GET",
          headers: mergeCustomRequestHeaders({
            Authorization: `Bearer ${opts.apiKey}`,
            "Content-Type": "application/json",
          }, opts.customHeaders),
          signal: opts.signal,
        },
        { tries: 5, minDelayMs: 1_000, maxDelayMs: 8_000, retryOnHeadersTimeout: true },
      );
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      consecutivePollFailures += 1;
      const retryDelayMs = Math.min(
        60_000,
        Math.max(opts.pollIntervalMs, 5_000) * Math.min(8, consecutivePollFailures),
      );
      opts.onTrace?.(
        `OpenAI background poll stalled (${summarizeTransientError(err)}); retrying the same response in ${Math.round(retryDelayMs / 1000)}s.`,
      );
      await sleepMs(retryDelayMs, opts.signal);
      continue;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const rid = requestIdFromResponse(res);
      if (res.status === 429 || res.status >= 500) {
        consecutivePollFailures += 1;
        const retryDelayMs = Math.min(
          60_000,
          Math.max(opts.pollIntervalMs, 5_000) * Math.min(8, consecutivePollFailures),
        );
        opts.onTrace?.(
          `OpenAI background poll returned HTTP ${res.status}${rid ? ` (request ${rid})` : ""}; retrying the same response in ${Math.round(retryDelayMs / 1000)}s.`,
        );
        await sleepMs(retryDelayMs, opts.signal);
        continue;
      }
      throw new Error(
        `OpenAI background poll error ${res.status}${rid ? ` (request ${rid})` : ""}: ${body}`,
      );
    }

    current = (await res.json()) as OpenAIResponsesBackgroundResponse;
    status = backgroundStatusOf(current.status);
    consecutivePollFailures = 0;
  }

  return current;
}

function completedResponseText(
  data: OpenAIResponsesBackgroundResponse,
  onTrace?: (message: string) => void,
): string {
  const finalStatus = backgroundStatusOf(data.status);
  if (finalStatus && finalStatus !== "completed") {
    const reason = summarizeBackgroundError(data);
    if (isIncompleteMaxOutputTokensResponse(data)) {
      onTrace?.(
        `OpenAI Responses ended with status incomplete: ${reason ?? "max_output_tokens"}; ${formatUsageNumbers(data)}. ` +
          "The current max_output_tokens budget was fully exhausted.",
      );
      throw new Error(
        `OpenAI background response ended with status incomplete: ${reason ?? "max_output_tokens"} (${formatUsageNumbers(data)})`,
      );
    }
    throw new Error(
      `OpenAI background response ended with status ${finalStatus}${reason ? `: ${reason}` : ""}`,
    );
  }
  return extractTextFromResponses(data);
}

type ReasoningConfigAttempt =
  | { kind: "effort"; effort: string }
  | { kind: "max_tokens"; maxTokens: number }
  | undefined;

function reasoningConfigFallbacks(opts: {
  efforts?: string[];
  maxTokens?: number;
}): ReasoningConfigAttempt[] {
  const out: ReasoningConfigAttempt[] = [];

  const normalizedEfforts = (opts.efforts ?? [])
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  const uniqueEfforts: string[] = [];
  for (const effort of normalizedEfforts) {
    if (!uniqueEfforts.includes(effort)) uniqueEfforts.push(effort);
  }
  for (const effort of uniqueEfforts) out.push({ kind: "effort", effort });

  const maxTokens = Number(opts.maxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    out.push({ kind: "max_tokens", maxTokens: Math.floor(maxTokens) });
  }

  out.push(undefined);
  return out;
}

function describeReasoningConfigAttempt(
  cfg: ReasoningConfigAttempt,
  completionBudget: number,
): string {
  if (!cfg) return "disabled";
  if (cfg.kind === "effort") return cfg.effort;
  return `max_tokens=${clampReasoningBudget(cfg.maxTokens, completionBudget)}`;
}

function clampReasoningBudget(maxTokens: number, completionBudget: number): number {
  const cap = Math.max(1, Math.floor(completionBudget) - 1);
  return Math.max(1, Math.min(Math.floor(maxTokens), cap));
}

function looksLikeTokenLimitError(body: string): boolean {
  const b = body.toLowerCase();
  return (
    b.includes("max_output_tokens") ||
    b.includes("max_completion_tokens") ||
    (b.includes("maximum") && b.includes("tokens")) ||
    b.includes("too many tokens") ||
    b.includes("token limit")
  );
}

function looksLikeReasoningConfigError(body: string): boolean {
  const b = body.toLowerCase();
  return (
    (b.includes("reasoning") &&
      b.includes("effort") &&
      (b.includes("invalid") || b.includes("unsupported") || b.includes("enum") || b.includes("unknown"))) ||
    (b.includes("reasoning") &&
      b.includes("max_tokens") &&
      (b.includes("invalid") || b.includes("unsupported") || b.includes("unknown"))) ||
    b.includes("only one of \"reasoning.effort\" and \"reasoning.max_tokens\"")
  );
}

function looksLikeStructuredOutputUnsupportedError(body: string): boolean {
  const b = body.toLowerCase();
  return (
    ((b.includes("structured output") || b.includes("json_schema") || b.includes("response_format") || b.includes("text.format")) &&
      (b.includes("not supported") || b.includes("unsupported") || b.includes("invalid") || b.includes("unknown"))) ||
    (b.includes("strict") && b.includes("schema") && b.includes("unsupported"))
  );
}

function looksLikeVerbosityConfigError(body: string): boolean {
  const b = body.toLowerCase();
  return (
    (b.includes("verbosity") &&
      (b.includes("invalid") ||
        b.includes("unsupported") ||
        b.includes("unknown") ||
        b.includes("not supported"))) ||
    (b.includes("text.verbosity") && (b.includes("extra") || b.includes("additional") || b.includes("unexpected")))
  );
}

function defaultTextVerbosity(modelId: string): TextVerbosity | undefined {
  return modelId.startsWith("gpt-5") || modelId.startsWith("gpt-6") ? "high" : undefined;
}

export async function openaiGenerateText(params: {
  modelId: string;
  apiKey?: string;
  system: string;
  user: string;
  maxOutputTokens?: number;
  reasoningMaxTokens?: number;
  reasoningEffortAttempts?: string[];
  temperature?: number;
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onTrace?: (message: string) => void;
  onAcceptedOutputTokens?: (tokens: number) => void;
  customHeaders?: CustomRequestHeaders;
  customBody?: CustomRequestBody;
} & ProviderTelemetryCallbacks & OpenAIBackgroundResponseOptions): Promise<{ text: string }> {
  const apiKey = params.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Missing OPENAI_API_KEY");

  if (!params.jsonSchema) throw new Error("Missing jsonSchema for OpenAI structured output");

  if (params.openaiResponseId) {
    if (!/^resp_[A-Za-z0-9_-]{1,200}$/.test(params.openaiResponseId)) {
      throw new Error("Invalid OpenAI response id");
    }
    const data = await pollBackgroundResponse({
      apiKey,
      responseId: params.openaiResponseId,
      signal: params.signal ?? new AbortController().signal,
      pollIntervalMs: parseIntEnv("OPENAI_BACKGROUND_POLL_MS", 15_000),
      onTrace: params.onTrace,
      customHeaders: params.customHeaders,
    });
    const text = completedResponseText(data, params.onTrace);
    if (!text) throw new Error("OpenAI background response returned no output text");
    return { text };
  }

  const isGpt5Family = params.modelId.startsWith("gpt-5");
  const isGptOssFamily = params.modelId.startsWith("gpt-oss-");
  const isGpt6Family = params.modelId.startsWith("gpt-6");
  const usesProReasoning = openAiUsesProReasoning(params.modelId);
  // Some models are Responses-only (or otherwise not supported in chat/completions).
  // For these, don't fall back to chat/completions because it hides the real failure cause.
  const isGpt55Pro = params.modelId.startsWith("gpt-5.5-pro");
  const isResponsesOnlyModel =
    usesProReasoning ||
    isGpt6Family ||
    params.modelId === "gpt-5.2-pro" ||
    isGpt55Pro ||
    params.modelId.startsWith("gpt-5.4-pro") ||
    params.modelId === "gpt-5-pro" ||
    params.modelId === "gpt-5.2-codex" ||
    params.modelId === "gpt-5.3-codex";
  const defaultReasoningEffortAttempts: string[] =
    isGpt5Family || isGpt6Family || isGptOssFamily
      ? openAiReasoningEffortAttempts(params.modelId) ?? []
      : [];
  const reasoningEffortAttempts =
    params.reasoningEffortAttempts && params.reasoningEffortAttempts.length > 0
      ? params.reasoningEffortAttempts
      : defaultReasoningEffortAttempts;
  const reasoningConfigAttempts = reasoningConfigFallbacks({
    efforts: reasoningEffortAttempts,
    maxTokens: params.reasoningMaxTokens,
  });
  // GPT-5 and GPT-6 reasoning requests use provider-default sampling
  const temperature = isGpt5Family || isGpt6Family ? undefined : (params.temperature ?? 0.2);
  const maxOutputTokens = params.maxOutputTokens ?? 32768;
  // Streaming is only useful when we have a live delta consumer.
  // For non-interactive callers (e.g. batch generation), use non-streaming
  // Responses JSON to avoid SSE event-shape drift causing empty text payloads.
  const streamResponses =
    !isGpt55Pro && Boolean(params.onDelta) && parseBooleanEnv("OPENAI_STREAM_RESPONSES", true);
  const useBackgroundMode =
    (isGpt55Pro || !params.onDelta) &&
    parseBooleanEnv("OPENAI_USE_BACKGROUND_MODE", isGpt5Family || isGpt6Family);
  const backgroundPollIntervalMs = parseIntEnv("OPENAI_BACKGROUND_POLL_MS", 15_000);
  const streamForRequest = useBackgroundMode ? false : streamResponses;
  const responsesApiMode = useBackgroundMode
    ? "responses_background"
    : streamForRequest
      ? "responses_stream"
      : "responses_sync";
  let useDefaultVerbosity = Boolean(defaultTextVerbosity(params.modelId));

  const controller = new AbortController();
  const detachAbort = attachAbortSignal(controller, params.signal);
  const timeout: ReturnType<typeof setTimeout> | null = null;

  try {
    // Prefer the Responses API (works with modern OpenAI models).
    let res: Response | null = null;
    let lastBody = "";
    let useStructuredOutput = true;
    let shouldFallBackToChat = false;
    const outputTokenBudgets = tokenBudgetCandidates(maxOutputTokens);
    budgetLoop: for (let tokIdx = 0; tokIdx < outputTokenBudgets.length; tokIdx += 1) {
      const tok = outputTokenBudgets[tokIdx];
      let tryLowerTokenBudget = false;
      for (const [cfgIdx, cfg] of reasoningConfigAttempts.entries()) {
        const reasoning =
          cfg?.kind === "effort"
            ? { effort: cfg.effort, ...(usesProReasoning ? { mode: "pro" } : {}) }
            : cfg?.kind === "max_tokens"
              ? {
                  max_tokens: clampReasoningBudget(cfg.maxTokens, tok),
                  ...(usesProReasoning ? { mode: "pro" } : {}),
                }
              : usesProReasoning
                ? { mode: "pro" }
                : undefined;
        const currentReasoningLabel =
          usesProReasoning && !cfg ? "pro-default" : describeReasoningConfigAttempt(cfg, tok);
        while (true) {
          const textVerbosity = useDefaultVerbosity ? defaultTextVerbosity(params.modelId) : undefined;
          const payload: Record<string, unknown> = {
            model: params.modelId,
            input: [
              {
                role: "system",
                content: [{ type: "input_text", text: params.system }],
              },
              {
                role: "user",
                content: [{ type: "input_text", text: params.user }],
              },
            ],
            reasoning,
            background: useBackgroundMode || undefined,
            store: useBackgroundMode || undefined,
            temperature,
            max_output_tokens: tok,
            stream: streamForRequest,
          };
          const textConfig: Record<string, unknown> = {};
          if (textVerbosity) textConfig.verbosity = textVerbosity;
          if (useStructuredOutput) {
            textConfig.format = {
              type: "json_schema",
              name: VOXEL_BUILD_JSON_SCHEMA_NAME,
              strict: true,
              schema: params.jsonSchema,
            };
          }
          if (Object.keys(textConfig).length > 0) payload.text = textConfig;
          res = await fetchWithRetry(
            "https://api.openai.com/v1/responses",
            {
              method: "POST",
              headers: mergeCustomRequestHeaders({
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                ...(streamForRequest ? { Accept: "text/event-stream" } : {}),
              }, params.customHeaders),
              signal: controller.signal,
              body: JSON.stringify(
                mergeCustomRequestBody(payload, params.customBody, [
                  "background",
                  "store",
                  "text.format",
                ]),
              ),
            },
            {
              tries: 3,
              minDelayMs: 400,
              maxDelayMs: 2000,
              onProviderRequest: params.onProviderRequest,
            },
          );

          if (res.ok) {
            params.onAcceptedOutputTokens?.(tok);
            params.onAcceptedRequestConfiguration?.({
              apiMode: responsesApiMode,
              maxOutputTokens: tok,
              ...(cfg?.kind === "max_tokens"
                ? { reasoningMaxTokens: clampReasoningBudget(cfg.maxTokens, tok) }
                : {}),
              thinkingMode: `reasoning=${currentReasoningLabel}`,
              temperature: temperature ?? "default",
              textVerbosity: textVerbosity ?? "default",
              responseFormat: useStructuredOutput ? "json_schema" : "text",
            });
            params.onTrace?.(
              withMaxOutputTokens(
                `OpenAI Responses reasoning config in use: '${currentReasoningLabel}'.`,
                tok,
              ),
            );
            if (useDefaultVerbosity) {
              const textVerbosity = defaultTextVerbosity(params.modelId);
              if (textVerbosity) {
                params.onTrace?.(`OpenAI Responses text verbosity in use: '${textVerbosity}'.`);
              }
            }
            if (streamForRequest) {
              let text = "";
              let completedResponse: OpenAIResponsesResponse | null = null;
              await consumeSseStream(res, (evt) => {
                if (evt.data === "[DONE]") return;
                let parsed: OpenAIResponsesStreamEvent | null = null;
                try {
                  parsed = JSON.parse(evt.data) as OpenAIResponsesStreamEvent;
                } catch {
                  return;
                }
                if (parsed?.type === "response.output_text.delta" && typeof parsed.delta === "string") {
                  const delta = parsed.delta;
                  if (delta) {
                    text += delta;
                    params.onDelta?.(delta);
                  }
                }
                if (parsed?.type === "response.output_text.done" && typeof parsed.text === "string") {
                  const doneText = parsed.text;
                  if (doneText && text.length === 0) text = doneText;
                }
                if (parsed?.type === "response.completed" && parsed.response && typeof parsed.response === "object") {
                  completedResponse = parsed.response as OpenAIResponsesResponse;
                }
              });
              if (!text && completedResponse) {
                text = extractTextFromResponses(completedResponse);
              }
              // The response body has been fully consumed by the SSE reader above;
              // never call res.json() after this point.
              return { text };
            }

            let data = (await res.json()) as OpenAIResponsesBackgroundResponse;
            if (useBackgroundMode) {
              const initialStatus = backgroundStatusOf(data.status);
              const responseId = typeof data.id === "string" ? data.id : null;
              if (responseId && params.onOpenAIResponseCreated) {
                try {
                  await params.onOpenAIResponseCreated(responseId);
                } catch (error) {
                  throw new OpenAIResponseCheckpointError(responseId, error);
                }
              }
              if (isBackgroundPending(initialStatus)) {
                if (!responseId) throw new Error("OpenAI background response missing id");
                data = await pollBackgroundResponse({
                  apiKey,
                  responseId,
                  signal: controller.signal,
                  pollIntervalMs: backgroundPollIntervalMs,
                  onTrace: params.onTrace,
                  customHeaders: params.customHeaders,
                });
              }
            }

            const text = completedResponseText(data, params.onTrace);
            if (text) return { text };
            if (useBackgroundMode) {
              const finalStatus = backgroundStatusOf(data.status);
              throw new Error(
                `OpenAI background response returned no output text${finalStatus ? ` (status ${finalStatus})` : ""}`,
              );
            }
            shouldFallBackToChat = true;
            break;
          }
          lastBody = await res.text().catch(() => "");
          if (res.status === 400 && looksLikeTokenLimitError(lastBody)) {
            tryLowerTokenBudget = true;
            break;
          }
          if (res.status === 400 && useStructuredOutput && looksLikeStructuredOutputUnsupportedError(lastBody)) {
            useStructuredOutput = false;
            params.onTrace?.(
              "OpenAI Responses structured output rejected; falling back to plain text output for this request.",
            );
            continue;
          }
          if (res.status === 400 && textVerbosity && looksLikeVerbosityConfigError(lastBody)) {
            useDefaultVerbosity = false;
            params.onTrace?.(
              `OpenAI Responses verbosity '${textVerbosity}' rejected (HTTP ${res.status}); falling back to provider default verbosity.`,
            );
            continue;
          }
          if (res.status === 400 && cfgIdx < reasoningConfigAttempts.length - 1 && looksLikeReasoningConfigError(lastBody)) {
            const nextReasoningLabel = describeReasoningConfigAttempt(
              reasoningConfigAttempts[cfgIdx + 1],
              tok,
            );
            params.onTrace?.(
              `OpenAI Responses reasoning config '${currentReasoningLabel}' rejected (HTTP ${res.status}); falling back to '${nextReasoningLabel}'.`,
            );
            break;
          }
          break;
        }
        if (tryLowerTokenBudget || shouldFallBackToChat) break;
        if (res?.ok) break;
        if (res && res.status === 400 && looksLikeTokenLimitError(lastBody)) {
          tryLowerTokenBudget = true;
          break;
        }
      }

      if (shouldFallBackToChat) break;
      if (tryLowerTokenBudget) {
        continue budgetLoop;
      }
      if (res?.ok) break;
      if (res && res.status === 400 && looksLikeTokenLimitError(lastBody)) continue;
      break;
    }

    if (!res) throw new Error("OpenAI request failed");

    if (!res.ok) {
      const body = lastBody || (await res.text().catch(() => ""));
      const rid = requestIdFromResponse(res);
      // Responses-only models: chat/completions will always fail
      if (isResponsesOnlyModel) {
        throw new Error(`OpenAI error ${res.status}${rid ? ` (request ${rid})` : ""}: ${body}`);
      }

      // Fall back for environments/models that still require chat/completions.
      if (res.status !== 404 && res.status !== 400) {
        throw new Error(`OpenAI error ${res.status}${rid ? ` (request ${rid})` : ""}: ${body}`);
      }
    }
  } catch (err) {
    if (err instanceof OpenAIResponseCheckpointError || isProviderRequestPreviewCaptured(err)) throw err;
    // If Responses fails (unsupported endpoint/model), try chat/completions below.
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("OpenAI request timed out");
    }
    const cause = err instanceof Error && err.cause ? ` (cause: ${String(err.cause)})` : "";
    throw new Error(`OpenAI request failed: ${err instanceof Error ? err.message : String(err)}${cause}`);
  } finally {
    detachAbort();
    if (timeout) clearTimeout(timeout);
  }

  if (isResponsesOnlyModel) {
    throw new Error(`OpenAI model ${params.modelId} only supports the /v1/responses endpoint`);
  }

  let res: Response | null = null;
  let lastBody = "";
  let selectedChatEffortLabel: string | null = null;
  let selectedChatTokenBudget: number | null = null;
  let selectedChatTextVerbosity: TextVerbosity | undefined;
  for (const tok of tokenBudgetCandidates(maxOutputTokens)) {
    let tryLowerTokenBudget = false;
    const effortAttempts = reasoningEffortAttempts.length > 0 ? [...reasoningEffortAttempts, undefined] : [undefined];
    for (const [effortIdx, effort] of effortAttempts.entries()) {
      const currentEffortLabel = effort ?? "disabled";
      while (true) {
        const textVerbosity = useDefaultVerbosity ? defaultTextVerbosity(params.modelId) : undefined;
        res = await fetchWithRetry(
          "https://api.openai.com/v1/chat/completions",
          {
            method: "POST",
            headers: mergeCustomRequestHeaders({
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
              ...(streamResponses ? { Accept: "text/event-stream" } : {}),
            }, params.customHeaders),
            body: JSON.stringify(mergeCustomRequestBody({
              model: params.modelId,
              temperature,
              max_completion_tokens: tok,
              reasoning_effort: effort,
              stream: streamResponses,
              ...(textVerbosity ? { text: { verbosity: textVerbosity } } : {}),
              response_format: {
                type: "json_schema",
                json_schema: {
                  name: VOXEL_BUILD_JSON_SCHEMA_NAME,
                  strict: true,
                  schema: params.jsonSchema,
                },
              },
              messages: [
                { role: "system", content: params.system },
                { role: "user", content: params.user },
              ],
            }, params.customBody)),
          },
          {
            tries: 3,
            minDelayMs: 400,
            maxDelayMs: 2000,
            onProviderRequest: params.onProviderRequest,
          },
        );
        if (res.ok) {
          selectedChatEffortLabel = currentEffortLabel;
          selectedChatTokenBudget = tok;
          selectedChatTextVerbosity = textVerbosity;
          break;
        }
        lastBody = await res.text().catch(() => "");
        if (res.status === 400 && looksLikeTokenLimitError(lastBody)) {
          tryLowerTokenBudget = true;
          break;
        }
        if (res.status === 400 && textVerbosity && looksLikeVerbosityConfigError(lastBody)) {
          useDefaultVerbosity = false;
          params.onTrace?.(
            `OpenAI Chat verbosity '${textVerbosity}' rejected (HTTP ${res.status}); falling back to provider default verbosity.`,
          );
          continue;
        }
        if (res.status === 400 && effortIdx < effortAttempts.length - 1 && looksLikeReasoningConfigError(lastBody)) {
          const nextEffortLabel = effortAttempts[effortIdx + 1] ?? "disabled";
          params.onTrace?.(
            `OpenAI Chat reasoning config '${currentEffortLabel}' rejected (HTTP ${res.status}); falling back to '${nextEffortLabel}'.`,
          );
          break;
        }
        break;
      }
      if (res?.ok) break;
      if (tryLowerTokenBudget) break;
    }

    if (res?.ok) break;
    if (tryLowerTokenBudget) continue;
    break;
  }

  if (!res) throw new Error("OpenAI request failed");

  if (res.ok && selectedChatEffortLabel) {
    const budget = selectedChatTokenBudget ?? maxOutputTokens;
    params.onAcceptedOutputTokens?.(budget);
    params.onAcceptedRequestConfiguration?.({
      apiMode: streamResponses
        ? "chat_completions_stream"
        : "chat_completions_sync",
      maxOutputTokens: budget,
      thinkingMode: `reasoning=${selectedChatEffortLabel}`,
      temperature: temperature ?? "default",
      textVerbosity: selectedChatTextVerbosity ?? "default",
      responseFormat: "json_schema",
    });
    params.onTrace?.(
      withMaxOutputTokens(
        `OpenAI Chat reasoning config in use: '${selectedChatEffortLabel}'.`,
        budget,
      ),
    );
  }
  if (res.ok && useDefaultVerbosity) {
    const textVerbosity = defaultTextVerbosity(params.modelId);
    if (textVerbosity) {
      params.onTrace?.(`OpenAI Chat text verbosity in use: '${textVerbosity}'.`);
    }
  }

  if (res.ok && streamResponses) {
    let text = "";
    await consumeSseStream(res, (evt) => {
      if (evt.data === "[DONE]") return;
      let parsed: OpenAIChatCompletionsStreamChunk | null = null;
      try {
        parsed = JSON.parse(evt.data) as OpenAIChatCompletionsStreamChunk;
      } catch {
        return;
      }
      const chunk = parsed?.choices?.[0]?.delta?.content;
      if (typeof chunk === "string" && chunk) {
        text += chunk;
        params.onDelta?.(chunk);
      }
    });
    return { text };
  }

  if (!res.ok) {
    const body = lastBody || (await res.text().catch(() => ""));
    // Some models/environments may not support response_format. Retry once without it.
    if (res.status === 400) {
      const retry = await fetchWithRetry(
        "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          headers: mergeCustomRequestHeaders({
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          }, params.customHeaders),
          body: JSON.stringify(mergeCustomRequestBody({
            model: params.modelId,
            temperature,
            max_completion_tokens: maxOutputTokens,
            stream: false,
            ...(useDefaultVerbosity && defaultTextVerbosity(params.modelId)
              ? { text: { verbosity: defaultTextVerbosity(params.modelId) } }
              : {}),
            messages: [
              { role: "system", content: params.system },
              { role: "user", content: params.user },
            ],
          }, params.customBody)),
        },
        {
          tries: 3,
          minDelayMs: 400,
          maxDelayMs: 2000,
          onProviderRequest: params.onProviderRequest,
        },
      );

      if (!retry.ok) {
        const retryBody = await retry.text().catch(() => "");
        const rid = requestIdFromResponse(retry);
        throw new Error(
          `OpenAI error ${retry.status}${rid ? ` (request ${rid})` : ""}: ${retryBody || body}`,
        );
      }

      params.onAcceptedOutputTokens?.(maxOutputTokens);
      params.onAcceptedRequestConfiguration?.({
        apiMode: "chat_completions_sync",
        maxOutputTokens,
        thinkingMode: "default",
        temperature: temperature ?? "default",
        textVerbosity:
          (useDefaultVerbosity ? defaultTextVerbosity(params.modelId) : undefined) ??
          "default",
        responseFormat: "text",
      });
      const retryData = (await retry.json()) as OpenAIChatResponse;
      const retryText = extractTextFromChatCompletions(retryData);
      if (params.onDelta) params.onDelta(retryText);
      return { text: retryText };
    }

    const rid = requestIdFromResponse(res);
    throw new Error(`OpenAI error ${res.status}${rid ? ` (request ${rid})` : ""}: ${body}`);
  }

  const data = (await res.json()) as OpenAIChatResponse;
  const text = extractTextFromChatCompletions(data);
  if (params.onDelta) params.onDelta(text);
  return { text };
}
