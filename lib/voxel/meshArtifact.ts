import type { SerializedBuildBounds, VoxelMeshPayload } from "./mesh";
import { WORLD_QUAD_WORDS, type WorldQuadPayload } from "./worldQuadData";
import type { WorldSurfaceTilePage } from "./worldSurfaceTiles";

// The same quads and surface cells a mesh payload holds, split into byte planes
// so gzip sees like values together. Offsets and row headers are rebuilt on read
// because every surface rectangle is solid.

const MAGIC = 0x4d425133; // MBQ3
const HEADER_BYTES = 8;
const PAGE_WIDTH = 2048;
const BUCKETS = ["opaque", "cutout", "transparent", "water", "emissive"] as const;

type QuadSet = { quads: number; pages: { quads: number; cells: number }[] };
type Metadata = {
  bounds: SerializedBuildBounds;
  anchor: [number, number, number];
  filteredBlockCount: number;
  buckets: Record<(typeof BUCKETS)[number], number>;
  surfaces: QuadSet["pages"];
  depth: QuadSet | null;
  // atlas origin and tint pairs
  textures: number[];
};

function fail(message: string): never {
  throw new Error(`Invalid mesh artifact: ${message}`);
}

function countCells(page: WorldSurfaceTilePage): number {
  let cells = 0;
  for (let offset = 0; offset < page.quads.length; offset += WORLD_QUAD_WORDS) {
    cells += (page.quads[offset + 1]! & 1023) * ((page.quads[offset + 1]! >>> 10) & 1023);
  }
  return cells;
}

const quadBytes = (quads: number) => quads * WORLD_QUAD_WORDS * 4;
const pageBytes = (page: { quads: number; cells: number }) => page.quads * 6 + page.cells * 4;

function bodyLength(metadata: Metadata): number {
  let bytes = 0;
  for (const name of BUCKETS) bytes += quadBytes(metadata.buckets[name]);
  if (metadata.depth) bytes += quadBytes(metadata.depth.quads);
  for (const page of [...metadata.surfaces, ...(metadata.depth?.pages ?? [])]) bytes += pageBytes(page);
  return bytes;
}

export function encodeMeshArtifact(payload: VoxelMeshPayload): Uint8Array {
  const { worldQuads } = payload;
  if (!worldQuads) fail("quads are missing");
  const textureIds = new Map<number, number>();
  const describe = (pages: readonly WorldSurfaceTilePage[]) =>
    pages.map((page) => ({ quads: page.quads.length / WORLD_QUAD_WORDS, cells: countCells(page) }));
  const metadata: Metadata = {
    bounds: payload.bounds,
    anchor: worldQuads.anchor,
    filteredBlockCount: payload.filteredBlockCount,
    buckets: Object.fromEntries(
      BUCKETS.map((name) => [name, (worldQuads[name]?.length ?? 0) / WORLD_QUAD_WORDS]),
    ) as Metadata["buckets"],
    surfaces: describe(worldQuads.surfaces ?? []),
    depth: worldQuads.transparentDepth
      ? {
          quads: (worldQuads.transparentDepth.quads?.length ?? 0) / WORLD_QUAD_WORDS,
          pages: describe(worldQuads.transparentDepth.surfaces),
        }
      : null,
    textures: [],
  };
  const body = new Uint8Array(bodyLength(metadata));
  let at = 0;

  const writeQuads = (words: Uint32Array | null | undefined) => {
    if (!words) return;
    const count = words.length / WORLD_QUAD_WORDS;
    for (let index = 0; index < count; index += 1) {
      for (let word = 0; word < WORLD_QUAD_WORDS; word += 1) {
        const value = words[index * WORLD_QUAD_WORDS + word]!;
        for (let byte = 0; byte < 4; byte += 1) {
          body[at + (word * 4 + byte) * count + index] = value >>> (byte * 8);
        }
      }
    }
    at += quadBytes(count);
  };
  const writePage = (page: WorldSurfaceTilePage, size: { quads: number; cells: number }) => {
    const { quads, cells } = size;
    const cellsAt = at + quads * 6;
    let cell = 0;
    let previous = 0;
    for (let index = 0; index < quads; index += 1) {
      const position = page.quads[index * WORLD_QUAD_WORDS]!;
      const dimensions = page.quads[index * WORLD_QUAD_WORDS + 1]!;
      const start = page.quads[index * WORLD_QUAD_WORDS + 2]!;
      const width = dimensions & 1023;
      const height = (dimensions >>> 10) & 1023;
      const delta = position - previous;
      previous = position;
      for (let byte = 0; byte < 4; byte += 1) body[at + byte * quads + index] = delta >>> (byte * 8);
      body[at + 4 * quads + index] = (width - 1) | ((height - 1) << 4);
      body[at + 5 * quads + index] = dimensions >>> 20;
      for (let row = 0; row < height; row += 1) {
        if (page.texels[start + row] !== rowHeader(row, width)) fail("surface rectangles must be solid");
      }
      for (let offset = 0; offset < width * height; offset += 1, cell += 1) {
        const texel = page.texels[start + height + offset]!;
        const texture = texel & 0x3fffff;
        let id = textureIds.get(texture);
        if (id === undefined) {
          id = textureIds.size;
          textureIds.set(texture, id);
        }
        body[cellsAt + cell] = id;
        body[cellsAt + cells + cell] = id >>> 8;
        body[cellsAt + cells * 2 + cell] = texel >>> 22;
        body[cellsAt + cells * 3 + cell] = texel >>> 30;
      }
    }
    at += pageBytes(size);
  };

  for (const name of BUCKETS) writeQuads(worldQuads[name]);
  metadata.surfaces.forEach((size, index) => writePage(worldQuads.surfaces![index]!, size));
  writeQuads(worldQuads.transparentDepth?.quads);
  metadata.depth?.pages.forEach((size, index) => writePage(worldQuads.transparentDepth!.surfaces[index]!, size));
  if (textureIds.size > 65_536) fail("too many textures");
  metadata.textures = Array.from(textureIds.keys());

  const header = new TextEncoder().encode(JSON.stringify(metadata));
  const bytes = new Uint8Array(HEADER_BYTES + header.byteLength + body.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, false);
  view.setUint32(4, header.byteLength, false);
  bytes.set(header, HEADER_BYTES);
  bytes.set(body, HEADER_BYTES + header.byteLength);
  return bytes;
}

function rowHeader(row: number, width: number): number {
  return ((row * width) << 16) | (2 ** width - 1);
}

export function isMeshArtifact(bytes: Uint8Array): boolean {
  return bytes.byteLength >= HEADER_BYTES &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false) === MAGIC;
}

export function decodeMeshArtifact(bytes: Uint8Array): VoxelMeshPayload {
  if (!isMeshArtifact(bytes)) fail("magic is unsupported");
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, false);
  let at = HEADER_BYTES + headerLength;
  if (at > bytes.byteLength) fail("header is truncated");
  const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_BYTES, at))) as Metadata;
  if (bodyLength(metadata) !== bytes.byteLength - at) fail("body length mismatch");
  const textures = Uint32Array.from(metadata.textures);

  const readQuads = (count: number): Uint32Array | null => {
    if (count === 0) return null;
    const words = new Uint32Array(count * WORLD_QUAD_WORDS);
    for (let word = 0; word < WORLD_QUAD_WORDS; word += 1) {
      const plane = at + word * 4 * count;
      for (let index = 0; index < count; index += 1) {
        words[index * WORLD_QUAD_WORDS + word] =
          bytes[plane + index]! |
          (bytes[plane + count + index]! << 8) |
          (bytes[plane + count * 2 + index]! << 16) |
          (bytes[plane + count * 3 + index]! << 24);
      }
    }
    at += quadBytes(count);
    return words;
  };
  const readPage = (size: { quads: number; cells: number }): WorldSurfaceTilePage => {
    const { quads: count, cells } = size;
    const quads = new Uint32Array(count * WORLD_QUAD_WORDS);
    let texelCount = cells;
    for (let index = 0; index < count; index += 1) texelCount += (bytes[at + 4 * count + index]! >>> 4) + 1;
    const height = Math.ceil(texelCount / PAGE_WIDTH);
    if (height > PAGE_WIDTH) fail("surface page is too large");
    const texels = new Uint32Array(PAGE_WIDTH * height);
    const cellsAt = at + count * 6;
    let position = 0;
    let used = 0;
    let cell = 0;
    for (let index = 0; index < count; index += 1) {
      position +=
        bytes[at + index]! |
        (bytes[at + count + index]! << 8) |
        (bytes[at + count * 2 + index]! << 16) |
        (bytes[at + count * 3 + index]! << 24);
      const packed = bytes[at + count * 4 + index]!;
      const width = (packed & 15) + 1;
      const rows = (packed >>> 4) + 1;
      quads[index * WORLD_QUAD_WORDS] = position;
      quads[index * WORLD_QUAD_WORDS + 1] = width | (rows << 10) | (bytes[at + count * 5 + index]! << 20);
      quads[index * WORLD_QUAD_WORDS + 2] = used;
      for (let row = 0; row < rows; row += 1) texels[used + row] = rowHeader(row, width);
      used += rows;
      for (const end = cell + width * rows; cell < end; cell += 1, used += 1) {
        texels[used] =
          textures[bytes[cellsAt + cell]! | (bytes[cellsAt + cells + cell]! << 8)]! |
          (bytes[cellsAt + cells * 2 + cell]! << 22) |
          (bytes[cellsAt + cells * 3 + cell]! << 30);
      }
    }
    if (cell !== cells) fail("surface cell count mismatch");
    at += pageBytes(size);
    return { quads, texels, width: PAGE_WIDTH, height };
  };

  const worldQuads = { anchor: metadata.anchor } as WorldQuadPayload;
  for (const name of BUCKETS) worldQuads[name] = readQuads(metadata.buckets[name]);
  if (metadata.surfaces.length > 0) worldQuads.surfaces = metadata.surfaces.map(readPage);
  if (metadata.depth) {
    worldQuads.transparentDepth = {
      quads: readQuads(metadata.depth.quads),
      surfaces: metadata.depth.pages.map(readPage),
    };
  }
  return {
    opaque: null,
    cutout: null,
    transparent: null,
    water: null,
    emissive: null,
    bounds: metadata.bounds,
    filteredBlockCount: metadata.filteredBlockCount,
    worldQuads,
  };
}
