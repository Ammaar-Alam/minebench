import { getRenderKind, hasLeafTint } from "@/lib/blocks/registry";
import { getAtlasUv, hasAtlasKey } from "@/lib/blocks/atlas";
import { Face, getTextureKey } from "@/lib/blocks/textures";
import { isVoxelOccluder } from "@/lib/voxel/renderVisibility";
import {
  packVoxelPlaneCell,
  unpackVoxelPlaneCellU,
  unpackVoxelPlaneCellV,
} from "@/lib/voxel/coordinateKeys";
import type { SerializedBuildBounds, VoxelMeshPayload } from "@/lib/voxel/mesh";
import type { PackedVoxelBlocks } from "@/lib/voxel/packedBlocks";
import { appendQuad, makeBucket, serializeBucket, type MeshBucket } from "@/lib/voxel/meshBuckets";
import {
  computeVisibleFaceMask,
  DIRS,
  SpatialBlockTable,
  type CornerOffset,
  type Direction,
} from "@/lib/voxel/ambientOcclusion";
import type { VoxelMeshFacts } from "@/lib/voxel/meshFacts";
import { buildCompactMeshPayload } from "@/lib/voxel/worldMeshSource";
import type { WorldRegionMeshOptions } from "@/lib/voxel/worldRegionMesh";

export type BuildProgress = {
  processedBlocks: number;
  totalBlocks: number;
  stageLabel?: string;
};

export type MeshWorkerRequest =
  | {
      type: "build";
      blocks: PackedVoxelBlocks;
      allowedBlockIds: string[];
      blockLimit?: number;
      worldRegion?: WorldRegionMeshOptions;
    }
  | {
      type: "mesh-facts";
      facts: VoxelMeshFacts;
      allowedBlockIds: string[];
    };

export type MeshWorkerResponse =
  | { type: "progress"; progress: BuildProgress }
  | { type: "complete"; payload: VoxelMeshPayload }
  | { type: "error"; message: string };

// The mesher reports progress by yielding, so the worker can drain it in one
// go while the main thread awaits a yield between steps.
export type MeshSteps<T> = Generator<BuildProgress, T, void>;

type PreparedMeshData = {
  allowed: Set<string>;
  table: SpatialBlockTable;
  materialOccluding: Uint8Array;
  typeNames: string[];
  blocks: PackedVoxelBlocks;
  visibleFaceMasks: Uint8Array;
  nonWaterBlockIndices: Int32Array;
  nonWaterCount: number;
  waterBlockIndices: Int32Array;
  waterCount: number;
  filteredBlockCount: number;
  maxInputBlocks: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  cx: number;
  cy: number;
  cz: number;
};

type FaceTint = readonly [number, number, number];
type FaceUv = readonly [number, number, number, number, number, number, number, number];

type PreResolvedFaceTable = {
  valid: Uint8Array;
  bucketIndex: Uint8Array;
  isEmissive: Uint8Array;
  tints: Array<FaceTint | null>;
  uvs: Array<FaceUv | null>;
};

type FactsAmbientOcclusion = {
  bytes: Uint8Array;
  cursor: number;
};

type NeighborhoodCache = {
  table: SpatialBlockTable;
  materialOccluding: Uint8Array;
  x: number;
  y: number;
  z: number;
  knownMask: number;
  occludingMask: number;
};

const WATER_BLOCK_ID = "water";
const PROGRESS_EVERY = 4096;
const AO_FACTORS = [0.58, 0.72, 0.86, 1] as const;
const AMBIENT_OCCLUSION_BY_BYTE = Array.from({ length: 256 }, (_, packed) => [
  AO_FACTORS[packed & 0x03],
  AO_FACTORS[(packed >> 2) & 0x03],
  AO_FACTORS[(packed >> 4) & 0x03],
  AO_FACTORS[(packed >> 6) & 0x03],
] as const);

function srgbByteToLinear(byte: number): number {
  const s = Math.min(1, Math.max(0, byte / 255));
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function hexToLinearRgb(hex: number): [number, number, number] {
  return [
    srgbByteToLinear((hex >> 16) & 0xff),
    srgbByteToLinear((hex >> 8) & 0xff),
    srgbByteToLinear(hex & 0xff),
  ];
}

const TINT_LEAVES = hexToLinearRgb(0x48b518);
const TINT_GRASS = hexToLinearRgb(0x7fb238);
const TINT_WATER = hexToLinearRgb(0x3f76e4);
const TINT_WHITE: [number, number, number] = [1, 1, 1];

function faceTint(blockType: string, face: Face): FaceTint {
  if (hasLeafTint(blockType)) return TINT_LEAVES;
  if (blockType === WATER_BLOCK_ID) return TINT_WATER;
  if (blockType === "grass_block" && face === "up") return TINT_GRASS;
  return TINT_WHITE;
}

function buildFaceTable(
  typeNames: string[],
  allowed: Set<string>,
): PreResolvedFaceTable {
  const numTypes = typeNames.length;
  const numFaces = numTypes * 6;
  const valid = new Uint8Array(numFaces);
  const bucketIndex = new Uint8Array(numFaces);
  const isEmissive = new Uint8Array(numFaces);
  const tints = new Array<FaceTint | null>(numFaces).fill(null);
  const uvs = new Array<FaceUv | null>(numFaces).fill(null);

  for (let typeId = 0; typeId < numTypes; typeId += 1) {
    const typeName = typeNames[typeId];
    if (!typeName || !allowed.has(typeName)) continue;

    const kind = getRenderKind(typeName) ?? "opaque";
    const bIndex =
      kind === "transparent" ? 2 : kind === "cutout" ? 1 : kind === "emissive" ? 3 : 0;
    const emissive = kind === "emissive" ? 1 : 0;

    for (let dIdx = 0; dIdx < 6; dIdx += 1) {
      const d = DIRS[dIdx];
      const texKey = getTextureKey(typeName, d.face);
      const faceIdx = typeId * 6 + dIdx;
      isEmissive[faceIdx] = emissive;
      if (!hasAtlasKey(texKey)) continue;

      const uv = getAtlasUv(texKey);
      const tint = faceTint(typeName, d.face);

      valid[faceIdx] = 1;
      bucketIndex[faceIdx] = bIndex;
      tints[faceIdx] = tint;
      uvs[faceIdx] = [uv.u0, uv.v0, uv.u0, uv.v1, uv.u1, uv.v1, uv.u1, uv.v0];
    }
  }

  return { valid, bucketIndex, isEmissive, tints, uvs };
}

function serializeBounds(prepared: PreparedMeshData): SerializedBuildBounds {
  const min: [number, number, number] = [
    prepared.minX - prepared.cx,
    prepared.minY - prepared.cy,
    prepared.minZ - prepared.cz,
  ];
  const max: [number, number, number] = [
    prepared.maxX - prepared.cx + 1,
    prepared.maxY - prepared.cy + 1,
    prepared.maxZ - prepared.cz + 1,
  ];
  const center: [number, number, number] = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  const dx = max[0] - center[0];
  const dy = max[1] - center[1];
  const dz = max[2] - center[2];
  const radius = Math.max(0.001, Math.sqrt(dx * dx + dy * dy + dz * dz));
  return { min, max, center, radius };
}

function meshProgress(processedBlocks: number, totalBlocks: number, stageLabel: string): BuildProgress {
  return {
    processedBlocks: Math.max(0, processedBlocks),
    totalBlocks: Math.max(1, totalBlocks),
    stageLabel,
  };
}

function isOccludingInNeighborhood(
  cache: NeighborhoodCache,
  dx: number,
  dy: number,
  dz: number,
): boolean {
  const bit = 1 << ((dx + 1) * 9 + (dy + 1) * 3 + dz + 1);
  if ((cache.knownMask & bit) === 0) {
    const typeId = cache.table.get(cache.x + dx, cache.y + dy, cache.z + dz);
    cache.knownMask |= bit;
    if (typeId !== -1 && cache.materialOccluding[typeId] === 1) {
      cache.occludingMask |= bit;
    }
  }
  return (cache.occludingMask & bit) !== 0;
}

function cachedCornerFactor(
  corner: CornerOffset,
  direction: Direction,
  cache: NeighborhoodCache,
): number {
  const sideA = isOccludingInNeighborhood(
    cache,
    direction.dx + corner.sideA[0],
    direction.dy + corner.sideA[1],
    direction.dz + corner.sideA[2],
  );
  const sideB = isOccludingInNeighborhood(
    cache,
    direction.dx + corner.sideB[0],
    direction.dy + corner.sideB[1],
    direction.dz + corner.sideB[2],
  );
  if (sideA && sideB) return 0.58;
  const diagonal = isOccludingInNeighborhood(
    cache,
    direction.dx + corner.diag[0],
    direction.dy + corner.diag[1],
    direction.dz + corner.diag[2],
  );
  const level = 3 - ((sideA ? 1 : 0) + (sideB ? 1 : 0) + (diagonal ? 1 : 0));
  return 0.58 + (level / 3) * 0.42;
}

function computeFaceAOWithCache(
  direction: Direction,
  cache: NeighborhoodCache,
): readonly [number, number, number, number] {
  return [
    cachedCornerFactor(direction.corners[0], direction, cache),
    cachedCornerFactor(direction.corners[1], direction, cache),
    cachedCornerFactor(direction.corners[2], direction, cache),
    cachedCornerFactor(direction.corners[3], direction, cache),
  ];
}

// mesh facts carry each block's visible faces, so only raw blocks need the
// neighbor table
function* prepareMeshData(
  blocks: PackedVoxelBlocks,
  allowedBlockIds: string[],
  blockLimit?: number,
  factsVisibilityMasks?: Uint8Array,
): MeshSteps<PreparedMeshData> {
  const allowed = new Set(allowedBlockIds);
  const { positions, typeIds, typeNames } = blocks;
  if (factsVisibilityMasks && factsVisibilityMasks.length !== blocks.count) {
    throw new Error("Mesh facts visibility masks do not match block count");
  }

  const rawCount = typeof blocks.count === "number" ? blocks.count : typeIds.length;
  const inputLimit =
    typeof blockLimit === "number" && Number.isFinite(blockLimit)
      ? Math.max(0, Math.floor(blockLimit))
      : rawCount;
  const maxInputBlocks = Math.min(rawCount, inputLimit);

  const table = new SpatialBlockTable(factsVisibilityMasks ? 0 : maxInputBlocks);
  const materialOccluding = new Uint8Array(factsVisibilityMasks ? 0 : typeNames.length);

  for (let i = 0; i < materialOccluding.length; i += 1) {
    const name = typeNames[i];
    materialOccluding[i] = isVoxelOccluder(name) ? 1 : 0;
  }

  const visibleFaceMasks = factsVisibilityMasks ?? new Uint8Array(maxInputBlocks);
  const nonWaterBlockIndices = new Int32Array(maxInputBlocks);
  const waterBlockIndices = new Int32Array(maxInputBlocks);
  let nonWaterCount = 0;
  let waterCount = 0;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < maxInputBlocks && !factsVisibilityMasks; i += 1) {
    const typeId = typeIds[i];
    const type = typeNames[typeId];
    if (!type || !allowed.has(type)) continue;
    table.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2], typeId);
    if ((i & (PROGRESS_EVERY - 1)) === 0) {
      yield meshProgress(i, maxInputBlocks, "Indexing blocks");
    }
  }

  const filterLabel = factsVisibilityMasks ? "Loading mesh facts" : "Filtering hidden blocks";
  for (let i = 0; i < maxInputBlocks; i += 1) {
    const typeId = typeIds[i];
    const type = typeNames[typeId];
    if (!type || !allowed.has(type)) continue;
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);

    let visibleFaceMask: number;
    if (factsVisibilityMasks) {
      visibleFaceMask = factsVisibilityMasks[i];
    } else {
      visibleFaceMask = computeVisibleFaceMask(x, y, z, typeId, table, materialOccluding);
      visibleFaceMasks[i] = visibleFaceMask;
    }
    if (visibleFaceMask === 0) continue;

    if (type === WATER_BLOCK_ID) {
      waterBlockIndices[waterCount] = i;
      waterCount += 1;
    } else {
      nonWaterBlockIndices[nonWaterCount] = i;
      nonWaterCount += 1;
    }

    if ((i & (PROGRESS_EVERY - 1)) === 0) {
      yield meshProgress(i, maxInputBlocks, filterLabel);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0;
    maxX = maxY = maxZ = 0;
  }

  return {
    allowed,
    table,
    materialOccluding,
    typeNames,
    blocks,
    visibleFaceMasks,
    nonWaterBlockIndices,
    nonWaterCount,
    waterBlockIndices,
    waterCount,
    filteredBlockCount: nonWaterCount + waterCount,
    maxInputBlocks,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    cx: (minX + maxX + 1) / 2,
    cy: minY,
    cz: (minZ + maxZ + 1) / 2,
  };
}

// facts store one ambient occlusion byte per visible non-emissive face, in
// face order, whether or not the face has a texture
function appendStandardFaces(
  blockIdx: number,
  prepared: PreparedMeshData,
  faceTable: PreResolvedFaceTable,
  bucketList: [MeshBucket, MeshBucket, MeshBucket, MeshBucket],
  neighborhoodCache: NeighborhoodCache,
  factsAmbientOcclusion: FactsAmbientOcclusion | null,
) {
  const { positions, typeIds } = prepared.blocks;
  const typeId = typeIds[blockIdx];
  const x = positions[blockIdx * 3];
  const y = positions[blockIdx * 3 + 1];
  const z = positions[blockIdx * 3 + 2];
  const bx = x - prepared.cx;
  const by = y - prepared.cy;
  const bz = z - prepared.cz;
  const visibleFaceMask = prepared.visibleFaceMasks[blockIdx];
  neighborhoodCache.x = x;
  neighborhoodCache.y = y;
  neighborhoodCache.z = z;
  neighborhoodCache.knownMask = 0;
  neighborhoodCache.occludingMask = 0;

  const baseFaceIdx = typeId * 6;

  for (let dIdx = 0; dIdx < 6; dIdx += 1) {
    if ((visibleFaceMask & (1 << dIdx)) === 0) continue;
    const d = DIRS[dIdx];
    const faceIdx = baseFaceIdx + dIdx;
    const shaded = faceTable.isEmissive[faceIdx] === 0;
    let ao: readonly [number, number, number, number] | undefined;
    if (factsAmbientOcclusion && shaded) {
      if (factsAmbientOcclusion.cursor >= factsAmbientOcclusion.bytes.length) {
        throw new Error("Mesh facts ambient occlusion data is truncated");
      }
      ao = AMBIENT_OCCLUSION_BY_BYTE[factsAmbientOcclusion.bytes[factsAmbientOcclusion.cursor]];
      factsAmbientOcclusion.cursor += 1;
    }
    if (faceTable.valid[faceIdx] === 0) continue;
    if (!factsAmbientOcclusion && shaded) ao = computeFaceAOWithCache(d, neighborhoodCache);

    appendQuad(
      bucketList[faceTable.bucketIndex[faceIdx]],
      d.quad(bx, by, bz),
      d,
      faceTable.tints[faceIdx]!,
      faceTable.uvs[faceIdx]!,
      ao,
    );
  }
}

function getOrCreatePlane(
  planes: Map<string, { face: Face; plane: number; cells: Set<number> }>,
  face: Face,
  plane: number,
) {
  const key = `${face}:${plane}`;
  const existing = planes.get(key);
  if (existing) return existing;
  const created = { face, plane, cells: new Set<number>() };
  planes.set(key, created);
  return created;
}

function appendWaterRect(
  bucket: MeshBucket,
  face: Face,
  plane: number,
  u: number,
  v: number,
  width: number,
  height: number,
  prepared: PreparedMeshData,
) {
  const x0 = u;
  const x1 = u + width;
  const y0 = v;
  const y1 = v + height;
  let verts: [number, number, number][];
  let normal: Pick<Direction, "nx" | "ny" | "nz">;

  switch (face) {
    case "east":
      verts = [
        [plane - prepared.cx, x0 - prepared.cy, y0 - prepared.cz],
        [plane - prepared.cx, x1 - prepared.cy, y0 - prepared.cz],
        [plane - prepared.cx, x1 - prepared.cy, y1 - prepared.cz],
        [plane - prepared.cx, x0 - prepared.cy, y1 - prepared.cz],
      ];
      normal = { nx: 1, ny: 0, nz: 0 };
      break;
    case "west":
      verts = [
        [plane - prepared.cx, x0 - prepared.cy, y1 - prepared.cz],
        [plane - prepared.cx, x1 - prepared.cy, y1 - prepared.cz],
        [plane - prepared.cx, x1 - prepared.cy, y0 - prepared.cz],
        [plane - prepared.cx, x0 - prepared.cy, y0 - prepared.cz],
      ];
      normal = { nx: -1, ny: 0, nz: 0 };
      break;
    case "north":
      verts = [
        [x0 - prepared.cx, y0 - prepared.cy, plane - prepared.cz],
        [x0 - prepared.cx, y1 - prepared.cy, plane - prepared.cz],
        [x1 - prepared.cx, y1 - prepared.cy, plane - prepared.cz],
        [x1 - prepared.cx, y0 - prepared.cy, plane - prepared.cz],
      ];
      normal = { nx: 0, ny: 0, nz: -1 };
      break;
    case "south":
      verts = [
        [x1 - prepared.cx, y0 - prepared.cy, plane - prepared.cz],
        [x1 - prepared.cx, y1 - prepared.cy, plane - prepared.cz],
        [x0 - prepared.cx, y1 - prepared.cy, plane - prepared.cz],
        [x0 - prepared.cx, y0 - prepared.cy, plane - prepared.cz],
      ];
      normal = { nx: 0, ny: 0, nz: 1 };
      break;
    case "up":
      verts = [
        [x0 - prepared.cx, plane - prepared.cy, y1 - prepared.cz],
        [x1 - prepared.cx, plane - prepared.cy, y1 - prepared.cz],
        [x1 - prepared.cx, plane - prepared.cy, y0 - prepared.cz],
        [x0 - prepared.cx, plane - prepared.cy, y0 - prepared.cz],
      ];
      normal = { nx: 0, ny: 1, nz: 0 };
      break;
    case "down":
      verts = [
        [x0 - prepared.cx, plane - prepared.cy, y0 - prepared.cz],
        [x1 - prepared.cx, plane - prepared.cy, y0 - prepared.cz],
        [x1 - prepared.cx, plane - prepared.cy, y1 - prepared.cz],
        [x0 - prepared.cx, plane - prepared.cy, y1 - prepared.cz],
      ];
      normal = { nx: 0, ny: -1, nz: 0 };
      break;
  }

  appendQuad(
    bucket,
    verts,
    normal,
    TINT_WATER,
    [0, 0, 0, height, width, height, width, 0],
  );
}

function appendMergedPlaneFaces(
  bucket: MeshBucket,
  face: Face,
  plane: number,
  cells: Set<number>,
  prepared: PreparedMeshData,
) {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;

  for (const cell of cells) {
    const u = unpackVoxelPlaneCellU(cell);
    const v = unpackVoxelPlaneCellV(cell);
    minU = Math.min(minU, u);
    minV = Math.min(minV, v);
    maxU = Math.max(maxU, u);
    maxV = Math.max(maxV, v);
  }

  if (!Number.isFinite(minU) || !Number.isFinite(minV)) return;

  const width = maxU - minU + 1;
  const height = maxV - minV + 1;
  const mask = new Uint8Array(width * height);

  for (const cell of cells) {
    const u = unpackVoxelPlaneCellU(cell) - minU;
    const v = unpackVoxelPlaneCellV(cell) - minV;
    mask[v * width + u] = 1;
  }

  for (let v = 0; v < height; v += 1) {
    for (let u = 0; u < width; u += 1) {
      const idx = v * width + u;
      if (mask[idx] === 0) continue;

      let rectWidth = 1;
      while (u + rectWidth < width && mask[v * width + u + rectWidth] === 1) {
        rectWidth += 1;
      }

      let rectHeight = 1;
      outer: while (v + rectHeight < height) {
        for (let x = 0; x < rectWidth; x += 1) {
          if (mask[(v + rectHeight) * width + u + x] === 0) break outer;
        }
        rectHeight += 1;
      }

      for (let dy = 0; dy < rectHeight; dy += 1) {
        mask.fill(0, (v + dy) * width + u, (v + dy) * width + u + rectWidth);
      }

      appendWaterRect(bucket, face, plane, minU + u, minV + v, rectWidth, rectHeight, prepared);
    }
  }
}

function* buildWaterSurfaceBucket(prepared: PreparedMeshData): MeshSteps<MeshBucket> {
  const bucket = makeBucket({ repeatingUvs: true });
  const planes = new Map<string, { face: Face; plane: number; cells: Set<number> }>();
  if (!prepared.allowed.has(WATER_BLOCK_ID) || prepared.waterCount === 0) return bucket;
  const { positions } = prepared.blocks;

  for (let i = 0; i < prepared.waterCount; i += 1) {
    const blockIdx = prepared.waterBlockIndices[i];
    const x = positions[blockIdx * 3];
    const y = positions[blockIdx * 3 + 1];
    const z = positions[blockIdx * 3 + 2];
    const visibleFaceMask = prepared.visibleFaceMasks[blockIdx];

    for (let dIdx = 0; dIdx < 6; dIdx += 1) {
      if ((visibleFaceMask & (1 << dIdx)) === 0) continue;
      const d = DIRS[dIdx];
      switch (d.face) {
        case "east":
          getOrCreatePlane(planes, d.face, x + 1).cells.add(packVoxelPlaneCell(y, z));
          break;
        case "west":
          getOrCreatePlane(planes, d.face, x).cells.add(packVoxelPlaneCell(y, z));
          break;
        case "north":
          getOrCreatePlane(planes, d.face, z).cells.add(packVoxelPlaneCell(x, y));
          break;
        case "south":
          getOrCreatePlane(planes, d.face, z + 1).cells.add(packVoxelPlaneCell(x, y));
          break;
        case "up":
          getOrCreatePlane(planes, d.face, y + 1).cells.add(packVoxelPlaneCell(x, z));
          break;
        case "down":
          getOrCreatePlane(planes, d.face, y).cells.add(packVoxelPlaneCell(x, z));
          break;
      }
    }

    if ((i & (PROGRESS_EVERY - 1)) === 0) {
      yield meshProgress(i, Math.max(1, prepared.waterCount), "Meshing water");
    }
  }

  let processedPlanes = 0;
  const totalPlanes = Math.max(1, planes.size);
  for (const plane of planes.values()) {
    appendMergedPlaneFaces(bucket, plane.face, plane.plane, plane.cells, prepared);
    processedPlanes += 1;
    if ((processedPlanes & 31) === 0) {
      yield meshProgress(processedPlanes, totalPlanes, "Meshing water");
    }
  }

  return bucket;
}

export function* buildMeshPayloadSteps(
  blocks: PackedVoxelBlocks,
  allowedBlockIds: string[],
  blockLimit?: number,
  worldRegion?: WorldRegionMeshOptions,
): MeshSteps<VoxelMeshPayload> {
  if (worldRegion) return buildCompactMeshPayload(blocks, allowedBlockIds, worldRegion);
  return yield* meshSteps(blocks, allowedBlockIds, blockLimit, null);
}

function* buildMeshPayloadFromFactsSteps(
  facts: VoxelMeshFacts,
  allowedBlockIds: string[],
): MeshSteps<VoxelMeshPayload> {
  const allowed = new Set(allowedBlockIds);
  if (facts.blocks.typeNames.some((type) => !allowed.has(type))) {
    return yield* buildMeshPayloadSteps(facts.blocks, allowedBlockIds);
  }
  return yield* meshSteps(facts.blocks, allowedBlockIds, undefined, facts);
}

function* meshSteps(
  blocks: PackedVoxelBlocks,
  allowedBlockIds: string[],
  blockLimit: number | undefined,
  facts: VoxelMeshFacts | null,
): MeshSteps<VoxelMeshPayload> {
  const prepared = yield* prepareMeshData(blocks, allowedBlockIds, blockLimit, facts?.visibilityMasks);
  const faceTable = buildFaceTable(prepared.typeNames, prepared.allowed);
  const opaque = makeBucket();
  const cutout = makeBucket();
  const transparent = makeBucket();
  const emissive = makeBucket();
  const bucketList: [MeshBucket, MeshBucket, MeshBucket, MeshBucket] = [
    opaque,
    cutout,
    transparent,
    emissive,
  ];
  const neighborhoodCache: NeighborhoodCache = {
    table: prepared.table,
    materialOccluding: prepared.materialOccluding,
    x: 0,
    y: 0,
    z: 0,
    knownMask: 0,
    occludingMask: 0,
  };
  const factsAmbientOcclusion = facts ? { bytes: facts.ambientOcclusion, cursor: 0 } : null;
  const meshLabel = facts ? "Expanding mesh facts" : "Meshing blocks";

  for (let i = 0; i < prepared.nonWaterCount; i += 1) {
    const blockIdx = prepared.nonWaterBlockIndices[i];
    appendStandardFaces(blockIdx, prepared, faceTable, bucketList, neighborhoodCache, factsAmbientOcclusion);
    if ((i & (PROGRESS_EVERY - 1)) === 0) {
      yield meshProgress(i, Math.max(1, prepared.nonWaterCount), meshLabel);
    }
  }
  if (factsAmbientOcclusion && factsAmbientOcclusion.cursor !== factsAmbientOcclusion.bytes.length) {
    throw new Error("Mesh facts ambient occlusion data has trailing bytes");
  }

  const water = yield* buildWaterSurfaceBucket(prepared);
  yield meshProgress(prepared.filteredBlockCount, Math.max(1, prepared.filteredBlockCount), "Finalizing geometry");

  return {
    opaque: serializeBucket(opaque),
    cutout: serializeBucket(cutout),
    transparent: serializeBucket(transparent),
    water: serializeBucket(water),
    emissive: serializeBucket(emissive),
    bounds: serializeBounds(prepared),
    filteredBlockCount: prepared.filteredBlockCount,
  };
}

export function drainMeshSteps<T>(steps: MeshSteps<T>, onProgress?: (progress: BuildProgress) => void): T {
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    onProgress?.(step.value);
  }
}

export function buildMeshPayload(
  blocks: PackedVoxelBlocks,
  allowedBlockIds: string[],
  blockLimit?: number,
  worldRegion?: WorldRegionMeshOptions,
): VoxelMeshPayload {
  return drainMeshSteps(buildMeshPayloadSteps(blocks, allowedBlockIds, blockLimit, worldRegion));
}

export function buildMeshPayloadFromFacts(
  facts: VoxelMeshFacts,
  allowedBlockIds: string[],
): VoxelMeshPayload {
  return drainMeshSteps(buildMeshPayloadFromFactsSteps(facts, allowedBlockIds));
}

function collectTransferables(payload: VoxelMeshPayload): Transferable[] {
  const transferables: Transferable[] = [];
  for (const bucket of [
    payload.opaque,
    payload.cutout,
    payload.transparent,
    payload.water,
    payload.emissive,
  ]) {
    if (!bucket) continue;
    transferables.push(
      bucket.positions.buffer,
      bucket.normals.buffer,
      bucket.uvs.buffer,
      bucket.colors.buffer,
      bucket.indices.buffer,
    );
  }
  for (const quads of Object.values(payload.worldQuads ?? {})) {
    if (quads instanceof Uint32Array) transferables.push(quads.buffer);
  }
  const depth = payload.worldQuads?.transparentDepth;
  if (depth?.quads) transferables.push(depth.quads.buffer);
  for (const page of [...payload.worldQuads?.surfaces ?? [], ...depth?.surfaces ?? []]) {
    transferables.push(page.quads.buffer, page.texels.buffer);
  }
  return transferables;
}

// the main thread imports this module for the mesher, so only a worker listens
if ("WorkerGlobalScope" in globalThis) {
  const workerScope = globalThis as unknown as {
    postMessage(message: MeshWorkerResponse, transfer?: Transferable[]): void;
    onmessage: ((event: MessageEvent<MeshWorkerRequest>) => void) | null;
  };
  const postProgress = (progress: BuildProgress) => workerScope.postMessage({ type: "progress", progress });
  workerScope.onmessage = (event: MessageEvent<MeshWorkerRequest>) => {
    const message = event.data;
    if (!message) return;

    try {
      const steps = message.type === "mesh-facts"
        ? buildMeshPayloadFromFactsSteps(message.facts, message.allowedBlockIds)
        : buildMeshPayloadSteps(
            message.blocks,
            message.allowedBlockIds,
            message.blockLimit,
            message.worldRegion,
          );
      const payload = drainMeshSteps(steps, postProgress);
      workerScope.postMessage({ type: "complete", payload }, collectTransferables(payload));
    } catch (err) {
      workerScope.postMessage({
        type: "error",
        message: err instanceof Error ? err.message : "Mesh worker failed",
      });
    }
  };
}
