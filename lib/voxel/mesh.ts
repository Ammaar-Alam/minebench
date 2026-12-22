import * as THREE from "three";
import type { BlockDefinition } from "@/lib/blocks/palettes";
import { hasLeafTint } from "@/lib/blocks/registry";
import { ATLAS, getAtlasUv, hasAtlasKey } from "@/lib/blocks/atlas";
import {
  copyPackedVoxelBlocks,
  packVoxelBlocks,
  voxelBuildBlockCount,
  type PackedVoxelBlocks,
  type RenderableVoxelBuild,
} from "@/lib/voxel/packedBlocks";
import type { SerializedMeshBucket } from "@/lib/voxel/meshBuckets";
import { ATLAS_SAMPLE_GLSL } from "@/lib/voxel/atlasSampling";
import { getCachedMeshPayload, setCachedMeshPayload } from "@/lib/voxel/meshPayloadCache";
import {
  copyVoxelMeshFacts,
  type VoxelMeshFacts,
} from "@/lib/voxel/meshFacts";
import {
  buildMeshPayloadSteps,
  type BuildProgress,
  type MeshWorkerRequest,
  type MeshWorkerResponse,
} from "@/lib/voxel/mesh.worker";
import type { WorldRegionMeshOptions } from "@/lib/voxel/worldRegionMesh";
import { WORLD_QUAD_TINT_LEAVES, WORLD_QUAD_TINT_WHITE, type WorldQuadPayload } from "@/lib/voxel/worldQuadData";
import { configureWorldQuadMesh, createWorldQuadGeometry, WORLD_QUAD_TEXTURE_CAPACITY } from "@/lib/voxel/worldQuadGeometry";

export type { SerializedMeshBucket } from "@/lib/voxel/meshBuckets";

export type VoxelMeshStrategy = "local" | "worker" | "worker-facts" | "worker-fallback";
export type VoxelMeshCacheStatus = "hit" | "miss" | "disabled" | "not-used" | "prewarm-hit";
export type VoxelMeshStageEvent = {
  stage: "mesh_started" | "mesh_payload_complete" | "three_group_complete";
  strategy: VoxelMeshStrategy;
  cacheStatus?: VoxelMeshCacheStatus;
  blockCount?: number;
};

type CreateVoxelGroupAsyncOpts = {
  signal?: AbortSignal;
  onProgress?: (progress: BuildProgress) => void;
  onStage?: (event: VoxelMeshStageEvent) => void;
  // Yield to the main thread when we've spent about this many ms in a tight loop.
  yieldAfterMs?: number;
  // When set, only process the first N input blocks. Useful for progressive streaming without copying arrays.
  blockLimit?: number;
  // Stable checksum-keyed cache identifier for persistent browser-side mesh payload reuse.
  cacheKey?: string | null;
  // Optional in-flight or resolved worker mesh promise (e.g. from background premeshing).
  premeshedPayloadPromise?: Promise<VoxelMeshPayload> | null;
  onPremeshedPayloadConsumed?: (promise: Promise<VoxelMeshPayload>) => void;
  worldRegion?: WorldRegionMeshOptions;
};

const LOCAL_MESH_MAX_BLOCKS = Number.parseInt(
  process.env.NEXT_PUBLIC_VOXEL_LOCAL_MESH_MAX_BLOCKS ?? "8000",
  10,
);
const MESH_WORKER_TIMEOUT_MS = Number.parseInt(
  process.env.NEXT_PUBLIC_VOXEL_MESH_WORKER_TIMEOUT_MS ?? "45000",
  10,
);


export type SerializedBuildBounds = {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  radius: number;
};

export type VoxelMeshPayload = {
  opaque: SerializedMeshBucket | null;
  cutout: SerializedMeshBucket | null;
  transparent: SerializedMeshBucket | null;
  water: SerializedMeshBucket | null;
  emissive: SerializedMeshBucket | null;
  worldQuads?: WorldQuadPayload;
  bounds: SerializedBuildBounds;
  filteredBlockCount: number;
};

// normals, uvs, and colours are stored as normalized integers, so they are
// declared normalized here and read back at full range in the shader
function buildGeometryFromSerialized(
  bucket: SerializedMeshBucket | null,
  bounds?: { box: THREE.Box3; center: THREE.Vector3; radius: number },
): THREE.BufferGeometry | null {
  if (!bucket || bucket.indices.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(bucket.positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(bucket.normals, 3, true));
  geo.setAttribute(
    "uv",
    new THREE.BufferAttribute(bucket.uvs, 2, bucket.uvs instanceof Uint16Array),
  );
  geo.setAttribute("color", new THREE.BufferAttribute(bucket.colors, 3, true));
  geo.setIndex(new THREE.BufferAttribute(bucket.indices, 1));
  if (bounds) {
    geo.boundingBox = bounds.box.clone();
    geo.boundingSphere = new THREE.Sphere(bounds.center.clone(), bounds.radius);
  } else {
    geo.computeBoundingSphere();
  }
  return geo;
}

function disposeObject(obj: THREE.Object3D) {
  obj.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      child.geometry.dispose();
      if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
      else child.material.dispose();
    }
  });
}

function nowMs(): number {
  // `performance.now()` is higher resolution in the browser; fall back for non-browser contexts.
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

async function yieldToMainThread(): Promise<void> {
  const schedulerApi = (globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  }).scheduler;
  if (typeof schedulerApi?.yield === "function") {
    await schedulerApi.yield();
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(() => resolve(), 0);
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal) return;
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
}

export type VoxelGroup = {
  group: THREE.Group;
  dispose: () => void;
  bounds: { box: THREE.Box3; center: THREE.Vector3; radius: number };
  stats: { blockCount: number };
};

const WATER_TEXTURE_KEY = "water_still";
const WATER_SURFACE_OPACITY = 0.60;
const LEAF_ATLAS_WORDS = new Set(Object.entries(ATLAS.keys)
  .filter(([key]) => hasLeafTint(key))
  .map(([, tile]) => (tile.x | ((ATLAS.atlasHeight - tile.y - tile.h) << 16)) >>> 0));

let cachedWaterTexture: { atlasTexture: THREE.Texture; texture: THREE.Texture } | null = null;

function clampAtlasMipmaps(material: THREE.Material) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <uv_pars_fragment>", `#include <uv_pars_fragment>\n${ATLAS_SAMPLE_GLSL}`)
      .replace(
        "#include <map_fragment>",
        "#ifdef USE_MAP\n  diffuseColor *= sampleAtlas(map, vMapUv, dFdx(vMapUv), dFdy(vMapUv));\n#endif",
      );
  };
  material.customProgramCacheKey = () => "voxel-atlas-mip-clamp-v1";
}

function createAtlasMaterials(atlasTexture: THREE.Texture) {
  configureAtlasTexture(atlasTexture);
  const matOpaque = new THREE.MeshLambertMaterial({ map: atlasTexture, vertexColors: true });
  const matCutout = new THREE.MeshLambertMaterial({
    map: atlasTexture,
    alphaTest: 0.45,
    vertexColors: true,
  });
  const matTransparent = new THREE.MeshLambertMaterial({
    map: atlasTexture,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    vertexColors: true,
  });
  const matWater = createWaterSurfaceMaterial(atlasTexture);
  const matEmissive = new THREE.MeshBasicMaterial({
    map: atlasTexture,
    vertexColors: true,
  });
  for (const material of [matOpaque, matCutout, matTransparent, matEmissive]) clampAtlasMipmaps(material);
  return { matOpaque, matCutout, matTransparent, matWater, matEmissive };
}

export function configureAtlasTexture(atlasTexture: THREE.Texture) {
  let changed = false;
  if (atlasTexture.magFilter !== THREE.NearestFilter) {
    atlasTexture.magFilter = THREE.NearestFilter;
    changed = true;
  }
  if (atlasTexture.minFilter !== THREE.LinearMipmapLinearFilter) {
    atlasTexture.minFilter = THREE.LinearMipmapLinearFilter;
    changed = true;
  }
  if (!atlasTexture.generateMipmaps) {
    atlasTexture.generateMipmaps = true;
    changed = true;
  }
  if (atlasTexture.anisotropy !== 4) {
    atlasTexture.anisotropy = 4;
    changed = true;
  }
  if (atlasTexture.wrapS !== THREE.ClampToEdgeWrapping) {
    atlasTexture.wrapS = THREE.ClampToEdgeWrapping;
    changed = true;
  }
  if (atlasTexture.wrapT !== THREE.ClampToEdgeWrapping) {
    atlasTexture.wrapT = THREE.ClampToEdgeWrapping;
    changed = true;
  }
  if (atlasTexture.colorSpace !== THREE.SRGBColorSpace) {
    atlasTexture.colorSpace = THREE.SRGBColorSpace;
    changed = true;
  }
  if (changed) {
    atlasTexture.needsUpdate = true;
  }
}

function getWaterSurfaceTexture(atlasTexture: THREE.Texture): THREE.Texture | null {
  if (cachedWaterTexture?.atlasTexture === atlasTexture) {
    return cachedWaterTexture.texture;
  }
  if (typeof document === "undefined") {
    return null;
  }

  const source = atlasTexture.image as (CanvasImageSource & { width?: number; height?: number }) | undefined;
  const waterUv = hasAtlasKey(WATER_TEXTURE_KEY) ? getAtlasUv(WATER_TEXTURE_KEY) : null;
  const width = source?.width;
  const height = source?.height;
  if (!source || !waterUv || typeof width !== "number" || typeof height !== "number") {
    return null;
  }

  if (cachedWaterTexture) {
    cachedWaterTexture.texture.dispose();
    cachedWaterTexture = null;
  }

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, waterUv.w);
  canvas.height = Math.max(1, waterUv.h);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, waterUv.x, waterUv.y, waterUv.w, waterUv.h, 0, 0, canvas.width, canvas.height);

  const texture = new THREE.CanvasTexture(canvas);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = atlasTexture.flipY;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;

  cachedWaterTexture = { atlasTexture, texture };
  return texture;
}

export function createWaterSurfaceMaterial(atlasTexture: THREE.Texture): THREE.MeshLambertMaterial {
  return new THREE.MeshLambertMaterial({
    map: getWaterSurfaceTexture(atlasTexture),
    color: 0xffffff,
    transparent: true,
    opacity: WATER_SURFACE_OPACITY,
    depthWrite: false,
    side: THREE.DoubleSide,
    emissive: new THREE.Color(0x0b214f),
    emissiveIntensity: 0.18,
    vertexColors: true,
  });
}

function deserializeBounds(bounds: SerializedBuildBounds) {
  const box = new THREE.Box3(
    new THREE.Vector3(bounds.min[0], bounds.min[1], bounds.min[2]),
    new THREE.Vector3(bounds.max[0], bounds.max[1], bounds.max[2]),
  );
  const center = new THREE.Vector3(bounds.center[0], bounds.center[1], bounds.center[2]);
  const radius = Number.isFinite(bounds.radius) && bounds.radius > 0 ? bounds.radius : 0.001;
  return { box, center, radius };
}


function getUsableMeshFacts(
  build: RenderableVoxelBuild,
  blockLimit?: number,
): VoxelMeshFacts | null {
  const facts = build.meshFacts;
  if (!facts) return null;
  return blockLimit == null || blockLimit >= facts.blocks.count ? facts : null;
}

export function createVoxelGroupFromMeshPayload(
  payload: VoxelMeshPayload,
  atlasTexture: THREE.Texture,
): VoxelGroup {
  const bounds = deserializeBounds(payload.bounds);
  const { matOpaque, matCutout, matTransparent, matWater, matEmissive } = createAtlasMaterials(atlasTexture);

  const group = new THREE.Group();
  group.name = "VoxelGroup";

  const worldQuads = payload.worldQuads;
  const addMesh = (
    kind: "opaque" | "cutout" | "transparent" | "water" | "emissive",
    material: THREE.Material,
    words: Uint32Array | null = worldQuads?.[kind] ?? null,
    depthOnly = false,
  ) => {
    const append = (geometry: THREE.BufferGeometry | null, partMaterial: THREE.Material) => {
      if (!geometry) return;
      const mesh = new THREE.Mesh(geometry, partMaterial);
      if (worldQuads) configureWorldQuadMesh(mesh, worldQuads.anchor, kind === "water");
      if (kind === "water") mesh.renderOrder = 1;
      if (depthOnly) {
        mesh.visible = false;
        mesh.userData.worldDepthRole = "replacement";
      } else if (kind === "transparent" && worldQuads?.transparentDepth) {
        mesh.userData.worldDepthRole = "source";
      }
      group.add(mesh);
    };
    if (!worldQuads) {
      append(buildGeometryFromSerialized(payload[kind], bounds), material);
      return;
    }
    if (!words) return;
    if (kind === "cutout") {
      // saved meshes can predate advanced foliage tint support
      for (let offset = 0; offset < words.length; offset += 4) {
        if ((words[offset + 3]! & 3) === WORLD_QUAD_TINT_WHITE && LEAF_ATLAS_WORDS.has(words[offset + 2]!)) {
          words[offset + 3] = (words[offset + 3]! & ~3) | WORLD_QUAD_TINT_LEAVES;
        }
      }
    }
    const pageWords = WORLD_QUAD_TEXTURE_CAPACITY * 4;
    for (let offset = 0; offset < words.length; offset += pageWords) {
      append(createWorldQuadGeometry(words.subarray(offset, offset + pageWords), bounds), offset === 0 ? material : material.clone());
    }
  };
  addMesh("opaque", matOpaque);
  addMesh("cutout", matCutout);
  addMesh("transparent", matTransparent);
  addMesh("water", matWater);
  addMesh("emissive", matEmissive);
  if (worldQuads?.transparentDepth) {
    addMesh("transparent", matTransparent.clone(), worldQuads.transparentDepth.quads, true);
  }

  for (const [pages, material, depthOnly] of [
    [worldQuads?.surfaces ?? [], matOpaque, false],
    [worldQuads?.transparentDepth?.surfaces ?? [], matTransparent, true],
  ] as const) for (const page of pages) {
    const geometry = createWorldQuadGeometry(page.quads, bounds);
    if (!geometry) continue;
    // keep texture residency from retaining the other decoded mesh buckets
    const texels = page.texels.byteLength === page.texels.buffer.byteLength ? page.texels : page.texels.slice();
    const texture = new THREE.DataTexture(texels, page.width, page.height, THREE.RedIntegerFormat, THREE.UnsignedIntType);
    texture.internalFormat = "R32UI";
    texture.needsUpdate = true;
    const mesh = new THREE.Mesh(geometry, material.clone());
    configureWorldQuadMesh(mesh, worldQuads!.anchor, false, texture);
    if (depthOnly) {
      mesh.visible = false;
      mesh.userData.worldDepthRole = "replacement";
    }
    group.add(mesh);
  }

  return {
    group,
    dispose: () => disposeObject(group),
    bounds,
    stats: { blockCount: payload.filteredBlockCount },
  };
}

export async function createVoxelMeshPayloadInWorker(
  build: RenderableVoxelBuild,
  palette: BlockDefinition[],
  opts?: CreateVoxelGroupAsyncOpts,
): Promise<{ payload: VoxelMeshPayload; cacheStatus: VoxelMeshCacheStatus }> {
  const cacheKey = opts?.worldRegion ? undefined : opts?.cacheKey?.trim();
  if (cacheKey) {
    const cached = await getCachedMeshPayload(cacheKey);
    if (cached) return { payload: cached, cacheStatus: "hit" };
  }
  const cacheStatus: VoxelMeshCacheStatus = cacheKey ? "miss" : "disabled";

  if (typeof Worker === "undefined") {
    throw new Error("Web Workers are unavailable in this environment");
  }

  const worker = new Worker(new URL("./mesh.worker.ts", import.meta.url), { type: "module" });
  const abort = () => {
    worker.terminate();
  };

  const payload = await new Promise<VoxelMeshPayload>((resolve, reject) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null =
      Number.isFinite(MESH_WORKER_TIMEOUT_MS) && MESH_WORKER_TIMEOUT_MS > 0
        ? setTimeout(() => {
            finishReject(new Error(`Mesh worker timed out after ${MESH_WORKER_TIMEOUT_MS}ms`));
          }, MESH_WORKER_TIMEOUT_MS)
        : null;
    const cleanup = () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };
    const finishResolve = (payload: VoxelMeshPayload) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      if (cacheKey) {
        void setCachedMeshPayload(cacheKey, payload);
      }
      resolve(payload);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = () => {
      abort();
      finishReject(new DOMException("Aborted", "AbortError"));
    };

    worker.onmessage = (event: MessageEvent<MeshWorkerResponse>) => {
      const message = event.data;
      if (!message) return;
      if (message.type === "progress") {
        opts?.onProgress?.(message.progress);
        return;
      }
      if (message.type === "error") {
        finishReject(new Error(message.message || "Mesh worker failed"));
        return;
      }
      if (message.type === "complete") {
        finishResolve(message.payload);
      }
    };
    worker.onerror = (event) => {
      finishReject(new Error(event.message || "Mesh worker crashed"));
    };

    if (opts?.signal?.aborted) {
      onAbort();
      return;
    }
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    const usableMeshFacts = opts?.worldRegion
      ? null
      : getUsableMeshFacts(build, opts?.blockLimit);
    if (usableMeshFacts) {
      const facts = copyVoxelMeshFacts(usableMeshFacts);
      const request: MeshWorkerRequest = {
        type: "mesh-facts",
        facts,
        allowedBlockIds: palette.map((entry) => entry.id),
      };
      worker.postMessage(request, [
        facts.blocks.positions.buffer,
        facts.blocks.typeIds.buffer,
        facts.visibilityMasks.buffer,
        facts.ambientOcclusion.buffer,
      ]);
      return;
    }

    const blocks = meshInputBlocks(build, opts);
    const worldRegion = opts?.worldRegion
      ? {
          size: { ...opts.worldRegion.size },
          ...(opts.worldRegion.halo ? { halo: copyPackedVoxelBlocks(opts.worldRegion.halo) } : {}),
        }
      : undefined;
    const request: MeshWorkerRequest = {
      type: "build",
      blocks,
      allowedBlockIds: palette.map((entry) => entry.id),
      // the filled prefix is authoritative; array length alone would let any
      // trailing slack render as blocks at the origin
      ...(worldRegion
        ? {}
        : { blockLimit: Math.min(blocks.count, opts?.blockLimit ?? Number.POSITIVE_INFINITY) }),
      ...(worldRegion ? { worldRegion } : {}),
    };
    const transferables: Transferable[] = [
      blocks.positions.buffer as ArrayBuffer,
      blocks.typeIds.buffer as ArrayBuffer,
    ];
    if (worldRegion?.halo) {
      transferables.push(
        worldRegion.halo.positions.buffer as ArrayBuffer,
        worldRegion.halo.typeIds.buffer as ArrayBuffer,
      );
    }
    worker.postMessage(request, transferables);
  });
  return { payload, cacheStatus };
}

// A packed build is still being hydrated in place, so meshing gets a trimmed
// copy: transferring the live arrays would detach them.
function meshInputBlocks(build: RenderableVoxelBuild, opts?: CreateVoxelGroupAsyncOpts): PackedVoxelBlocks {
  if (build.packed) return copyPackedVoxelBlocks(build.packed, opts?.blockLimit);
  return typeof opts?.blockLimit === "number" && Number.isFinite(opts.blockLimit)
    ? packVoxelBlocks(build.blocks.slice(0, Math.max(0, Math.floor(opts.blockLimit))))
    : packVoxelBlocks(build.blocks);
}

// Runs the worker mesher on the main thread, yielding between its steps to
// keep the page responsive during huge builds.
async function createVoxelGroupAsyncLocal(
  build: RenderableVoxelBuild,
  palette: BlockDefinition[],
  atlasTexture: THREE.Texture,
  opts?: CreateVoxelGroupAsyncOpts,
  strategy: VoxelMeshStrategy = "local",
): Promise<VoxelGroup> {
  throwIfAborted(opts?.signal);
  const yieldAfterMs = Number.isFinite(opts?.yieldAfterMs)
    ? Math.max(1, opts?.yieldAfterMs ?? 12)
    : 12;
  let lastYieldAt = nowMs();
  const steps = buildMeshPayloadSteps(
    meshInputBlocks(build, opts),
    palette.map((entry) => entry.id),
    opts?.blockLimit,
    opts?.worldRegion,
  );
  let step = steps.next();
  while (!step.done) {
    throwIfAborted(opts?.signal);
    if (nowMs() - lastYieldAt >= yieldAfterMs) {
      opts?.onProgress?.(step.value);
      await yieldToMainThread();
      lastYieldAt = nowMs();
    }
    step = steps.next();
  }
  const payload = step.value;
  opts?.onStage?.({
    stage: "mesh_payload_complete",
    strategy,
    cacheStatus: "not-used",
    blockCount: payload.filteredBlockCount,
  });
  throwIfAborted(opts?.signal);
  return createVoxelGroupFromMeshPayload(payload, atlasTexture);
}

export async function createVoxelGroupAsync(
  build: RenderableVoxelBuild,
  palette: BlockDefinition[],
  atlasTexture: THREE.Texture,
  opts?: CreateVoxelGroupAsyncOpts,
): Promise<VoxelGroup> {
  if (build.mesh) {
    const ready = { strategy: "worker", cacheStatus: "prewarm-hit", blockCount: build.mesh.filteredBlockCount } as const;
    opts?.onStage?.({ stage: "mesh_started", ...ready });
    opts?.onStage?.({ stage: "mesh_payload_complete", ...ready });
    const group = createVoxelGroupFromMeshPayload(build.mesh, atlasTexture);
    opts?.onStage?.({ stage: "three_group_complete", ...ready });
    return group;
  }

  const premeshedPayloadPromise = opts?.premeshedPayloadPromise;
  if (premeshedPayloadPromise) {
    try {
      opts?.onStage?.({ stage: "mesh_started", strategy: "worker" });
      const payload = await premeshedPayloadPromise;
      opts?.onStage?.({
        stage: "mesh_payload_complete",
        strategy: "worker",
        cacheStatus: "prewarm-hit",
        blockCount: payload.filteredBlockCount,
      });
      throwIfAborted(opts?.signal);
      const group = createVoxelGroupFromMeshPayload(payload, atlasTexture);
      opts?.onStage?.({
        stage: "three_group_complete",
        strategy: "worker",
        cacheStatus: "prewarm-hit",
        blockCount: group.stats.blockCount,
      });
      return group;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      // Background premeshing failed or was aborted; fall back gracefully to normal pipeline.
    } finally {
      opts?.onPremeshedPayloadConsumed?.(premeshedPayloadPromise);
    }
  }

  const blockLimit =
    typeof opts?.blockLimit === "number" && Number.isFinite(opts.blockLimit)
      ? Math.max(0, Math.floor(opts.blockLimit))
      : voxelBuildBlockCount(build);
  if (
    Number.isFinite(LOCAL_MESH_MAX_BLOCKS) &&
    LOCAL_MESH_MAX_BLOCKS > 0 &&
    blockLimit <= LOCAL_MESH_MAX_BLOCKS
  ) {
    opts?.onStage?.({ stage: "mesh_started", strategy: "local" });
    const group = await createVoxelGroupAsyncLocal(build, palette, atlasTexture, opts, "local");
    opts?.onStage?.({
      stage: "three_group_complete",
      strategy: "local",
      cacheStatus: "not-used",
      blockCount: group.stats.blockCount,
    });
    return group;
  }

  try {
    const workerStrategy: VoxelMeshStrategy = !opts?.worldRegion && getUsableMeshFacts(build, blockLimit)
      ? "worker-facts"
      : "worker";
    opts?.onStage?.({ stage: "mesh_started", strategy: workerStrategy });
    const { payload, cacheStatus } = await createVoxelMeshPayloadInWorker(build, palette, opts);
    opts?.onStage?.({
      stage: "mesh_payload_complete",
      strategy: workerStrategy,
      cacheStatus,
      blockCount: payload.filteredBlockCount,
    });
    throwIfAborted(opts?.signal);
    const group = createVoxelGroupFromMeshPayload(payload, atlasTexture);
    opts?.onStage?.({
      stage: "three_group_complete",
      strategy: workerStrategy,
      cacheStatus,
      blockCount: group.stats.blockCount,
    });
    return group;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    console.warn("Voxel mesh worker failed, falling back to main-thread meshing", err);
    opts?.onStage?.({ stage: "mesh_started", strategy: "worker-fallback" });
    const group = await createVoxelGroupAsyncLocal(
      build,
      palette,
      atlasTexture,
      opts,
      "worker-fallback",
    );
    opts?.onStage?.({
      stage: "three_group_complete",
      strategy: "worker-fallback",
      cacheStatus: "not-used",
      blockCount: group.stats.blockCount,
    });
    return group;
  }
}
