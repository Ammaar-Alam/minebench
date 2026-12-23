import { trackEvent } from "@/lib/analytics";
import {
  readBuildVariantPayload,
  readBuildVariantStream,
  type BuildStreamProgress,
  type BuildVariantStreamResponse,
} from "@/lib/arena/clientBuildResponse";
import type { ArenaBuildRef } from "@/lib/arena/types";
import { readClientErrorResponse } from "@/lib/clientErrorResponse";
import { createBrowserPerformanceTrace } from "@/lib/observability/browserPerformance";
import { enqueueDeliveryMetric } from "@/lib/observability/clientMetrics";
import { COMPACT_MESHES_ENABLED } from "@/lib/voxel/compactMeshes";
import { voxelBuildBlockCount, type RenderableVoxelBuild } from "@/lib/voxel/packedBlocks";

const SNAPSHOT_FETCH_TIMEOUT_MS = Number.parseInt(
  process.env.NEXT_PUBLIC_ARENA_SNAPSHOT_TIMEOUT_MS ?? "12000",
  10,
);
const STREAM_REQUEST_TIMEOUT_MS = Number.parseInt(
  process.env.NEXT_PUBLIC_ARENA_STREAM_REQUEST_TIMEOUT_MS ?? "12000",
  10,
);
// 429 and 503 mean back off or stream
const RETRY_WITHOUT_REDIRECT_STATUSES = [400, 403, 404, 500, 502, 504];

type DeliveryMetric = Parameters<typeof enqueueDeliveryMetric>[0];

export type FetchBuildVariantOptions = {
  // left out when the page reports no delivery metrics
  surface?: DeliveryMetric["surface"];
  purpose?: DeliveryMetric["purpose"];
  signal?: AbortSignal;
  // stored meshes carry no blocks
  blocksOnly?: boolean;
  onProgress?: (build: RenderableVoxelBuild, progress: BuildStreamProgress) => void;
};

const storageRedirectBlocked = { snapshot: false, stream: false };

function markStorageRedirectBlocked(kind: "snapshot" | "stream") {
  if (storageRedirectBlocked[kind]) return;
  storageRedirectBlocked[kind] = true;
  trackEvent("arena_storage_redirect_blocked", { kind });
}

class BuildResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = "BuildResponseError";
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function makeTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; restart: () => void; cleanup: () => void } {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", abortFromParent, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const restart = () => {
    clearTimeout(timer);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
  };
  restart();

  return {
    signal: controller.signal,
    restart,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", abortFromParent);
    },
  };
}

function readRetryAfterMs(res: Response, fallbackMs: number): number {
  const raw = res.headers.get("Retry-After")?.trim();
  if (!raw) return fallbackMs;
  const seconds = Number.parseFloat(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(250, Math.min(5000, seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(250, Math.min(5000, dateMs - Date.now()));
  }
  return fallbackMs;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  const timed = makeTimeoutSignal(signal, ms);
  if (!timed.signal.aborted) {
    await new Promise((resolve) => timed.signal.addEventListener("abort", resolve, { once: true }));
  }
  timed.cleanup();
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function buildUrl(ref: ArenaBuildRef, path = ""): URL {
  const url = new URL(
    `/api/arena/builds/${encodeURIComponent(ref.buildId)}${path}`,
    window.location.origin,
  );
  url.searchParams.set("variant", ref.variant);
  if (ref.checksum) url.searchParams.set("checksum", ref.checksum);
  return url;
}

async function requestBuild(url: URL, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, { method: "GET", credentials: "same-origin", signal });
  if (res.ok) return res;
  const retryAfterMs = readRetryAfterMs(res, 1000);
  throw new BuildResponseError(
    await readClientErrorResponse(res, "Couldn't load build"),
    res.status,
    retryAfterMs,
  );
}

function traceDelivery(
  ref: ArenaBuildRef,
  opts: FetchBuildVariantOptions,
  transport: DeliveryMetric["transport"],
) {
  const trace = createBrowserPerformanceTrace("build-delivery");
  const startStage = ref.variant === "preview" ? "preview_fetch_start" : "full_fetch_start";
  trace.mark(startStage);

  const report = (
    delivered: Pick<DeliveryMetric, "response" | "requestedFormat" | "servedFormat" | "bodyBytes" | "compressed">,
    payload: BuildVariantStreamResponse,
  ) => {
    trace.mark("payload_ready");
    if (!opts.surface) return;
    enqueueDeliveryMetric({
      ...delivered,
      surface: opts.surface,
      purpose: opts.purpose,
      variant: ref.variant,
      transport,
      blockCount: voxelBuildBlockCount(payload.voxelBuild),
      totalMs: trace.measure("total", startStage, "payload_ready"),
      headersMs: trace.measure("headers", startStage, "headers_received"),
      bodyMs: trace.measure("body", "headers_received", "body_complete"),
      inflateMs: trace.measure("inflate", "body_complete", "inflate_complete"),
      decodeMs: trace.measure("decode", "inflate_complete", "decode_complete"),
    });
  };

  return {
    trace,
    report,
    async readPayload(
      response: Response,
      requestedFormat: DeliveryMetric["requestedFormat"],
      body = response,
    ) {
      const { payload, ...result } = await readBuildVariantPayload(body, {
        fallbackIdentity: ref,
        onStage({ stage }) {
          trace.mark(stage);
          if (stage !== "body_complete" && stage !== "inflate_complete") trace.mark("decode_complete");
        },
      });
      report({ response, requestedFormat, ...result }, payload);
      if (payload.voxelBuild.mesh) {
        payload.voxelBuild.loadBlocks = async (signal) =>
          (await fetchBuildVariant(ref, { surface: opts.surface, blocksOnly: true, signal })).voxelBuild;
      }
      return payload;
    },
  };
}

async function fetchSnapshot(
  ref: ArenaBuildRef,
  opts: FetchBuildVariantOptions,
  timeoutMs: number,
): Promise<BuildVariantStreamResponse> {
  const format =
    ref.variant === "preview" ? "v4" : COMPACT_MESHES_ENABLED && !opts.blocksOnly ? "mbq3" : "mbf1";
  const delivery = traceDelivery(ref, opts, "snapshot");
  const request = async (redirect: boolean) => {
    const url = buildUrl(ref);
    url.searchParams.set("format", format);
    if (!redirect) url.searchParams.set("redirect", "0");
    const timed = makeTimeoutSignal(opts.signal, timeoutMs);
    try {
      const res = await requestBuild(url, timed.signal).catch((err: unknown) => {
        if (redirect && !(err instanceof BuildResponseError) && !isAbortError(err)) {
          markStorageRedirectBlocked("snapshot");
        }
        throw err;
      });
      delivery.trace.mark("headers_received");
      // slow downloads may finish, only stalled ones time out
      const body = res.body?.pipeThrough(
        new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          transform(chunk, controller) {
            timed.restart();
            controller.enqueue(chunk);
          },
        }),
      );
      return await delivery.readPayload(res, format, new Response(body));
    } catch (err: unknown) {
      // chrome reports an aborted body as a network error
      throw timed.signal.aborted ? new DOMException("Aborted", "AbortError") : err;
    } finally {
      timed.cleanup();
    }
  };

  try {
    if (storageRedirectBlocked.snapshot) return await request(false);
    try {
      return await request(true);
    } catch (err: unknown) {
      const retry = err instanceof BuildResponseError
        ? RETRY_WITHOUT_REDIRECT_STATUSES.includes(err.status)
        : storageRedirectBlocked.snapshot && !isAbortError(err);
      if (!retry) throw err;
      return await request(false);
    }
  } finally {
    delivery.trace.clear();
  }
}

async function fetchStream(
  ref: ArenaBuildRef,
  opts: FetchBuildVariantOptions,
  source: "artifact" | "live",
): Promise<BuildVariantStreamResponse> {
  const url = buildUrl(ref, "/stream");
  if (source === "live") url.searchParams.set("artifact", "0");
  const { trace, readPayload, report } = traceDelivery(ref, opts, `stream-${source}`);
  try {
    const timed = makeTimeoutSignal(opts.signal, STREAM_REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await requestBuild(url, timed.signal);
      trace.mark("headers_received");
    } catch (err: unknown) {
      if (source === "artifact") {
        if (!(err instanceof BuildResponseError)) {
          if (!isAbortError(err)) markStorageRedirectBlocked("stream");
        } else if (err.status === 503 && ref.variant === "full") {
          await sleepWithSignal(err.retryAfterMs, opts.signal);
        }
      }
      throw err;
    } finally {
      timed.cleanup();
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!res.body || !contentType.includes("application/x-ndjson")) {
      return await readPayload(res, "ndjson");
    }

    const payload = await readBuildVariantStream(res, {
      signal: opts.signal,
      onProgress: opts.onProgress,
      onStage(stage) {
        trace.mark(stage);
        // Stream decompression and decoding happen incrementally while the body arrives.
        trace.mark(stage === "body_complete" ? "inflate_complete" : "decode_complete");
      },
    });
    const contentLength = Number.parseInt(res.headers.get("content-length") ?? "", 10);
    report(
      {
        response: res,
        requestedFormat: "ndjson",
        servedFormat: "ndjson",
        bodyBytes: Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null,
      },
      payload,
    );
    return payload;
  } finally {
    trace.clear();
  }
}

// stored file, stored stream, live stream, then the stored file with more time
export async function fetchBuildVariant(
  ref: ArenaBuildRef,
  opts: FetchBuildVariantOptions = {},
): Promise<BuildVariantStreamResponse> {
  const attempts = [
    () => fetchSnapshot(ref, opts, SNAPSHOT_FETCH_TIMEOUT_MS),
    ...(storageRedirectBlocked.stream ? [] : [() => fetchStream(ref, opts, "artifact")]),
    ...(ref.variant === "full" ? [() => fetchStream(ref, opts, "live")] : []),
    () => fetchSnapshot(ref, opts, SNAPSHOT_FETCH_TIMEOUT_MS * 2),
  ];
  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (err: unknown) {
      if (opts.signal?.aborted) throw err;
      lastError = err;
    }
  }
  // callers ignore aborts, so a timeout has to surface as a failure
  throw lastError instanceof Error && !isAbortError(lastError)
    ? lastError
    : new Error("Couldn't load build");
}
