import { ATLAS, hasAtlasKey } from "@/lib/blocks/atlas";
import { hasCornerShading } from "@/lib/blocks/registry";
import { getTextureKey } from "@/lib/blocks/textures";
import {
  computePackedFaceAO,
  computeVisibleFaceMask,
  DIRS,
  SpatialBlockTable,
  type Direction,
  type SpatialBlockLookup,
} from "@/lib/voxel/ambientOcclusion";
import type { SerializedBuildBounds, VoxelMeshFacts, VoxelMeshPayload, WorldQuadPayload } from "@/lib/voxel/meshTypes";
import type { PackedVoxelBlocks } from "@/lib/voxel/packedBlocks";
import { isVoxelOccluder } from "@/lib/voxel/renderVisibility";
import type { VoxelPoint } from "@/lib/voxel/types";
import {
  appendWorldQuad,
  createWorldQuadBucket,
  meshFrame,
  packWorldQuadPosition,
  packWorldQuadSize,
  serializeWorldQuadBucket,
  WORLD_QUAD_FIELD_MAX,
  WORLD_QUAD_LIGHT_SHIFT,
  WORLD_QUAD_SIDES,
  worldQuadAtlasWord,
  worldQuadBucketFor,
  worldQuadFlipDiagonal,
  worldQuadTintIndex,
  type WorldQuadBucket,
  type WorldQuadBucketName,
  type WorldQuadTintIndex,
} from "@/lib/voxel/worldQuadData";

export type WorldRegionMeshOptions = {
  size: VoxelPoint;
  halo?: PackedVoxelBlocks;
  // visible faces and shading worked out ahead, for these same blocks
  facts?: VoxelMeshFacts;
  // draws water, glass and leaves as if hidden blocks were already removed, for whole builds only
  hiddenBlockWalls?: boolean;
  // visible faces, neighbors and lamp light, for callers that already hold every cell
  cells?: { visibilityMasks: Uint8Array; table: SpatialBlockLookup & { light(x: number, y: number, z: number): number } };
};

type Axis = "x" | "y" | "z";
type BucketName = WorldQuadBucketName;

type PreparedWorldRegionMesh = {
  blocks: PackedVoxelBlocks;
  allowed: Set<string>;
  materialOccluding: Uint8Array;
  paletteTypeIds: Uint16Array;
  table: SpatialBlockLookup | null;
  visibleFaceMasks: Uint8Array;
  filteredBlockCount: number;
  anchor: [number, number, number];
  bounds: SerializedBuildBounds;
};

type FacePlane = {
  directionIndex: number;
  plane: number;
  bucket: BucketName;
  tintIndex: WorldQuadTintIndex;
  atlasWord: number;
  packedAoByte: number;
  flipDiagonal: 0 | 1;
  light: number;
  cells: number[];
};

type CoordIndex = 0 | 1 | 2;

type FaceMetadata = {
  direction: Direction;
  directionIndex: number;
  bucket: BucketName;
  atlasWord: number | null;
  tintIndex: WorldQuadTintIndex;
  planeAxis: CoordIndex;
  planeOffset: 0 | 1;
  uAxis: CoordIndex;
  vAxis: CoordIndex;
  dimensionWidth: number;
};

type TypeMetadata = {
  shaded: boolean;
  faces: FaceMetadata[];
};

type WorldQuadBuckets = Record<BucketName, WorldQuadBucket>;

const INVALID_TYPE = 0xffff;
const DENSE_LOOKUP_MAX_BYTES = 96 * 1024 * 1024;

type WorldRegionBlockTable = SpatialBlockLookup & {
  set(x: number, y: number, z: number, typeId: number): void;
};

class DenseWorldRegionBlockTable implements WorldRegionBlockTable {
  private readonly width: number;
  private readonly height: number;
  private readonly depth: number;
  private readonly values: Uint8Array | Uint16Array;

  constructor(size: VoxelPoint, bytesPerCell: 1 | 2) {
    this.width = size.x + 2;
    this.height = size.y + 2;
    this.depth = size.z + 2;
    const cells = this.width * this.height * this.depth;
    this.values = bytesPerCell === 1 ? new Uint8Array(cells) : new Uint16Array(cells);
  }

  set(x: number, y: number, z: number, typeId: number): void {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height || z < 0 || z >= this.depth) return;
    this.values[(x * this.height + y) * this.depth + z] = typeId + 1;
  }

  get(x: number, y: number, z: number): number {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height || z < 0 || z >= this.depth) return -1;
    const value = this.values[(x * this.height + y) * this.depth + z]!;
    return value === 0 ? -1 : value - 1;
  }
}

class PackedWorldRegionBlockTable implements WorldRegionBlockTable {
  private readonly width: number;
  private readonly height: number;
  private readonly depth: number;
  private readonly values: Uint8Array;

  constructor(size: VoxelPoint, private readonly typeCodes: Uint8Array, private readonly typeIds: readonly number[]) {
    this.width = size.x + 2;
    this.height = size.y + 2;
    this.depth = size.z + 2;
    this.values = new Uint8Array(Math.ceil(this.width * this.height * this.depth / 2));
  }

  set(x: number, y: number, z: number, typeId: number): void {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height || z < 0 || z >= this.depth) return;
    const index = (x * this.height + y) * this.depth + z;
    const shift = (index & 1) * 4;
    this.values[index >>> 1] = (this.values[index >>> 1]! & ~(15 << shift)) | (this.typeCodes[typeId]! << shift);
  }

  get(x: number, y: number, z: number): number {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height || z < 0 || z >= this.depth) return -1;
    const index = (x * this.height + y) * this.depth + z;
    return this.typeIds[(this.values[index >>> 1]! >>> ((index & 1) * 4)) & 15]!;
  }
}

export function createWorldRegionBlockTable(
  size: VoxelPoint,
  materialOccluding: Uint8Array,
  capacity: number,
  sourceTypeIds: Uint16Array,
  haloTypeIds: Uint16Array | null = null,
): WorldRegionBlockTable {
  const paletteSize = materialOccluding.length;
  const bytesPerCell = paletteSize <= 0xff ? 1 : paletteSize <= 0xffff ? 2 : null;
  const cells = (size.x + 2) * (size.y + 2) * (size.z + 2);
  // ponytail: fixed dense lookup cap fallback sparse if mixed batches exceed it
  if (bytesPerCell && Number.isSafeInteger(cells) && cells * bytesPerCell <= DENSE_LOOKUP_MAX_BYTES) {
    return new DenseWorldRegionBlockTable(size, bytesPerCell);
  }
  const packedBytes = Math.ceil(cells / 2);
  if (Number.isSafeInteger(cells) && packedBytes <= DENSE_LOOKUP_MAX_BYTES && packedBytes <= capacity * 6) {
    const typeCodes = new Uint8Array(paletteSize);
    const typeIds = [-1];
    let opaqueCode = 0;
    // opaque neighbors share one code while source blocks retain face materials
    for (const group of [sourceTypeIds, haloTypeIds]) {
      if (!group) continue;
      for (const typeId of group) {
        if (typeId >= paletteSize || typeCodes[typeId]) continue;
        if (materialOccluding[typeId] && opaqueCode) typeCodes[typeId] = opaqueCode;
        else {
          if (typeIds.length === 16) return new SpatialBlockTable(capacity);
          typeCodes[typeId] = typeIds.length;
          if (materialOccluding[typeId]) opaqueCode = typeIds.length;
          typeIds.push(typeId);
        }
      }
    }
    return new PackedWorldRegionBlockTable(size, typeCodes, typeIds);
  }
  return new SpatialBlockTable(capacity);
}

function assertRegionSize(size: VoxelPoint): void {
  for (const axis of ["x", "y", "z"] as const) {
    if (!Number.isInteger(size[axis]) || size[axis] < 1) {
      throw new Error("World region mesh size must use positive integer dimensions");
    }
    if (size[axis] > WORLD_QUAD_FIELD_MAX) {
      throw new Error("World region mesh dimensions must fit compact quad fields");
    }
  }
}

function assertPackedPrefix(packed: PackedVoxelBlocks, label: string): void {
  if (
    !Number.isInteger(packed.count) || packed.count < 0 ||
    packed.count > packed.typeIds.length || packed.count * 3 > packed.positions.length
  ) {
    throw new Error(`${label} block count is invalid`);
  }
}

function isInsideTarget(size: VoxelPoint, x: number, y: number, z: number): boolean {
  return x >= 0 && x < size.x && y >= 0 && y < size.y && z >= 0 && z < size.z;
}

function assertTargetCoord(size: VoxelPoint, x: number, y: number, z: number): void {
  if (!isInsideTarget(size, x, y, z)) {
    throw new Error("World region mesh block is outside region bounds");
  }
}

function isInsideHalo(size: VoxelPoint, x: number, y: number, z: number): boolean {
  return x >= -1 && x <= size.x && y >= -1 && y <= size.y && z >= -1 && z <= size.z;
}

function mapTypeIds(typeNames: readonly string[], allowedBlockIds: readonly string[]): Uint16Array {
  const typeIds = new Uint16Array(typeNames.length);
  typeIds.fill(INVALID_TYPE);
  const paletteIds = new Map<string, number>();
  for (let index = 0; index < allowedBlockIds.length; index += 1) {
    paletteIds.set(allowedBlockIds[index]!, index);
  }
  for (let index = 0; index < typeNames.length; index += 1) {
    const mapped = paletteIds.get(typeNames[index]!);
    if (mapped !== undefined) typeIds[index] = mapped;
  }
  return typeIds;
}

function tableCoordinate(value: number): number {
  return value + 1;
}

function axisIndex(axis: Axis): CoordIndex {
  if (axis === "x") return 0;
  if (axis === "y") return 1;
  return 2;
}

function coordinate(axis: CoordIndex, x: number, y: number, z: number): number {
  if (axis === 0) return x;
  if (axis === 1) return y;
  return z;
}

function faceAxes(directionIndex: number, bucket: BucketName): { u: Axis; v: Axis } {
  const { axis, u, v } = WORLD_QUAD_SIDES[directionIndex]!;
  return bucket === "water" && axis === 0 ? { u: v, v: u } : { u, v };
}

function faceDimensions(directionIndex: number, size: VoxelPoint, bucket: BucketName): { width: number; height: number } {
  const axes = faceAxes(directionIndex, bucket);
  return { width: size[axes.u], height: size[axes.v] };
}

function atlasWordFor(textureKey: string, bucket: BucketName): number | null {
  if (bucket === "water") return 0;
  if (!hasAtlasKey(textureKey)) return null;
  const atlasWord = worldQuadAtlasWord(ATLAS.keys[textureKey]);
  if (atlasWord === null) throw new Error("World region mesh atlas coordinates exceed compact quad fields");
  return atlasWord;
}

function buildTypeMetadata(typeNames: readonly string[], allowed: ReadonlySet<string>, size: VoxelPoint): Array<TypeMetadata | null> {
  return typeNames.map((type) => {
    if (!allowed.has(type)) return null;
    const bucket = worldQuadBucketFor(type);
    return {
      shaded: hasCornerShading(type),
      faces: DIRS.map((direction, directionIndex) => {
        const textureKey = getTextureKey(type, direction.face);
        const axes = faceAxes(directionIndex, bucket);
        const dimensions = faceDimensions(directionIndex, size, bucket);
        const side = WORLD_QUAD_SIDES[directionIndex]!;
        const tintIndex = worldQuadTintIndex(type, direction.face);
        return {
          direction,
          directionIndex,
          bucket,
          atlasWord: atlasWordFor(textureKey, bucket),
          tintIndex,
          planeAxis: side.axis,
          planeOffset: side.positive ? 1 : 0,
          uAxis: axisIndex(axes.u),
          vAxis: axisIndex(axes.v),
          dimensionWidth: dimensions.width,
        };
      }),
    };
  });
}

function assertQuadField(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > WORLD_QUAD_FIELD_MAX) {
    throw new Error(`World region mesh ${name} exceeds compact quad fields`);
  }
}

function assertQuadSpan(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > WORLD_QUAD_FIELD_MAX) {
    throw new Error(`World region mesh ${name} exceeds compact quad fields`);
  }
}

function appendFaceRect(
  buckets: WorldQuadBuckets,
  plane: FacePlane,
  u: number,
  v: number,
  width: number,
  height: number,
) {
  assertQuadField("plane", plane.plane);
  assertQuadField("u", u);
  assertQuadField("v", v);
  assertQuadSpan("width", width);
  assertQuadSpan("height", height);

  appendWorldQuad(
    buckets[plane.bucket],
    packWorldQuadPosition(plane.plane, u, v),
    packWorldQuadSize(width, height, plane.directionIndex),
    plane.atlasWord,
    (plane.tintIndex | (plane.packedAoByte << 2) | (plane.flipDiagonal << 10) | (plane.light << WORLD_QUAD_LIGHT_SHIFT)) >>> 0,
  );
}

function faceKey(
  plane: number,
  typeId: number,
  directionIndex: number,
  packedAoByte: number,
  light: number,
): number | null {
  if (packedAoByte !== (packedAoByte & 3) * 85) return null;
  return (((typeId * DIRS.length + directionIndex) * (WORLD_QUAD_FIELD_MAX + 1) + plane) * 256 + packedAoByte) * 16 + light;
}

// covers cells, listed row by row, with rectangles
// the mask holds at least width x height cells and is left empty for the next one
export function forEachMergedRect(
  cells: ArrayLike<number> & Iterable<number>,
  width: number,
  height: number,
  mask: Uint8Array,
  visit: (u: number, v: number, width: number, height: number) => void,
) {
  for (const cell of cells) mask[cell] = 1;

  for (const cell of cells) {
    if (mask[cell] === 0) continue;
    const u = cell % width;
    const v = (cell - u) / width;

    let rectWidth = 1;
    while (u + rectWidth < width && mask[cell + rectWidth] === 1) rectWidth += 1;

    let rectHeight = 1;
    outer: while (v + rectHeight < height) {
      for (let x = 0; x < rectWidth; x += 1) {
        if (mask[cell + rectHeight * width + x] === 0) break outer;
      }
      rectHeight += 1;
    }

    for (let dy = 0; dy < rectHeight; dy += 1) {
      mask.fill(0, cell + dy * width, cell + dy * width + rectWidth);
    }

    visit(u, v, rectWidth, rectHeight);
  }
}

function hiddenNeighborMask(
  x: number,
  y: number,
  z: number,
  typeId: number,
  table: SpatialBlockLookup,
  materialOccluding: Uint8Array,
): number {
  let mask = 0;
  for (let index = 0; index < DIRS.length; index += 1) {
    const { dx, dy, dz } = DIRS[index]!;
    if (table.get(x + dx, y + dy, z + dz) !== typeId) continue;
    if (computeVisibleFaceMask(x + dx, y + dy, z + dz, typeId, table, materialOccluding) === 0) mask |= 1 << index;
  }
  return mask;
}

function prepareWorldRegionMesh(
  blocks: PackedVoxelBlocks,
  allowedBlockIds: string[],
  opts: WorldRegionMeshOptions,
): PreparedWorldRegionMesh {
  assertRegionSize(opts.size);
  assertPackedPrefix(blocks, "World region mesh");
  if (opts.halo) assertPackedPrefix(opts.halo, "World region mesh halo");

  const allowed = new Set(allowedBlockIds);
  const paletteTypeIds = mapTypeIds(blocks.typeNames, allowedBlockIds);
  const haloPaletteTypeIds = opts.halo ? mapTypeIds(opts.halo.typeNames, allowedBlockIds) : null;
  const materialOccluding = new Uint8Array(allowedBlockIds.length);
  for (let typeId = 0; typeId < allowedBlockIds.length; typeId += 1) {
    materialOccluding[typeId] = isVoxelOccluder(allowedBlockIds[typeId]!) ? 1 : 0;
  }

  const table = opts.facts || opts.cells
    ? null
    : createWorldRegionBlockTable(opts.size, materialOccluding, blocks.count + (opts.halo?.count ?? 0), paletteTypeIds, haloPaletteTypeIds);
  const visibleFaceMasks = (opts.facts ?? opts.cells)?.visibilityMasks ?? new Uint8Array(blocks.count);
  let filteredBlockCount = 0;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  if (table && opts.halo && haloPaletteTypeIds) {
    for (let index = 0; index < opts.halo.count; index += 1) {
      const typeId = haloPaletteTypeIds[opts.halo.typeIds[index]!] ?? INVALID_TYPE;
      if (typeId === INVALID_TYPE) continue;
      const x = opts.halo.positions[index * 3]!;
      const y = opts.halo.positions[index * 3 + 1]!;
      const z = opts.halo.positions[index * 3 + 2]!;
      if (!isInsideHalo(opts.size, x, y, z)) continue;
      table.set(tableCoordinate(x), tableCoordinate(y), tableCoordinate(z), typeId);
    }
  }

  for (let index = 0; index < blocks.count; index += 1) {
    const typeId = paletteTypeIds[blocks.typeIds[index]!] ?? INVALID_TYPE;
    if (typeId === INVALID_TYPE) continue;
    const x = blocks.positions[index * 3]!;
    const y = blocks.positions[index * 3 + 1]!;
    const z = blocks.positions[index * 3 + 2]!;
    assertTargetCoord(opts.size, x, y, z);
    table?.set(tableCoordinate(x), tableCoordinate(y), tableCoordinate(z), typeId);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }

  for (let index = 0; index < blocks.count; index += 1) {
    const typeId = paletteTypeIds[blocks.typeIds[index]!] ?? INVALID_TYPE;
    if (typeId === INVALID_TYPE) continue;
    const x = blocks.positions[index * 3]!;
    const y = blocks.positions[index * 3 + 1]!;
    const z = blocks.positions[index * 3 + 2]!;
    if (table) {
      visibleFaceMasks[index] = computeVisibleFaceMask(tableCoordinate(x), tableCoordinate(y), tableCoordinate(z), typeId, table, materialOccluding);
    }
    if (visibleFaceMasks[index] === 0) continue;
    if (table && opts.hiddenBlockWalls && !materialOccluding[typeId]) {
      visibleFaceMasks[index] |= hiddenNeighborMask(tableCoordinate(x), tableCoordinate(y), tableCoordinate(z), typeId, table, materialOccluding);
    }
    filteredBlockCount += 1;
  }

  const frame = meshFrame(minX, minY, minZ, maxX, maxY, maxZ);

  return {
    blocks,
    allowed,
    materialOccluding,
    paletteTypeIds,
    table: opts.cells?.table ?? table,
    visibleFaceMasks,
    filteredBlockCount,
    anchor: frame.anchor,
    bounds: frame.bounds,
  };
}

export function buildWorldRegionGreedyMeshPayload(
  blocks: PackedVoxelBlocks,
  allowedBlockIds: string[],
  opts: WorldRegionMeshOptions,
): VoxelMeshPayload {
  const prepared = prepareWorldRegionMesh(blocks, allowedBlockIds, opts);
  const buckets: WorldQuadBuckets = {
    opaque: createWorldQuadBucket(),
    cutout: createWorldQuadBucket(),
    transparent: createWorldQuadBucket(),
    water: createWorldQuadBucket(),
    emissive: createWorldQuadBucket(),
  };
  const planes = new Map<number, FacePlane>();
  const { blocks: packed, paletteTypeIds } = prepared;
  const typeMetadata = buildTypeMetadata(packed.typeNames, prepared.allowed, opts.size);
  const storedShading = opts.facts?.ambientOcclusion;
  let shadedFaces = 0;

  for (let index = 0; index < packed.count; index += 1) {
    const visibleFaceMask = prepared.visibleFaceMasks[index]!;
    if (visibleFaceMask === 0) continue;
    const sourceTypeId = packed.typeIds[index]!;
    const paletteTypeId = paletteTypeIds[sourceTypeId] ?? INVALID_TYPE;
    if (paletteTypeId === INVALID_TYPE) continue;
    const metadata = typeMetadata[sourceTypeId];
    if (!metadata) continue;
    const x = packed.positions[index * 3]!;
    const y = packed.positions[index * 3 + 1]!;
    const z = packed.positions[index * 3 + 2]!;

    for (const face of metadata.faces) {
      if ((visibleFaceMask & (1 << face.directionIndex)) === 0) continue;
      const direction = face.direction;
      const atlasWord = face.atlasWord;
      const shaded = metadata.shaded;
      // facts hold a byte for every shaded face, even one without a texture
      const storedAoByte = shaded ? storedShading?.[shadedFaces++] : undefined;
      if (atlasWord === null) continue;
      const packedAoByte = !shaded
        ? 255
        : storedAoByte ?? computePackedFaceAO(
            direction,
            tableCoordinate(x),
            tableCoordinate(y),
            tableCoordinate(z),
            prepared.table!,
            prepared.materialOccluding,
          );
      // glass shows how bright the room behind it is
      const front = face.bucket === "transparent" ? 0 : 1;
      const light = opts.cells?.table.light(
        tableCoordinate(x) + direction.dx * front,
        tableCoordinate(y) + direction.dy * front,
        tableCoordinate(z) + direction.dz * front,
      ) ?? 0;
      const flipDiagonal = worldQuadFlipDiagonal(face.tintIndex, packedAoByte);
      const plane = coordinate(face.planeAxis, x, y, z) + face.planeOffset;
      const u = coordinate(face.uAxis, x, y, z);
      const v = coordinate(face.vAxis, x, y, z);
      const key = faceKey(plane, paletteTypeId, face.directionIndex, packedAoByte, light);
      if (key === null) {
        appendFaceRect(
          buckets,
          {
            directionIndex: face.directionIndex,
            plane,
            bucket: face.bucket,
            tintIndex: face.tintIndex,
            atlasWord,
            packedAoByte,
            flipDiagonal,
            light,
            cells: [],
          },
          u,
          v,
          1,
          1,
        );
        continue;
      }
      let facePlaneEntry = planes.get(key);
      if (!facePlaneEntry) {
        facePlaneEntry = {
          directionIndex: face.directionIndex,
          plane,
          bucket: face.bucket,
          tintIndex: face.tintIndex,
          atlasWord,
          packedAoByte,
          flipDiagonal,
          light,
          cells: [],
        };
        planes.set(key, facePlaneEntry);
      }
      facePlaneEntry.cells.push(v * face.dimensionWidth + u);
    }
  }

  if (storedShading && shadedFaces !== storedShading.length) {
    throw new Error("Mesh facts shading does not match the visible faces");
  }
  const { x: sizeX, y: sizeY, z: sizeZ } = opts.size;
  const mask = new Uint8Array(Math.max(sizeX * sizeY, sizeX * sizeZ, sizeY * sizeZ));
  for (const plane of planes.values()) {
    const { width, height } = faceDimensions(plane.directionIndex, opts.size, plane.bucket);
    forEachMergedRect(Uint32Array.from(plane.cells).sort(), width, height, mask, (...rect) => appendFaceRect(buckets, plane, ...rect));
  }

  const worldQuads: WorldQuadPayload = {
    anchor: prepared.anchor,
    opaque: serializeWorldQuadBucket(buckets.opaque),
    cutout: serializeWorldQuadBucket(buckets.cutout),
    transparent: serializeWorldQuadBucket(buckets.transparent),
    water: serializeWorldQuadBucket(buckets.water),
    emissive: serializeWorldQuadBucket(buckets.emissive),
  };

  return {
    opaque: null,
    cutout: null,
    transparent: null,
    water: null,
    emissive: null,
    bounds: prepared.bounds,
    filteredBlockCount: prepared.filteredBlockCount,
    worldQuads,
  } as VoxelMeshPayload & { worldQuads: WorldQuadPayload };
}
