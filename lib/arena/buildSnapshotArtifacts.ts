import type { PreparedArenaBuild } from "@/lib/arena/buildArtifacts";
import { pickBuildVariant } from "@/lib/arena/buildArtifacts";
import {
  ARENA_MESH_FACTS_MIN_BLOCKS,
  type ArenaBuildVariant,
} from "@/lib/arena/types";
import {
  deleteSupabaseStorageObjects,
  getSupabaseStorageConfig,
  hasSupabaseStorageConfig,
} from "@/lib/storage/buildPayload";
import { encodeBinaryArtifact } from "@/lib/arena/binaryArtifact";
import {
  getArenaSnapshotArtifactRef,
  hasArenaSnapshotArtifactLocation,
  type ArenaSnapshotArtifactFormat,
  uploadArenaBuildArtifact,
} from "@/lib/arena/artifactOwnership";
import { withServerSpanSync } from "@/lib/observability/serverTracing";
import {
  packVoxelBlocks,
  toObjectBackedVoxelBuild,
  voxelBuildBlockCount,
} from "@/lib/voxel/packedBlocks";
import { getPalette } from "@/lib/blocks/palettes";
import { createVoxelMeshFacts, encodeVoxelMeshFacts } from "@/lib/voxel/meshFacts";
import { encodeMeshArtifact } from "@/lib/voxel/meshArtifact";
import { buildCompactMeshPayload } from "@/lib/voxel/worldMeshSource";
import { gunzipSync, gzipSync } from "node:zlib";

const ENCODER = new TextEncoder();

export type ArenaSnapshotArtifactTarget = {
  variant: ArenaBuildVariant;
  format: ArenaSnapshotArtifactFormat;
};

export type ArenaSnapshotArtifactFetchMetrics = {
  cacheStatus:
    | "not-eligible"
    | "negative-cache"
    | "body-cache"
    | "inflight"
    | "miss"
    | "bypass";
  transferBytes?: number;
  decodedBytes?: number;
  inflateMs?: number;
  contentEncoding?: "gzip" | "identity";
};

const ARENA_SNAPSHOT_ARTIFACTS_ENABLED = readBoolEnv("ARENA_SNAPSHOT_ARTIFACTS_ENABLED", true);
const ARENA_SNAPSHOT_ARTIFACT_MISS_TTL_MS = readIntEnv(
  "ARENA_SNAPSHOT_ARTIFACT_MISS_TTL_MS",
  1_000,
  1_000,
  60 * 60 * 1000,
);
const ARENA_SNAPSHOT_ARTIFACT_SIGN_REDIRECTS_ENABLED = readBoolEnv(
  "ARENA_SNAPSHOT_ARTIFACT_SIGN_REDIRECTS_ENABLED",
  true,
);
const ARENA_SNAPSHOT_ARTIFACT_SIGN_URL_TTL_SEC = readIntEnv(
  "ARENA_SNAPSHOT_ARTIFACT_SIGN_URL_TTL_SEC",
  3600,
  15,
  3600,
);
const SNAPSHOT_BODY_CACHE_MAX_ENTRIES = readIntEnv(
  "ARENA_SNAPSHOT_ARTIFACT_BODY_CACHE_MAX_ENTRIES",
  64,
  8,
  512,
);
const SNAPSHOT_BODY_CACHE_MAX_BYTES = readIntEnv(
  "ARENA_SNAPSHOT_ARTIFACT_BODY_CACHE_MAX_BYTES",
  96_000_000,
  1_000_000,
  1_000_000_000,
);
const ARENA_SNAPSHOT_ARTIFACT_CACHE_CONTROL =
  process.env.ARENA_SNAPSHOT_ARTIFACT_CACHE_CONTROL ?? "public, max-age=31536000, immutable";

type ArenaBuildSnapshotArtifactRef = {
  bucket: string;
  path: string;
};

type SnapshotArtifactPayload = {
  buildId: string;
  variant: ArenaBuildVariant;
  checksum: string | null;
  serverValidated: true;
  buildLoadHints: PreparedArenaBuild["hints"];
  voxelBuild: ReturnType<typeof pickBuildVariant>;
};

const artifactMissCache = new Map<string, number>();
const artifactSignedUrlCache = new Map<string, { url: string; expiresAt: number }>();
const artifactSignedUrlInflight = new Map<string, Promise<string | null>>();
const artifactBodyCache = new Map<string, { bytes: Uint8Array; byteWeight: number; touchedAt: number }>();
const artifactBodyInflight = new Map<string, Promise<Uint8Array | null>>();
const snapshotArtifactUploadInflight = new Map<string, Promise<void>>();
const ARTIFACT_MISS_CACHE_PRUNE_INTERVAL = 256;
let artifactMissCacheTouches = 0;

function readBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function encodeStoragePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function getArtifactCacheKey(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  format: ArenaSnapshotArtifactFormat = "json",
): string {
  return `${buildId}:${variant}:${checksum?.trim() || "none"}:${format}`;
}

function maybePruneArtifactCaches(now: number): void {
  // prune lazily so hot artifact checks stay cheap
  artifactMissCacheTouches += 1;
  if (artifactMissCacheTouches < ARTIFACT_MISS_CACHE_PRUNE_INTERVAL) return;
  artifactMissCacheTouches = 0;

  for (const [key, expiresAt] of artifactMissCache) {
    if (expiresAt <= now) {
      artifactMissCache.delete(key);
    }
  }

  for (const [key, entry] of artifactSignedUrlCache) {
    if (entry.expiresAt <= now) {
      artifactSignedUrlCache.delete(key);
    }
  }

  let bodyCacheBytes = 0;
  for (const entry of artifactBodyCache.values()) {
    bodyCacheBytes += entry.byteWeight;
  }
  if (
    artifactBodyCache.size <= SNAPSHOT_BODY_CACHE_MAX_ENTRIES &&
    bodyCacheBytes <= SNAPSHOT_BODY_CACHE_MAX_BYTES
  ) {
    return;
  }

  const orderedBodies = Array.from(artifactBodyCache.entries()).sort((a, b) => a[1].touchedAt - b[1].touchedAt);
  for (const [key, entry] of orderedBodies) {
    if (
      artifactBodyCache.size <= SNAPSHOT_BODY_CACHE_MAX_ENTRIES &&
      bodyCacheBytes <= SNAPSHOT_BODY_CACHE_MAX_BYTES
    ) {
      break;
    }
    artifactBodyCache.delete(key);
    bodyCacheBytes -= entry.byteWeight;
  }
}

function hasFreshArtifactMiss(cacheKey: string): boolean {
  const now = Date.now();
  maybePruneArtifactCaches(now);
  const expiresAt = artifactMissCache.get(cacheKey);
  if (!expiresAt) return false;
  if (expiresAt <= now) {
    artifactMissCache.delete(cacheKey);
    return false;
  }
  return true;
}

function rememberSnapshotArtifactMiss(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  format: ArenaSnapshotArtifactFormat = "json",
): void {
  const now = Date.now();
  maybePruneArtifactCaches(now);
  artifactMissCache.set(
    getArtifactCacheKey(buildId, variant, checksum, format),
    now + ARENA_SNAPSHOT_ARTIFACT_MISS_TTL_MS,
  );
}

function clearSnapshotArtifactMiss(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  format: ArenaSnapshotArtifactFormat = "json",
): void {
  artifactMissCache.delete(getArtifactCacheKey(buildId, variant, checksum, format));
}

function getCachedSnapshotArtifactBody(cacheKey: string): Uint8Array | null {
  const cached = artifactBodyCache.get(cacheKey);
  if (!cached) return null;
  cached.touchedAt = Date.now();
  return cached.bytes;
}

function setCachedSnapshotArtifactBody(cacheKey: string, bytes: Uint8Array): void {
  artifactBodyCache.set(cacheKey, {
    bytes,
    byteWeight: Math.max(1, bytes.byteLength),
    touchedAt: Date.now(),
  });
  maybePruneArtifactCaches(Date.now());
}

function isSnapshotArtifactEnabled(): boolean {
  return Boolean(
    ARENA_SNAPSHOT_ARTIFACTS_ENABLED &&
      hasArenaSnapshotArtifactLocation() &&
      hasSupabaseStorageConfig(),
  );
}

// The binary artifact sits beside the JSON one under the same checksum, so the
// two never shadow each other and a client that cannot read the binary form
// still finds the object it expects.
export function getSnapshotArtifactRef(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  format: ArenaSnapshotArtifactFormat = "json",
): ArenaBuildSnapshotArtifactRef | null {
  if (!isSnapshotArtifactEnabled()) return null;
  return getArenaSnapshotArtifactRef(buildId, variant, checksum, format);
}

export function createSnapshotArtifactPayload(
  prepared: PreparedArenaBuild,
  variant: ArenaBuildVariant,
): SnapshotArtifactPayload {
  return {
    buildId: prepared.buildId,
    variant,
    checksum: prepared.checksum,
    serverValidated: true,
    buildLoadHints: prepared.hints,
    voxelBuild: pickBuildVariant(prepared, variant),
  };
}

function encodeSnapshotArtifactPayload(payload: SnapshotArtifactPayload): Uint8Array {
  return gzipSync(
    ENCODER.encode(
      JSON.stringify({
        ...payload,
        voxelBuild: toObjectBackedVoxelBuild(payload.voxelBuild),
      }),
    ),
  );
}

// same envelope, blocks moved into the binary encoding
export function encodeBinarySnapshotArtifactPayload(payload: SnapshotArtifactPayload): Uint8Array {
  const { voxelBuild, ...envelope } = payload;
  return gzipSync(
    encodeBinaryArtifact(
      { ...envelope, version: voxelBuild.version },
      voxelBuild.packed ?? voxelBuild.blocks,
      payload.checksum,
    ),
  );
}

function encodeMeshFactsSnapshotArtifactPayload(payload: SnapshotArtifactPayload): Uint8Array {
  const packed = payload.voxelBuild.packed ?? packVoxelBlocks(payload.voxelBuild.blocks);
  return gzipSync(encodeVoxelMeshFacts(createVoxelMeshFacts(packed)));
}

export function encodeMeshSnapshotArtifact(prepared: PreparedArenaBuild): Uint8Array {
  if (!prepared.meshSource) throw new Error("Mesh artifacts need the unfiltered build");
  const { build, gridSize, palette } = prepared.meshSource;
  const payload = buildCompactMeshPayload(
    build.packed ?? packVoxelBlocks(build.blocks),
    getPalette(palette).map((block) => block.id),
    { size: { x: gridSize, y: gridSize, z: gridSize } },
  );
  // clients compare this with the persisted hints to tell a full build from a preview
  payload.filteredBlockCount = voxelBuildBlockCount(prepared.fullBuild);
  return encodeMeshArtifact(payload);
}

export function expectedSnapshotArtifactTargets(
  prepared: PreparedArenaBuild,
): ArenaSnapshotArtifactTarget[] {
  const previewNeeded =
    voxelBuildBlockCount(prepared.previewBuild) < voxelBuildBlockCount(prepared.fullBuild);
  const isSnapshotClass =
    prepared.hints.deliveryClass === "snapshot" ||
    prepared.hints.deliveryClass === "inline";
  const targets: ArenaSnapshotArtifactTarget[] = [];

  // Established JSON delivery remains complete before optional binary work.
  if (previewNeeded) targets.push({ variant: "preview", format: "json" });
  if (isSnapshotClass) targets.push({ variant: "full", format: "json" });

  if (previewNeeded) targets.push({ variant: "preview", format: "binary" });
  // Binary full builds are small enough to serve whole for every class
  targets.push({ variant: "full", format: "binary" });
  if (voxelBuildBlockCount(prepared.fullBuild) >= ARENA_MESH_FACTS_MIN_BLOCKS) {
    targets.push({ variant: "full", format: "mesh-facts" });
    if (prepared.meshSource) targets.push({ variant: "full", format: "mesh" });
  }

  return targets;
}

function maybeGunzipArtifactBytes(
  bytes: Uint8Array,
  variant: ArenaBuildVariant,
  format: ArenaSnapshotArtifactFormat,
  metrics?: ArenaSnapshotArtifactFetchMetrics,
): Uint8Array {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    if (metrics) metrics.decodedBytes = bytes.byteLength;
    return bytes;
  }

  const startedAt = performance.now();
  try {
    const decoded = withServerSpanSync(
      "arena.artifact.inflate",
      { "arena.variant": variant, "arena.format": format },
      (span) => {
        const result = gunzipSync(
          Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength),
        );
        span.setAttributes({
          "arena.transfer_bytes": bytes.byteLength,
          "arena.decoded_bytes": result.byteLength,
        });
        return result;
      },
    );
    if (metrics) metrics.decodedBytes = decoded.byteLength;
    return decoded;
  } finally {
    if (metrics) metrics.inflateMs = performance.now() - startedAt;
  }
}

async function uploadSnapshotArtifactVariant(
  prepared: PreparedArenaBuild,
  variant: ArenaBuildVariant,
  format: ArenaSnapshotArtifactFormat = "json",
): Promise<void> {
  const ref = getSnapshotArtifactRef(prepared.buildId, variant, prepared.checksum, format);
  if (!ref) return;

  const uploadKey = `${prepared.buildId}:${variant}:${prepared.checksum}:${format}`;
  const existing = snapshotArtifactUploadInflight.get(uploadKey);
  if (existing) {
    // one upload per build variant is enough
    await existing;
    return;
  }

  const promise = (async () => {
    const config = getSupabaseStorageConfig();
    const encodedPath = encodeStoragePath(ref.path);
    const url = `${config.url}/storage/v1/object/${encodeURIComponent(ref.bucket)}/${encodedPath}`;
    const artifact = createSnapshotArtifactPayload(prepared, variant);
    const payload =
      format === "mesh"
        ? gzipSync(encodeMeshSnapshotArtifact(prepared))
        : format === "mesh-facts"
        ? encodeMeshFactsSnapshotArtifactPayload(artifact)
        : format === "binary"
        ? encodeBinarySnapshotArtifactPayload(artifact)
        : encodeSnapshotArtifactPayload(artifact);
    const accepted = await uploadArenaBuildArtifact(
      prepared.buildId,
      ref,
      async () => {
        const resp = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.serviceRoleKey}`,
            apikey: config.serviceRoleKey,
            "x-upsert": "true",
            "cache-control": ARENA_SNAPSHOT_ARTIFACT_CACHE_CONTROL,
            "Content-Encoding": "gzip",
            "Content-Type":
              format !== "json"
                ? "application/octet-stream"
                : "application/json; charset=utf-8",
          },
          body: Buffer.from(payload.buffer as ArrayBuffer, payload.byteOffset, payload.byteLength),
        });
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          throw new Error(
            `Snapshot artifact upload failed (${resp.status}): ${text || "empty response"}`,
          );
        }
      },
      deleteSupabaseStorageObjects,
    );
    if (!accepted) {
      throw new Error("Build was deleted during artifact upload");
    }

    clearSnapshotArtifactMiss(prepared.buildId, variant, prepared.checksum, format);
  })();

  snapshotArtifactUploadInflight.set(uploadKey, promise);
  try {
    await promise;
  } finally {
    snapshotArtifactUploadInflight.delete(uploadKey);
  }
}

export async function ensureArenaBuildSnapshotArtifacts(
  prepared: PreparedArenaBuild,
): Promise<{ uploaded: number; skipped: boolean }> {
  if (!prepared.checksum || !isSnapshotArtifactEnabled()) {
    return { uploaded: 0, skipped: true };
  }

  const targets = expectedSnapshotArtifactTargets(prepared);
  if (targets.length === 0) {
    return { uploaded: 0, skipped: true };
  }

  let uploaded = 0;
  for (const target of targets) {
    // JSON targets are ordered first, so a later binary failure never removes
    // or prevents the established delivery path. The error still propagates so
    // publication and healing can retry the missing binary object.
    await uploadSnapshotArtifactVariant(prepared, target.variant, target.format);
    uploaded += 1;
  }
  return { uploaded, skipped: false };
}

export async function fetchArenaBuildSnapshotArtifact(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  opts?: {
    signal?: AbortSignal;
    format?: ArenaSnapshotArtifactFormat;
    cache?: "default" | "no-store";
    preserveCompression?: boolean;
    metrics?: ArenaSnapshotArtifactFetchMetrics;
  },
): Promise<Uint8Array | null> {
  const format = opts?.format ?? "json";
  const ref = getSnapshotArtifactRef(buildId, variant, checksum, format);
  if (!ref) {
    if (opts?.metrics) opts.metrics.cacheStatus = "not-eligible";
    return null;
  }

  const useCache = opts?.cache !== "no-store";
  const artifactCacheKey = getArtifactCacheKey(buildId, variant, checksum, format);
  const cacheKey = `${artifactCacheKey}:${opts?.preserveCompression ? "raw" : "decoded"}`;
  const now = Date.now();
  if (useCache) maybePruneArtifactCaches(now);
  if (useCache && hasFreshArtifactMiss(artifactCacheKey)) {
    // recent miss means the db snapshot path should win immediately
    if (opts?.metrics) opts.metrics.cacheStatus = "negative-cache";
    return null;
  }

  const cached = useCache ? getCachedSnapshotArtifactBody(cacheKey) : null;
  if (cached) {
    if (opts?.metrics) {
      opts.metrics.cacheStatus = "body-cache";
      opts.metrics.contentEncoding =
        cached.length >= 2 && cached[0] === 0x1f && cached[1] === 0x8b ? "gzip" : "identity";
      if (opts.metrics.contentEncoding === "identity") {
        opts.metrics.decodedBytes = cached.byteLength;
      }
    }
    return cached;
  }

  const inflight = useCache ? artifactBodyInflight.get(cacheKey) : null;
  if (inflight) {
    // share supabase reads across concurrent requests
    if (opts?.metrics) opts.metrics.cacheStatus = "inflight";
    const bytes = await inflight;
    if (opts?.metrics && bytes) {
      opts.metrics.contentEncoding =
        bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? "gzip" : "identity";
      if (opts.metrics.contentEncoding === "identity") {
        opts.metrics.decodedBytes = bytes.byteLength;
      }
    }
    return bytes;
  }

  if (opts?.metrics) opts.metrics.cacheStatus = useCache ? "miss" : "bypass";

  const promise = (async () => {
    let config: ReturnType<typeof getSupabaseStorageConfig>;
    try {
      config = getSupabaseStorageConfig();
    } catch {
      return null;
    }

    const encodedPath = encodeStoragePath(ref.path);
    const url = `${config.url}/storage/v1/object/${encodeURIComponent(ref.bucket)}/${encodedPath}`;
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.serviceRoleKey}`,
        apikey: config.serviceRoleKey,
      },
      cache: "no-store",
      signal: opts?.signal,
    });

    if (resp.ok) {
      const transferred = new Uint8Array(await resp.arrayBuffer());
      const compressed = transferred.length >= 2 && transferred[0] === 0x1f && transferred[1] === 0x8b;
      if (opts?.metrics) {
        opts.metrics.transferBytes = transferred.byteLength;
        opts.metrics.contentEncoding = compressed ? "gzip" : "identity";
      }
      const bytes = opts?.preserveCompression
        ? transferred
        : maybeGunzipArtifactBytes(transferred, variant, format, opts?.metrics);
      if (opts?.preserveCompression && !compressed && opts.metrics) {
        opts.metrics.decodedBytes = transferred.byteLength;
      }
      if (useCache) {
        clearSnapshotArtifactMiss(buildId, variant, checksum, format);
        setCachedSnapshotArtifactBody(cacheKey, bytes);
      }
      return bytes;
    }

    const text = await resp.text().catch(() => "");
    const normalized = text.toLowerCase();
    const objectMissing =
      normalized.includes("not_found") ||
      normalized.includes("object not found") ||
      normalized.includes("\"error\":\"not_found\"");
    if (resp.status === 404 || (resp.status === 400 && objectMissing)) {
      if (useCache) rememberSnapshotArtifactMiss(buildId, variant, checksum, format);
      return null;
    }

    throw new Error(`Snapshot artifact fetch failed (${resp.status}): ${text || "empty response"}`);
  })();

  if (!useCache) return promise;
  artifactBodyInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    artifactBodyInflight.delete(cacheKey);
  }
}

export async function fetchArenaBuildSnapshotArtifactPayload(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  opts?: { signal?: AbortSignal; cache?: "default" | "no-store" },
): Promise<SnapshotArtifactPayload | null> {
  const bytes = await fetchArenaBuildSnapshotArtifact(buildId, variant, checksum, opts);
  if (!bytes) return null;
  try {
    const payload = JSON.parse(Buffer.from(bytes).toString("utf8")) as SnapshotArtifactPayload;
    if (payload?.buildId !== buildId || payload.variant !== variant) return null;
    const normalizedChecksum = checksum?.trim() || null;
    if (normalizedChecksum && payload.checksum !== normalizedChecksum) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function createArenaBuildSnapshotArtifactSignedUrl(
  buildId: string,
  variant: ArenaBuildVariant,
  checksum: string | null,
  opts?: { signal?: AbortSignal; expiresInSec?: number; format?: ArenaSnapshotArtifactFormat },
): Promise<string | null> {
  if (!ARENA_SNAPSHOT_ARTIFACT_SIGN_REDIRECTS_ENABLED) return null;

  const format = opts?.format ?? "json";
  const ref = getSnapshotArtifactRef(buildId, variant, checksum, format);
  if (!ref) return null;

  const cacheKey = getArtifactCacheKey(buildId, variant, checksum, format);
  const now = Date.now();
  maybePruneArtifactCaches(now);
  if (hasFreshArtifactMiss(cacheKey)) {
    return null;
  }

  const cachedSignedUrl = artifactSignedUrlCache.get(cacheKey);
  if (cachedSignedUrl && cachedSignedUrl.expiresAt > now) {
    return cachedSignedUrl.url;
  }

  const inflight = artifactSignedUrlInflight.get(cacheKey);
  if (inflight) {
    // signing the same object repeatedly burns latency
    return inflight;
  }

  const promise = (async () => {
    let config: ReturnType<typeof getSupabaseStorageConfig>;
    try {
      config = getSupabaseStorageConfig();
    } catch {
      return null;
    }

    const expiresInSec =
      typeof opts?.expiresInSec === "number" && Number.isFinite(opts.expiresInSec) && opts.expiresInSec > 0
        ? Math.floor(opts.expiresInSec)
        : ARENA_SNAPSHOT_ARTIFACT_SIGN_URL_TTL_SEC;
    const encodedPath = encodeStoragePath(ref.path);
    const url = `${config.url}/storage/v1/object/sign/${encodeURIComponent(ref.bucket)}/${encodedPath}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.serviceRoleKey}`,
        apikey: config.serviceRoleKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expiresIn: expiresInSec }),
      cache: "no-store",
      signal: opts?.signal,
    });

    if (resp.ok) {
      const body = (await resp.json()) as { signedURL?: string | null };
      const signedURL = body.signedURL?.trim();
      if (!signedURL) {
        throw new Error("Snapshot artifact signed URL response was missing signedURL");
      }
      const fullUrl = signedURL.startsWith("http") ? signedURL : `${config.url}/storage/v1${signedURL}`;
      clearSnapshotArtifactMiss(buildId, variant, checksum, format);
      artifactSignedUrlCache.set(cacheKey, {
        url: fullUrl,
        expiresAt: now + Math.max(5_000, (expiresInSec - 5) * 1000),
      });
      return fullUrl;
    }

    const text = await resp.text().catch(() => "");
    const normalized = text.toLowerCase();
    const objectMissing =
      normalized.includes("not_found") ||
      normalized.includes("object not found") ||
      normalized.includes("\"error\":\"not_found\"");
    if (resp.status === 404 || (resp.status === 400 && objectMissing)) {
      rememberSnapshotArtifactMiss(buildId, variant, checksum, format);
      return null;
    }

    throw new Error(`Snapshot artifact sign failed (${resp.status}): ${text || "empty response"}`);
  })();

  artifactSignedUrlInflight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    artifactSignedUrlInflight.delete(cacheKey);
  }
}

// Healing tracked separately from the prepared cache. The prepared cache has no
// TTL, so gating repair on "did we just prepare this" means one failed upload
// is never retried for the life of the process. Keyed by build and checksum so
// a re-import re-arms it; recorded only on success, and also when the policy
// says this build needs no snapshot at all.
const healedSnapshotArtifacts = new Set<string>();

export async function healArenaBuildSnapshotArtifactsOnce(
  prepared: PreparedArenaBuild,
): Promise<void> {
  const checksum = prepared.checksum?.trim();
  if (!checksum) return;
  const key = `${prepared.buildId}:${checksum}`;
  if (healedSnapshotArtifacts.has(key)) return;

  try {
    await ensureArenaBuildSnapshotArtifacts(prepared);
    healedSnapshotArtifacts.add(key);
  } catch (error) {
    // leave the key unset so the next miss retries
    console.warn("arena snapshot artifact heal failed", error);
  }
}
