import { getPalette } from "@/lib/blocks/palettes";
import { promisifyRequest, supportsIndexedDb, waitForTransaction } from "@/lib/indexedDb";
import { encodeBinaryVoxelWorldRegion } from "@/lib/voxel/binaryBuild";
import { encodeWorldMeshPayload, getWorldMeshVersion } from "@/lib/voxel/worldMesh";
import { buildWorldMeshPayloads } from "@/lib/voxel/worldMeshSource";
import type { RenderableVoxelBuild } from "@/lib/voxel/packedBlocks";
import { parseVoxelBuildStream } from "@/lib/voxel/sourceStream";
import type { VoxelBuild, VoxelPoint } from "@/lib/voxel/types";
import {
  VOXEL_WORLD_EVALUATOR_VERSION,
  VOXEL_WORLD_INLINE_REGION_LIMIT,
  VOXEL_WORLD_MANIFEST_VERSION,
  VOXEL_WORLD_REGION_PAGE_LIMIT,
  forEachConcurrent,
  gzipVoxelWorldPart,
  parseVoxelWorldManifest,
  parseVoxelWorldRegionPage,
  type VoxelWorldBounds,
  type VoxelWorldDelivery,
  type VoxelWorldManifest,
  type VoxelWorldMesh,
  type VoxelWorldPartRef,
  type VoxelWorldRegion,
  type VoxelWorldRegionPage,
  type VoxelWorldRegionPageRef,
} from "@/lib/voxel/world";
import {
  evaluateVoxelWorldRegions,
  pushWarningCounts,
  type VoxelWorldRegion as EvaluatedVoxelWorldRegion,
} from "@/lib/voxel/worldRegions";
import { parseVoxelBuildSpec } from "@/lib/voxel/validate";
import { VOXEL_WORLD_MIXED_LEAF_SIZE } from "@/lib/voxel/worldLayout";
import { createWorldColumnPool } from "@/lib/voxel/worldColumnPool";
import { COLUMN_IMPORT_VERSION, MAX_COLUMN_HEIGHT, SourceFormatError, type ColumnBounds, type WorldColumnPart } from "@/lib/voxel/worldColumnMessages";

type Palette = "simple" | "advanced";

export type LocalVoxelWorldOwnership = {
  worldId: string;
  partKeys: string[];
};

export type LocalVoxelWorldResult = LocalVoxelWorldOwnership & {
  build: RenderableVoxelBuild;
  warnings: string[];
  blockCount: number;
};

export class LocalVoxelWorldSourceError extends Error {}

export type LocalVoxelWorldProgress = {
  stage: "reading" | "building";
  bytesRead?: number;
  totalBytes?: number;
  processedBlocks?: number;
  totalBlocks?: number;
};

type LocalWorldPartRecord = {
  key: string;
  worldId: string;
  // a blob holds several parts, see blobPartKey
  bytes: Uint8Array | Blob;
  byteSize: number;
  touchedAt: number;
};

type LocalWorldMetaRecord = {
  worldId: string;
  partKeys: string[];
  byteSize: number;
  touchedAt: number;
  // imported files stay after the page closes so they can be opened again
  saved?: { sourceKey: string; manifest: VoxelWorldManifest; warnings: string[] };
};

type LocalWorldStorage = {
  putPart(record: LocalWorldPartRecord): Promise<void>;
  readPart(ref: VoxelWorldPartRef): Promise<Uint8Array>;
  finishWorld(record: LocalWorldMetaRecord): Promise<void>;
  cleanupWorld(ownership: LocalVoxelWorldOwnership): Promise<void>;
  prune(keepWorldId: string, maxBytes?: number): Promise<void>;
};

type LocalVoxelWorldOptions = {
  gridSize: number;
  palette: Palette;
  signal?: AbortSignal;
  worldId?: string;
  onProgress?: (progress: LocalVoxelWorldProgress) => void;
};

type ImportOptions = LocalVoxelWorldOptions & {
  // identifies the file when the import should stay after the page closes
  sourceKey?: string;
  columnMinBytes?: number;
  columnRangeBytes?: number;
};

type BlobLikeInput = {
  size?: number;
  stream(): ReadableStream<Uint8Array>;
};

type PreparedLocalVoxelWorldInput = {
  sourceBuild: VoxelBuild;
  sourceSha: string;
  buildForReturn: VoxelBuild;
  bytesRead?: number;
  totalBytes?: number;
};

const DB_NAME = "minebench-local-voxel-worlds";
const DB_VERSION = 1;
const PART_STORE = "parts";
const WORLD_STORE = "worlds";
const MAX_LOCAL_WORLD_COUNT = 6;
const MAX_LOCAL_WORLD_BYTES = 4_000_000_000;
// smaller files gain nothing from being split up
const COLUMN_IMPORT_MIN_BYTES = 32 * 1024 * 1024;
const COLUMN_IMPORT_RANGE_BYTES = 32 * 1024 * 1024;
const COLUMN_IMPORT_MAX_WORKERS = 8;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!supportsIndexedDb()) {
    return Promise.reject(new Error("Local world storage is unavailable."));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PART_STORE)) {
        db.createObjectStore(PART_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(WORLD_STORE)) {
        db.createObjectStore(WORLD_STORE, { keyPath: "worldId" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB"));
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });

  return dbPromise;
}

const indexedDbStorage: LocalWorldStorage = {
  async putPart(record) {
    const db = await openDb();
    const tx = db.transaction(PART_STORE, "readwrite");
    tx.objectStore(PART_STORE).put(record);
    await waitForTransaction(tx);
  },
  async readPart(ref) {
    if (ref.kind !== "localBlob") throw new Error("Local world part is not available.");
    return readLocalVoxelWorldPart(ref.key, undefined, { touchOwner: false });
  },
  async finishWorld(record) {
    const db = await openDb();
    const tx = db.transaction(WORLD_STORE, "readwrite");
    tx.objectStore(WORLD_STORE).put(record);
    await waitForTransaction(tx);
  },
  async cleanupWorld(ownership) {
    await deleteLocalVoxelWorldParts(ownership.partKeys, ownership.worldId);
  },
  async prune(keepWorldId, maxBytes = MAX_LOCAL_WORLD_BYTES) {
    const db = await openDb();
    // imports and open worlds hold a lock named after their world
    const locks = typeof navigator === "undefined" ? undefined : await navigator.locks?.query();
    const inUse = new Set(locks?.held?.map((lock) => lock.name));
    const tx = db.transaction([PART_STORE, WORLD_STORE], "readwrite");
    const partStore = tx.objectStore(PART_STORE);
    const worldStore = tx.objectStore(WORLD_STORE);
    const worlds = ((await promisifyRequest(worldStore.getAll())) as LocalWorldMetaRecord[])
      .sort((a, b) => a.touchedAt - b.touchedAt);
    // parts of imports that never finished because the page closed
    const owners = new Set(worlds.map((world) => world.worldId));
    if (locks) for (const key of (await promisifyRequest(partStore.getAllKeys())) as string[]) {
      const owner = worldOfPart(key);
      if (!owners.has(owner) && !inUse.has(owner)) partStore.delete(key);
    }
    let totalBytes = worlds.reduce((sum, world) => sum + Math.max(0, world.byteSize), 0);
    let count = worlds.length;

    for (const world of worlds) {
      if (world.worldId === keepWorldId || inUse.has(world.worldId)) continue;
      if (count <= MAX_LOCAL_WORLD_COUNT && totalBytes <= maxBytes) break;
      for (const key of world.partKeys) partStore.delete(key);
      worldStore.delete(world.worldId);
      totalBytes -= Math.max(0, world.byteSize);
      count -= 1;
    }
    await waitForTransaction(tx);
  },
};

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function makeWorldId(): string {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `local-${random}`;
}

function bytesForJson(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", body);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isBlobLikeInput(input: unknown): input is BlobLikeInput {
  if (!input || typeof input !== "object") return false;
  return typeof (input as { stream?: unknown }).stream === "function";
}

async function prepareLocalVoxelWorldInput(
  input: unknown,
  opts: {
    signal?: AbortSignal;
    onProgress?: (progress: LocalVoxelWorldProgress) => void;
  },
): Promise<PreparedLocalVoxelWorldInput> {
  if (!isBlobLikeInput(input)) {
    const parsed = parseVoxelBuildSpec(input);
    if (!parsed.ok) throw new Error(parsed.error);
    const sourceBytes = bytesForJson(parsed.value);
    return {
      sourceBuild: parsed.value,
      sourceSha: await sha256Hex(sourceBytes),
      buildForReturn: parsed.value,
      bytesRead: sourceBytes.byteLength,
      totalBytes: sourceBytes.byteLength,
    };
  }

  const { createHash } = await import("crypto");
  const hash = createHash("sha256");
  const totalBytes = Number.isFinite(input.size) && input.size !== undefined && input.size >= 0
    ? input.size
    : undefined;
  let bytesRead = 0;
  let readFailed = false;
  const reader = input.stream().getReader();

  const chunks = (async function* () {
    let completed = false;
    const cancelReader = () => {
      void reader.cancel().catch(() => undefined);
    };

    opts.signal?.addEventListener("abort", cancelReader, { once: true });
    try {
      while (true) {
        throwIfAborted(opts.signal);
        const result = await reader.read();
        throwIfAborted(opts.signal);
        if (result.done) {
          completed = true;
          break;
        }
        hash.update(result.value);
        bytesRead += result.value.byteLength;
        opts.onProgress?.({
          stage: "reading",
          bytesRead,
          ...(totalBytes === undefined ? {} : { totalBytes }),
        });
        yield result.value;
      }
    } catch (error) {
      readFailed = true;
      throw error;
    } finally {
      opts.signal?.removeEventListener("abort", cancelReader);
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
  })();

  let sourceBuild: VoxelBuild;
  try {
    sourceBuild = await parseVoxelBuildStream(chunks);
  } catch (error) {
    const isParseError = error instanceof SyntaxError || error instanceof Error && error.constructor === Error;
    if (readFailed || opts.signal?.aborted || !isParseError) throw error;
    throw new LocalVoxelWorldSourceError(error.message, { cause: error });
  }
  return {
    sourceBuild,
    sourceSha: hash.digest("hex"),
    buildForReturn: { version: "1.0", blocks: [] },
    bytesRead,
    ...(totalBytes === undefined ? {} : { totalBytes }),
  };
}

function clonePoint(point: VoxelPoint): VoxelPoint {
  return { x: point.x, y: point.y, z: point.z };
}

function regionBounds(region: Pick<EvaluatedVoxelWorldRegion, "origin" | "size">): VoxelWorldBounds {
  return { origin: clonePoint(region.origin), size: clonePoint(region.size) };
}

function includeBounds(bounds: VoxelWorldBounds | null, next: VoxelWorldBounds): VoxelWorldBounds {
  if (!bounds) return { origin: clonePoint(next.origin), size: clonePoint(next.size) };
  const origin = {
    x: Math.min(bounds.origin.x, next.origin.x),
    y: Math.min(bounds.origin.y, next.origin.y),
    z: Math.min(bounds.origin.z, next.origin.z),
  };
  const end = {
    x: Math.max(bounds.origin.x + bounds.size.x, next.origin.x + next.size.x),
    y: Math.max(bounds.origin.y + bounds.size.y, next.origin.y + next.size.y),
    z: Math.max(bounds.origin.z + bounds.size.z, next.origin.z + next.size.z),
  };
  return {
    origin,
    size: { x: end.x - origin.x, y: end.y - origin.y, z: end.z - origin.z },
  };
}

function localPartRef(
  key: string,
  byteSize: number,
  encoding: VoxelWorldPartRef["encoding"] = "identity",
): VoxelWorldPartRef {
  return { kind: "localBlob", key, encoding, byteSize };
}

const worldOfPart = (key: string) => key.split(".")[0]!;
const blobPartKey = (blobKey: string, { offset, byteSize }: WorldColumnPart) => `${blobKey}.${offset}-${byteSize}`;

async function readStoredPart(
  key: string,
  read: (recordKey: string) => Promise<LocalWorldPartRecord["bytes"] | undefined>,
): Promise<Uint8Array> {
  const [, blobKey, offset, byteSize] = /^(.+)\.(\d+)-(\d+)$/.exec(key) ?? [];
  const bytes = await read(blobKey ?? key);
  if (!bytes) throw new Error("Local world part is missing.");
  if (bytes instanceof Uint8Array) return bytes;
  const start = Number(offset);
  return new Uint8Array(await bytes.slice(start, start + Number(byteSize)).arrayBuffer());
}

type ImportedWorld = {
  // what is left of the source beside the world, the caller's own build when it passed one
  build: VoxelBuild;
  sourceSha: string;
  regions: VoxelWorldRegion[];
  batches: VoxelWorldMesh["batches"];
  bounds: VoxelWorldBounds | null;
  blockCount: number;
  warnings: string[];
};

type PutBytes = (key: string, bytes: Uint8Array | Blob) => Promise<void>;

// returns null for sources that need the general parser and evaluator
async function importWorldColumns(
  source: Blob,
  opts: ImportOptions,
  worldId: string,
  putBytes: PutBytes,
): Promise<ImportedWorld | null> {
  const cores = typeof navigator === "undefined" ? 2 : navigator.hardwareConcurrency || 2;
  const pool = createWorldColumnPool(Math.min(COLUMN_IMPORT_MAX_WORKERS, Math.max(1, Math.floor(cores * 2 / 3))), opts.palette);
  const abort = () => pool.dispose();
  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    throwIfAborted(opts.signal);
    const rangeBytes = opts.columnRangeBytes ?? COLUMN_IMPORT_RANGE_BYTES;
    const ranges = Array.from({ length: Math.ceil(source.size / rangeBytes) }, (_, index) => ({
      start: index * rangeBytes,
      end: Math.min(source.size, (index + 1) * rangeBytes),
    }));
    const digests = new Uint8Array(ranges.length * 32);
    const rows = new Map<number, Uint32Array[]>();
    const unknown = new Map<string, number>();
    let droppedNegative = 0;
    let droppedOutOfBounds = 0;
    let bytesRead = 0;
    let root: ColumnBounds | null = null;
    await forEachConcurrent(ranges, pool.size, async ({ start, end }, index) => {
      const parsed = await pool.run("parse", { source, start, end, gridSize: opts.gridSize });
      throwIfAborted(opts.signal);
      digests.set(new Uint8Array(parsed.sha256), index * 32);
      // ranges finish in any order but later boxes still have to win
      for (const entry of parsed.columns) {
        let chunks = rows.get(entry.column);
        if (!chunks) rows.set(entry.column, chunks = []);
        chunks[index] = entry.rows;
      }
      for (const [type, count] of parsed.droppedUnknown) unknown.set(type, (unknown.get(type) ?? 0) + count);
      droppedNegative += parsed.droppedNegative;
      droppedOutOfBounds += parsed.droppedOutOfBounds;
      const next = parsed.bounds;
      if (next) root = root ? {
        x1: Math.min(root.x1, next.x1), y1: Math.min(root.y1, next.y1), z1: Math.min(root.z1, next.z1),
        x2: Math.max(root.x2, next.x2), y2: Math.max(root.y2, next.y2), z2: Math.max(root.z2, next.z2),
      } : next;
      bytesRead += end - start;
      opts.onProgress?.({ stage: "reading", bytesRead, totalBytes: source.size });
    });
    const area = root as ColumnBounds | null;
    if (!area || area.y2 - area.y1 >= MAX_COLUMN_HEIGHT) return null;

    const columns = Array.from(rows, ([column, chunks]) => {
      const present = chunks.filter(Boolean);
      return { column, chunks: present, weight: present.reduce((sum, chunk) => sum + chunk.length, 0) };
    }).sort((a, b) => a.column - b.column);
    rows.clear();
    const totalBlocks = columns.reduce((sum, entry) => sum + entry.weight, 0);
    let processedBlocks = 0;
    const progress = () => opts.onProgress?.({
      stage: "building", bytesRead, totalBytes: source.size, processedBlocks, totalBlocks,
    });
    progress();
    const built = new Array<Pick<ImportedWorld, "regions" | "batches">>(columns.length);
    // one spare column keeps a worker busy while parts are written
    await forEachConcurrent(columns, pool.size + 1, async (entry, index) => {
      const output = await pool.run("column", { column: entry.column, rows: entry.chunks, root: area });
      entry.chunks = [];
      throwIfAborted(opts.signal);
      const key = `${worldId}.column.${entry.column}`;
      const refTo = (part: WorldColumnPart, encoding?: VoxelWorldPartRef["encoding"]) => localPartRef(blobPartKey(key, part), part.byteSize, encoding);
      built[index] = {
        regions: output.regions.map(({ bounds, blockCount, part }, region) => ({
          kind: "mixed",
          key: `${worldId}.region.${entry.column}.${region}`,
          ...bounds,
          blockCount,
          format: "boxes",
          coordinateSpace: "local",
          data: refTo(part),
        })),
        batches: output.batches.map(({ bounds, blockCount, part, detail }) => ({
          bounds,
          blockCount,
          data: refTo(part, "gzip"),
          detail: detail.map((level) => ({ scale: level.scale, data: refTo(level.part, "gzip") })),
        })),
      };
      if (output.bytes.size > 0) await putBytes(key, output.bytes);
      processedBlocks += entry.weight;
      progress();
    });

    const warnings: string[] = [];
    pushWarningCounts(warnings, droppedNegative, droppedOutOfBounds, unknown);
    const regions = built.flatMap((column) => column.regions);
    return {
      build: { version: "1.0", blocks: [] },
      sourceSha: await sha256Hex(digests),
      regions,
      batches: built.flatMap((column) => column.batches),
      bounds: {
        origin: { x: area.x1, y: area.y1, z: area.z1 },
        size: { x: area.x2 - area.x1 + 1, y: area.y2 - area.y1 + 1, z: area.z2 - area.z1 + 1 },
      },
      blockCount: regions.reduce((sum, region) => sum + region.blockCount, 0),
      warnings,
    };
  } catch (error) {
    if (opts.signal?.aborted) throwIfAborted(opts.signal);
    if (error instanceof SourceFormatError) return null;
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    pool.dispose();
  }
}

async function importWorldRegions(
  input: unknown,
  opts: ImportOptions,
  worldId: string,
  putBytes: PutBytes,
  readPart: LocalWorldStorage["readPart"],
): Promise<ImportedWorld> {
  const prepared = await prepareLocalVoxelWorldInput(input, opts);
  throwIfAborted(opts.signal);
  const progressBytes = {
    ...(prepared.bytesRead === undefined ? {} : { bytesRead: prepared.bytesRead }),
    ...(prepared.totalBytes === undefined ? {} : { totalBytes: prepared.totalBytes }),
  };
  const emitBuildingProgress = (processedBlocks?: number, totalBlocks?: number) => opts.onProgress?.({
    stage: "building",
    ...progressBytes,
    ...(processedBlocks === undefined ? {} : { processedBlocks }),
    ...(totalBlocks === undefined ? {} : { totalBlocks }),
  });
  emitBuildingProgress();

  const palette = getPalette(opts.palette);
  const evaluated = evaluateVoxelWorldRegions(prepared.sourceBuild, {
    gridSize: opts.gridSize,
    palette,
    mixedLeafSize: VOXEL_WORLD_MIXED_LEAF_SIZE,
  });
  if (!evaluated.ok) throw new Error(evaluated.error);

  const { sourceSha } = prepared;
  const paletteIds = palette.map((block) => block.id);
  const regions: VoxelWorldRegion[] = [];
  let blockCount = 0;
  let mixedBlockCount = 0;
  let bounds: VoxelWorldBounds | null = null;
  emitBuildingProgress(0);

  for (const region of evaluated.regions) {
    throwIfAborted(opts.signal);
    const key = `${worldId}.region.${regions.length}`;
    blockCount += region.blockCount;
    bounds = includeBounds(bounds, regionBounds(region));

    if (region.kind === "uniform") {
      regions.push({
        kind: "uniform",
        key,
        origin: clonePoint(region.origin),
        size: clonePoint(region.size),
        type: region.type,
        blockCount: region.blockCount,
      });
    } else {
      mixedBlockCount += region.blockCount;
      const dataKey = `${worldId}.part.${regions.length}.mbv4`;
      const bytes = encodeBinaryVoxelWorldRegion(region, paletteIds, sourceSha);
      await putBytes(dataKey, bytes);
      regions.push({
        kind: "mixed",
        key,
        origin: clonePoint(region.origin),
        size: clonePoint(region.size),
        blockCount: region.blockCount,
        format: "mbv4",
        coordinateSpace: "local",
        data: localPartRef(dataKey, bytes.byteLength),
      });
    }
    emitBuildingProgress(blockCount);
  }
  evaluated.regions = [];
  prepared.sourceBuild = prepared.buildForReturn;
  const totalBuildBlocks = blockCount + mixedBlockCount;
  let processedBuildBlocks = blockCount;
  emitBuildingProgress(processedBuildBlocks, totalBuildBlocks);

  const batches: VoxelWorldMesh["batches"] = [];
  for await (const batch of buildWorldMeshPayloads({
    regions,
    sourceBuildSha256: sourceSha,
    paletteIds,
    readPart,
    throwIfCanceled: () => throwIfAborted(opts.signal),
  })) {
    const compressed = await gzipVoxelWorldPart(encodeWorldMeshPayload(batch.payload));
    const meshKey = `${worldId}.mesh.${batches.length}.mbq2.gz`;
    await putBytes(meshKey, compressed);
    batches.push({
      bounds: batch.bounds,
      blockCount: batch.blockCount,
      data: localPartRef(meshKey, compressed.byteLength, "gzip"),
    });
    processedBuildBlocks += batch.blockCount;
    emitBuildingProgress(processedBuildBlocks, totalBuildBlocks);
  }
  return { build: prepared.buildForReturn, sourceSha, regions, batches, bounds, blockCount, warnings: evaluated.warnings };
}

async function createLocalVoxelWorldWithStorage(
  input: unknown,
  opts: ImportOptions,
  storage: LocalWorldStorage,
): Promise<LocalVoxelWorldResult> {
  throwIfAborted(opts.signal);
  const worldId = opts.worldId?.trim() || makeWorldId();
  const partKeys: string[] = [];
  let totalPartBytes = 0;
  const save = (write: () => Promise<void>) => write().catch(async (error: unknown) => {
    if (!(error instanceof Error) || error.name !== "QuotaExceededError") throw error;
    // closed worlds can be imported again
    await storage.prune(worldId, 0);
    await write();
  });
  const putBytes: PutBytes = async (key, bytes) => {
    throwIfAborted(opts.signal);
    const byteSize = bytes instanceof Blob ? bytes.size : bytes.byteLength;
    // owned before the write so a canceled import still cleans it up
    partKeys.push(key);
    totalPartBytes += byteSize;
    await save(() => storage.putPart({ key, worldId, bytes, byteSize, touchedAt: Date.now() }));
    throwIfAborted(opts.signal);
  };

  try {
    const splits = typeof Blob !== "undefined" && input instanceof Blob && input.size >= (opts.columnMinBytes ?? COLUMN_IMPORT_MIN_BYTES);
    // an import that never finished may hold the space this one needs
    if (splits) await storage.prune(worldId);
    const { build, sourceSha, regions, batches, bounds, blockCount, warnings } =
      (splits ? await importWorldColumns(input, opts, worldId, putBytes) : null) ??
      await importWorldRegions(input, opts, worldId, putBytes, storage.readPart);

    const manifestBase: Omit<VoxelWorldManifest, "regions" | "regionPages"> = {
      kind: "voxel_world" as const,
      version: VOXEL_WORLD_MANIFEST_VERSION as typeof VOXEL_WORLD_MANIFEST_VERSION,
      gridSize: opts.gridSize,
      palette: opts.palette,
      bounds,
      exactBlockCount: blockCount,
      leafSize: VOXEL_WORLD_MIXED_LEAF_SIZE as typeof VOXEL_WORLD_MIXED_LEAF_SIZE,
      source: {
        format: "voxel-build-json" as const,
        sha256: sourceSha,
        evaluatorVersion: VOXEL_WORLD_EVALUATOR_VERSION,
      },
    };
    let manifest: VoxelWorldManifest;

    if (regions.length <= VOXEL_WORLD_INLINE_REGION_LIMIT) {
      manifest = regions.length > 0 ? { ...manifestBase, regions } : manifestBase;
    } else {
      const regionPages: VoxelWorldRegionPageRef[] = [];
      for (let index = 0; index < regions.length; index += VOXEL_WORLD_REGION_PAGE_LIMIT) {
        const pageRegions = regions.slice(index, index + VOXEL_WORLD_REGION_PAGE_LIMIT);
        const pageIndex = regionPages.length;
        const pageBounds = pageRegions.reduce<VoxelWorldBounds | null>(
          (current, region) => includeBounds(current, regionBounds(region)),
          null,
        );
        if (!pageBounds) continue;
        const pageBlockCount = pageRegions.reduce((sum, region) => sum + region.blockCount, 0);
        const page: VoxelWorldRegionPage = {
          kind: "voxel_world_region_page",
          version: VOXEL_WORLD_MANIFEST_VERSION,
          index: pageIndex,
          bounds: pageBounds,
          regionCount: pageRegions.length,
          blockCount: pageBlockCount,
          regions: pageRegions,
        };
        const parsedPage = parseVoxelWorldRegionPage(page, {
          gridSize: opts.gridSize,
          worldBounds: bounds,
          allowLocalBlobRefs: true,
        });
        if (!parsedPage.ok) throw new Error(parsedPage.error);
        const pageKey = `${worldId}.page.${pageIndex}.json`;
        const pageBytes = bytesForJson(page);
        await putBytes(pageKey, pageBytes);
        regionPages.push({
          index: pageIndex,
          bounds: pageBounds,
          regionCount: pageRegions.length,
          blockCount: pageBlockCount,
          data: localPartRef(pageKey, pageBytes.byteLength),
        });
      }
      manifest = { ...manifestBase, regionPages };
    }

    if (blockCount > 0) manifest = { ...manifest, mesh: { version: await getWorldMeshVersion(), batches } };

    const parsedManifest = parseVoxelWorldManifest(manifest, { allowLocalBlobRefs: true });
    if (!parsedManifest.ok) throw new Error(parsedManifest.error);

    await save(() => storage.finishWorld({
      worldId,
      partKeys,
      byteSize: totalPartBytes,
      touchedAt: Date.now(),
      ...(opts.sourceKey ? {
        saved: { sourceKey: opts.sourceKey, manifest: parsedManifest.value, warnings },
      } : {}),
    }));
    await storage.prune(worldId);
    throwIfAborted(opts.signal);

    return {
      worldId,
      partKeys,
      build: {
        ...build,
        world: { manifest: parsedManifest.value },
      },
      warnings,
      blockCount,
    };
  } catch (error) {
    await storage.cleanupWorld({ worldId, partKeys }).catch(() => {});
    throw error;
  }
}

async function openSavedWorld(sourceKey: string): Promise<LocalVoxelWorldResult | null> {
  const db = await openDb();
  const store = db.transaction(WORLD_STORE, "readonly").objectStore(WORLD_STORE);
  const world = ((await promisifyRequest(store.getAll())) as LocalWorldMetaRecord[])
    .find((record) => record.saved?.sourceKey === sourceKey);
  const manifest = world?.saved && parseVoxelWorldManifest(world.saved.manifest, { allowLocalBlobRefs: true });
  if (!manifest?.ok) return null;
  return {
    worldId: world!.worldId,
    partKeys: world!.partKeys,
    build: { version: "1.0", blocks: [], world: { manifest: manifest.value } },
    warnings: world!.saved!.warnings,
    blockCount: manifest.value.exactBlockCount,
  };
}

export async function createLocalVoxelWorld(
  input: unknown,
  opts: LocalVoxelWorldOptions,
): Promise<LocalVoxelWorldResult> {
  const create = (options: ImportOptions) => {
    const worldId = options.worldId?.trim() || makeWorldId();
    const run = () => createLocalVoxelWorldWithStorage(input, { ...options, worldId }, indexedDbStorage);
    return typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request(worldId, run) : run();
  };
  if (typeof File === "undefined" || !(input instanceof File) || input.size < COLUMN_IMPORT_MIN_BYTES) return create(opts);
  // ponytail: trusts name, size and modified time, hash the file if edits ever keep all three
  const sourceKey = JSON.stringify([
    COLUMN_IMPORT_VERSION, VOXEL_WORLD_EVALUATOR_VERSION, await getWorldMeshVersion(),
    input.name, input.size, input.lastModified, opts.gridSize, opts.palette,
  ]);
  return await openSavedWorld(sourceKey).catch(() => null) ?? create({ ...opts, sourceKey });
}

// parts are read for as long as a world is open, so another tab must not evict it
function holdWorld(worldId: string, signal: AbortSignal) {
  if (typeof navigator === "undefined" || !navigator.locks) return;
  navigator.locks.request(worldId, { mode: "shared", signal }, () => new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  })).catch(() => {});
}

export function attachLocalVoxelWorldResolver(build: RenderableVoxelBuild): RenderableVoxelBuild {
  if (!build.world || build.world.partBaseUrl) return build;
  const touchedSignals = new WeakSet<AbortSignal>();
  return {
    ...build,
    world: {
      ...build.world,
      resolvePart: async (key, signal) => {
        throwIfAborted(signal);
        const touchOwner = !signal || !touchedSignals.has(signal);
        if (signal && touchOwner) {
          touchedSignals.add(signal);
          holdWorld(worldOfPart(key), signal);
        }
        try {
          return await readLocalVoxelWorldPart(key, signal, { touchOwner });
        } catch (error) {
          if (signal && touchOwner) touchedSignals.delete(signal);
          throw error;
        }
      },
    },
  };
}

export async function readLocalVoxelWorldPart(
  key: string,
  signal?: AbortSignal,
  opts: { touchOwner?: boolean } = {},
): Promise<Uint8Array> {
  throwIfAborted(signal);
  const db = await openDb();
  let worldId = "";
  const bytes = await readStoredPart(key, async (recordKey) => {
    const tx = db.transaction(PART_STORE, "readonly");
    const record = (await promisifyRequest(tx.objectStore(PART_STORE).get(recordKey))) as LocalWorldPartRecord | undefined;
    await waitForTransaction(tx);
    worldId = record?.worldId ?? "";
    return record?.bytes;
  });
  throwIfAborted(signal);
  if (opts.touchOwner !== false) {
    const touchTx = db.transaction(WORLD_STORE, "readwrite");
    const worldStore = touchTx.objectStore(WORLD_STORE);
    const world = (await promisifyRequest(worldStore.get(worldId))) as LocalWorldMetaRecord | undefined;
    throwIfAborted(signal);
    if (world) worldStore.put({ ...world, touchedAt: Date.now() } satisfies LocalWorldMetaRecord);
    await waitForTransaction(touchTx);
  }
  throwIfAborted(signal);
  return bytes;
}

export async function deleteLocalVoxelWorldParts(
  partKeys: readonly string[],
  worldId?: string,
): Promise<void> {
  if (!supportsIndexedDb() || (partKeys.length === 0 && !worldId)) return;
  const db = await openDb();
  const tx = db.transaction([PART_STORE, WORLD_STORE], "readwrite");
  const partStore = tx.objectStore(PART_STORE);
  const worldStore = tx.objectStore(WORLD_STORE);
  let keys = Array.from(partKeys);
  if (worldId) {
    const world = (await promisifyRequest(worldStore.get(worldId))) as LocalWorldMetaRecord | undefined;
    // saved imports are only removed by prune
    if (world?.saved) return;
    if (keys.length === 0) keys = world?.partKeys ?? [];
  }
  for (const key of keys) partStore.delete(key);
  if (worldId) worldStore.delete(worldId);
  await waitForTransaction(tx);
}

export async function createLocalVoxelWorldForTest(
  input: unknown,
  opts: ImportOptions & {
    parts?: Map<string, Uint8Array | Blob>;
    readPart?: (ref: VoxelWorldPartRef) => Uint8Array | Promise<Uint8Array> | undefined;
    onPutPart?: (record: LocalWorldPartRecord) => void | Promise<void>;
  },
): Promise<LocalVoxelWorldResult & { parts: Map<string, Uint8Array | Blob>; readPart: (key: string) => Promise<Uint8Array> }> {
  const parts = opts.parts ?? new Map<string, Uint8Array | Blob>();
  const readPart = (key: string) => readStoredPart(key, async (recordKey) => parts.get(recordKey));
  const storage: LocalWorldStorage = {
    async putPart(record) {
      parts.set(record.key, record.bytes);
      await opts.onPutPart?.(record);
    },
    async readPart(ref) {
      return await opts.readPart?.(ref) ?? readPart(ref.key);
    },
    async finishWorld() {},
    async cleanupWorld(ownership) {
      for (const key of ownership.partKeys) parts.delete(key);
    },
    async prune() {},
  };
  const result = await createLocalVoxelWorldWithStorage(input, opts, storage);
  return { ...result, parts, readPart };
}
