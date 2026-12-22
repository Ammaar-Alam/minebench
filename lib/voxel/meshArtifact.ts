import type { SerializedBuildBounds, VoxelMeshPayload } from "./mesh";
import { WORLD_QUAD_BUCKET_NAMES, WORLD_QUAD_WORDS, worldQuadHeight, worldQuadWidth, type WorldQuadPayload } from "./worldQuadData";
import type { WorldSurfaceTilePage } from "./worldSurfaceTiles";

// a mesh payload split into byte planes so gzip sees like values together

const MAGIC = 0x4d425133; // MBQ3
const HEADER_BYTES = 8;
const PAGE_WIDTH = 2048;

type Metadata = {
  bounds: SerializedBuildBounds;
  anchor: [number, number, number];
  filteredBlockCount: number;
  surfaces: number;
  depth: boolean;
  textures: number[];
  columns: number[];
};

const rowHeader = (row: number, width: number) => ((row * width) << 16) | (2 ** width - 1);

function transpose(words: Uint32Array | null | undefined, stride: number): Uint32Array {
  const source = words ?? new Uint32Array();
  const result = new Uint32Array(source.length);
  let at = 0;
  for (let start = 0; start < stride; start += 1) {
    for (let index = start; index < source.length; index += stride) result[at++] = source[index]!;
  }
  return result;
}

function packPage(page: WorldSurfaceTilePage, textureIds: Map<number, number>): Uint32Array[] {
  const count = page.quads.length / WORLD_QUAD_WORDS;
  const positions = new Uint32Array(count);
  const sizes = new Uint32Array(count);
  const cells: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const at = index * WORLD_QUAD_WORDS;
    positions[index] = page.quads[at]! - (page.quads[at - WORLD_QUAD_WORDS] ?? 0);
    const size = (sizes[index] = page.quads[at + 1]!);
    const start = page.quads[at + 2]!;
    const width = worldQuadWidth(size);
    const height = worldQuadHeight(size);
    for (let row = 0; row < height; row += 1) {
      if (page.texels[start + row] !== rowHeader(row, width)) throw new Error("Mesh artifact surfaces must be solid");
    }
    for (let cell = start + height; cell < start + height + width * height; cell += 1) {
      const texel = page.texels[cell]!;
      const texture = texel & 0x3fffff;
      if (!textureIds.has(texture)) textureIds.set(texture, textureIds.size);
      cells.push(textureIds.get(texture)! | ((texel >>> 22) << 16));
    }
  }
  return [positions, sizes, Uint32Array.from(cells)];
}

function unpackPage(positions: Uint32Array, sizes: Uint32Array, cells: Uint32Array, textures: number[]): WorldSurfaceTilePage {
  const quads = new Uint32Array(positions.length * WORLD_QUAD_WORDS);
  const rows = sizes.reduce((total, size) => total + worldQuadHeight(size), 0);
  const height = Math.ceil((rows + cells.length) / PAGE_WIDTH);
  const texels = new Uint32Array(PAGE_WIDTH * height);
  let position = 0;
  let used = 0;
  let cell = 0;
  sizes.forEach((size, index) => {
    position = (position + positions[index]!) >>> 0;
    const at = index * WORLD_QUAD_WORDS;
    quads[at] = position;
    quads[at + 1] = size;
    quads[at + 2] = used;
    const width = worldQuadWidth(size);
    const quadRows = worldQuadHeight(size);
    for (let row = 0; row < quadRows; row += 1) texels[used++] = rowHeader(row, width);
    for (const end = cell + width * quadRows; cell < end; cell += 1) {
      texels[used++] = textures[cells[cell]! & 0xffff]! | ((cells[cell]! >>> 16) << 22);
    }
  });
  return { quads, texels, width: PAGE_WIDTH, height };
}

export function encodeMeshArtifact({ worldQuads, bounds, filteredBlockCount }: VoxelMeshPayload): Uint8Array {
  if (!worldQuads) throw new Error("Mesh artifacts need merged quads");
  const { anchor, surfaces = [], transparentDepth: depth } = worldQuads;
  const textureIds = new Map<number, number>();
  const columns = [
    ...[...WORLD_QUAD_BUCKET_NAMES.map((name) => worldQuads[name]), depth?.quads].map((quads) => transpose(quads, WORLD_QUAD_WORDS)),
    ...[...surfaces, ...(depth?.surfaces ?? [])].flatMap((page) => packPage(page, textureIds)),
  ];
  const metadata: Metadata = {
    bounds,
    anchor,
    filteredBlockCount,
    surfaces: surfaces.length,
    depth: Boolean(depth),
    textures: [...textureIds.keys()],
    columns: columns.map((column) => column.length),
  };
  const header = new TextEncoder().encode(JSON.stringify(metadata));
  let at = HEADER_BYTES + header.length;
  const bytes = new Uint8Array(at + columns.reduce((total, column) => total + column.byteLength, 0));
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC);
  view.setUint32(4, header.length);
  bytes.set(header, HEADER_BYTES);
  for (const column of columns) {
    for (let shift = 0; shift < 32; shift += 8) {
      for (let index = 0; index < column.length; index += 1) bytes[at++] = column[index]! >>> shift;
    }
  }
  return bytes;
}

export function isMeshArtifact(bytes: Uint8Array): boolean {
  return bytes.length >= HEADER_BYTES && new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) === MAGIC;
}

export function decodeMeshArtifact(bytes: Uint8Array): VoxelMeshPayload {
  if (!isMeshArtifact(bytes)) throw new Error("Unsupported mesh artifact");
  let at = HEADER_BYTES + new DataView(bytes.buffer, bytes.byteOffset).getUint32(4);
  const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_BYTES, at))) as Metadata;
  if (metadata.columns.reduce((total, length) => total + length * 4, at) !== bytes.length) {
    throw new Error("Mesh artifact is truncated");
  }
  const columns = metadata.columns.map((length) => {
    const column = new Uint32Array(length);
    for (let index = 0; index < length; index += 1, at += 1) {
      column[index] = bytes[at]! | (bytes[at + length]! << 8) | (bytes[at + length * 2]! << 16) | (bytes[at + length * 3]! << 24);
    }
    at += length * 3;
    return column;
  });
  const quads = columns
    .splice(0, WORLD_QUAD_BUCKET_NAMES.length + 1)
    .map((column) => (column.length > 0 ? transpose(column, column.length / WORLD_QUAD_WORDS) : null));
  const pages: WorldSurfaceTilePage[] = [];
  for (let index = 0; index < columns.length; index += 3) {
    pages.push(unpackPage(columns[index]!, columns[index + 1]!, columns[index + 2]!, metadata.textures));
  }
  const surfaces = pages.splice(0, metadata.surfaces);
  const worldQuads = {
    anchor: metadata.anchor,
    ...Object.fromEntries(WORLD_QUAD_BUCKET_NAMES.map((name, index) => [name, quads[index]])),
    ...(surfaces.length > 0 ? { surfaces } : {}),
    ...(metadata.depth ? { transparentDepth: { quads: quads[WORLD_QUAD_BUCKET_NAMES.length], surfaces: pages } } : {}),
  } as WorldQuadPayload;
  const { bounds, filteredBlockCount } = metadata;
  return { opaque: null, cutout: null, transparent: null, water: null, emissive: null, bounds, filteredBlockCount, worldQuads };
}
