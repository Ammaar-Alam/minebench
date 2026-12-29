import { grow } from "@/lib/voxel/meshBuckets";
import type { WorldSurfaceTilePage } from "@/lib/voxel/meshTypes";
import {
  packWorldQuadPosition,
  packWorldQuadSize,
  WORLD_QUAD_LIGHT_SHIFT,
  WORLD_QUAD_WORDS,
  worldQuadFace,
  worldQuadHeight,
  worldQuadPlane,
  worldQuadU,
  worldQuadV,
  worldQuadWidth,
} from "@/lib/voxel/worldQuadData";

export const WORLD_SURFACE_TILE_SIZE = 16;
export const WORLD_SURFACE_PAGE_WIDTH = 2048;
const TILE_SIZE = WORLD_SURFACE_TILE_SIZE;
const TILE_AXIS = 1024 / TILE_SIZE;
const PAGE_WIDTH = WORLD_SURFACE_PAGE_WIDTH;
const PAGE_TEXELS = PAGE_WIDTH * PAGE_WIDTH;
const UNIT_DIMENSIONS = 1 | (1 << 10);
const COORD_MASK = 0x3ff;
const PACKED_FLAG_MASK = 0x7ff;
// atlas positions are multiples of 8, so the level of lamp light fits into their low bits
export const WORLD_TEXEL_ATLAS_MASK = 0xff3fc;

// writes tiles of up to 16 x 16 cells into texture pages
// msaa smooths the edges of solid rectangles, holes in one face per tile need far fewer faces
export function createWorldSurfacePageWriter(holes: boolean) {
  const surfaces: WorldSurfaceTilePage[] = [];
  let pageTexels: Uint32Array | null = null;
  let pageQuads = new Uint32Array(1024 * WORLD_QUAD_WORDS);
  let pageUsed = 0;
  let pageQuadWords = 0;

  const finishPage = () => {
    if (!pageTexels || pageQuadWords === 0) return;
    const height = Math.ceil(pageUsed / PAGE_WIDTH);
    const texelLength = height * PAGE_WIDTH;
    surfaces.push({
      quads: pageQuads.slice(0, pageQuadWords),
      texels: texelLength === pageTexels.length ? pageTexels : pageTexels.slice(0, texelLength),
      width: PAGE_WIDTH,
      height,
    });
    pageTexels = null;
    pageQuads = new Uint32Array(1024 * WORLD_QUAD_WORDS);
    pageUsed = 0;
    pageQuadWords = 0;
  };

  return {
    // rows holds one bit per occupied cell and is cleared for the next tile
    append(face: number, plane: number, tileU: number, tileV: number, rows: Uint32Array, cells: Uint32Array) {
      const appendRect = (minU: number, minV: number, width: number, height: number) => {
        if (pageUsed + height * (width + 1) > PAGE_TEXELS) finishPage();
        pageTexels ??= new Uint32Array(PAGE_TEXELS);
        pageQuads = grow(pageQuads, pageQuadWords + WORLD_QUAD_WORDS, pageQuadWords);
        pageQuads[pageQuadWords] = packWorldQuadPosition(plane, tileU * TILE_SIZE + minU, tileV * TILE_SIZE + minV);
        pageQuads[pageQuadWords + 1] = packWorldQuadSize(width, height, face);
        pageQuads[pageQuadWords + 2] = pageUsed;
        pageQuadWords += WORLD_QUAD_WORDS;

        const start = pageUsed + height;
        let next = start;
        for (let row = 0; row < height; row += 1) {
          const bits = rows[minV + row]! & ((2 ** width - 1) << minU);
          pageTexels[pageUsed + row] = ((next - start) << 16) | (bits >>> minU);
          for (let mask = bits; mask !== 0; mask &= mask - 1) {
            pageTexels[next++] = cells[(minV + row) * TILE_SIZE + 31 - Math.clz32(mask & -mask)]!;
          }
          rows[minV + row]! &= ~bits;
        }
        pageUsed = next;
      };

      if (holes) {
        const used = rows.reduce((columns, row) => columns | row, 0);
        if (used === 0) return;
        const minU = 31 - Math.clz32(used & -used);
        const minV = rows.findIndex(Boolean);
        appendRect(minU, minV, 32 - Math.clz32(used) - minU, rows.findLastIndex(Boolean) - minV + 1);
        return;
      }
      for (let row = 0; row < TILE_SIZE; row += 1) {
        while (rows[row] !== 0) {
          const bits = rows[row]!;
          const minU = 31 - Math.clz32(bits & -bits);
          let width = 1;
          while (minU + width < TILE_SIZE && (bits & (1 << (minU + width))) !== 0) width += 1;
          const mask = (2 ** width - 1) << minU;
          let height = 1;
          while (row + height < TILE_SIZE && (rows[row + height]! & mask) === mask) height += 1;
          appendRect(minU, row, width, height);
        }
      }
    },
    finish(): WorldSurfaceTilePage[] {
      finishPage();
      return surfaces;
    },
  };
}

export function packWorldSurfaceTiles(
  opaque: Uint32Array | null,
  holes = false,
): { opaque: Uint32Array | null; surfaces: WorldSurfaceTilePage[] } {
  if (!opaque?.length) return { opaque: null, surfaces: [] };
  if (opaque.length % WORLD_QUAD_WORDS !== 0) throw new Error("World quad data must contain four words per face");

  const quadCount = opaque.length / WORLD_QUAD_WORDS;
  const stride = quadCount + 1;
  let packedQuadCount = 0;
  let referenceCount = 0;
  for (let offset = 0; offset < opaque.length; offset += WORLD_QUAD_WORDS) {
    const refs = packableReferenceCount(opaque, offset);
    if (refs > 0) {
      packedQuadCount += 1;
      referenceCount += refs;
      assertSafeSortKey(maxTileKey(opaque, offset) * stride + offset / WORLD_QUAD_WORDS);
    }
  }
  if (packedQuadCount === 0) return { opaque: opaque.slice(), surfaces: [] };

  const sorted = new Float64Array(referenceCount);
  const kept = new Uint32Array((quadCount - packedQuadCount) * WORLD_QUAD_WORDS);
  for (let offset = 0, packed = 0, keptOffset = 0; offset < opaque.length; offset += WORLD_QUAD_WORDS) {
    if (packableReferenceCount(opaque, offset) > 0) {
      const word0 = opaque[offset]!;
      const word1 = opaque[offset + 1]!;
      const face = worldQuadFace(word1);
      const plane = worldQuadPlane(word0);
      const u0 = worldQuadU(word0);
      const v0 = worldQuadV(word0);
      const u1 = u0 + worldQuadWidth(word1) - 1;
      const v1 = v0 + worldQuadHeight(word1) - 1;
      for (let tileU = Math.floor(u0 / TILE_SIZE); tileU <= Math.floor(u1 / TILE_SIZE); tileU += 1) {
        for (let tileV = Math.floor(v0 / TILE_SIZE); tileV <= Math.floor(v1 / TILE_SIZE); tileV += 1) {
          sorted[packed++] = tileKey(face, plane, tileU, tileV) * stride + offset / WORLD_QUAD_WORDS;
        }
      }
    } else {
      kept.set(opaque.subarray(offset, offset + WORLD_QUAD_WORDS), keptOffset);
      keptOffset += WORLD_QUAD_WORDS;
    }
  }
  sorted.sort();

  const pages = createWorldSurfacePageWriter(holes);
  const cells = new Uint32Array(TILE_SIZE * TILE_SIZE);
  const rows = new Uint32Array(TILE_SIZE);
  let previousKey = -1;

  const finishTile = () => {
    const planeFace = Math.floor(previousKey / (TILE_AXIS * TILE_AXIS));
    pages.append(
      Math.floor(planeFace / 1024),
      planeFace % 1024,
      Math.floor(previousKey / TILE_AXIS) % TILE_AXIS,
      previousKey % TILE_AXIS,
      rows,
      cells,
    );
  };

  for (const encoded of sorted) {
    const key = Math.floor(encoded / stride);
    if (key !== previousKey) {
      finishTile();
      previousKey = key;
    }
    const offset = Math.trunc(encoded - key * stride) * WORLD_QUAD_WORDS;
    const texel = surfaceTexel(opaque[offset + 2]!, opaque[offset + 3]!);
    const tileV = key % TILE_AXIS;
    const tileU = Math.floor(key / TILE_AXIS) % TILE_AXIS;
    const word0 = opaque[offset]!;
    const word1 = opaque[offset + 1]!;
    const sourceU = worldQuadU(word0);
    const sourceV = worldQuadV(word0);
    const sourceMaxU = sourceU + worldQuadWidth(word1) - 1;
    const sourceMaxV = sourceV + worldQuadHeight(word1) - 1;
    const localMinU = Math.max(sourceU, tileU * TILE_SIZE) - tileU * TILE_SIZE;
    const localMinV = Math.max(sourceV, tileV * TILE_SIZE) - tileV * TILE_SIZE;
    const localMaxU = Math.min(sourceMaxU, tileU * TILE_SIZE + TILE_SIZE - 1) - tileU * TILE_SIZE;
    const localMaxV = Math.min(sourceMaxV, tileV * TILE_SIZE + TILE_SIZE - 1) - tileV * TILE_SIZE;
    paintCells(localMinU, localMinV, localMaxU, localMaxV, texel);
  }
  finishTile();

  return { opaque: kept.length ? kept : null, surfaces: pages.finish() };

  function paintCells(localMinU: number, localMinV: number, localMaxU: number, localMaxV: number, texel: number): void {
    for (let row = localMinV; row <= localMaxV; row += 1) {
      for (let col = localMinU; col <= localMaxU; col += 1) {
        const cellOffset = row * TILE_SIZE + col;
        const bit = 1 << col;
        if ((rows[row]! & bit) !== 0) throw new Error("Duplicate world surface tile cell");
        rows[row] = (rows[row]! | bit) >>> 0;
        cells[cellOffset] = texel;
      }
    }
  }
}

function packableReferenceCount(words: Uint32Array, offset: number): number {
  const word0 = words[offset]!;
  const word1 = words[offset + 1]!;
  const word2 = words[offset + 2]!;
  const word3 = words[offset + 3]!;
  if (
    (word0 & 0xc0000000) === 0 &&
    (word1 & 0xff800000) === 0 &&
    worldQuadFace(word1) <= 5 &&
    (word2 & 0xffff) <= COORD_MASK &&
    (word2 >>> 16) <= COORD_MASK &&
    word3 >>> (WORLD_QUAD_LIGHT_SHIFT + 4) === 0
  ) {
    const width = worldQuadWidth(word1);
    const height = worldQuadHeight(word1);
    const area = width * height;
    const u = worldQuadU(word0);
    const v = worldQuadV(word0);
    if (width === 0 || height === 0 || u + width > 1024 || v + height > 1024) return 0;
    if ((word1 & 0xfffff) !== UNIT_DIMENSIONS && (area > TILE_SIZE || !hasFlatAo(word3))) return 0;
    return (
      (Math.floor((u + width - 1) / TILE_SIZE) - Math.floor(u / TILE_SIZE) + 1) *
      (Math.floor((v + height - 1) / TILE_SIZE) - Math.floor(v / TILE_SIZE) + 1)
    );
  }
  return 0;
}

function maxTileKey(words: Uint32Array, offset: number): number {
  const word0 = words[offset]!;
  const word1 = words[offset + 1]!;
  const u = worldQuadU(word0);
  const v = worldQuadV(word0);
  return tileKey(
    worldQuadFace(word1),
    worldQuadPlane(word0),
    Math.floor((u + worldQuadWidth(word1) - 1) / TILE_SIZE),
    Math.floor((v + worldQuadHeight(word1) - 1) / TILE_SIZE),
  );
}

function tileKey(face: number, plane: number, tileU: number, tileV: number): number {
  return ((face * 1024 + plane) * TILE_AXIS + tileU) * TILE_AXIS + tileV;
}

function hasFlatAo(word3: number): boolean {
  const ao = (word3 >>> 2) & 0xff;
  const level = ao & 0x3;
  return ((ao >>> 2) & 0x3) === level && ((ao >>> 4) & 0x3) === level && ((ao >>> 6) & 0x3) === level;
}

function assertSafeSortKey(encoded: number): void {
  if (!Number.isSafeInteger(encoded)) throw new Error("World surface tile batch is too large to sort safely");
}

export function surfaceTexel(word2: number, word3: number): number {
  const light = (word3 >>> WORLD_QUAD_LIGHT_SHIFT) & 15;
  return ((light & 3) | ((light >>> 2) << 10) | (word2 & COORD_MASK) | (((word2 >>> 16) & COORD_MASK) << 10) | ((word3 & PACKED_FLAG_MASK) << 20)) >>> 0;
}

export function surfaceTexelLight(texel: number): number {
  return (texel & 3) | ((texel >>> 8) & 12);
}

// repeated walls and windows point at one copy of their texels, for loaded pages only
export function shareWorldSurfaceTiles(page: WorldSurfaceTilePage): WorldSurfaceTilePage {
  const { texels } = page;
  const quads = page.quads.slice();
  const shared = new Uint32Array(texels.length);
  const offsets = new Map<number, number>();
  let used = 0;
  for (let quad = 0; quad < quads.length; quad += WORLD_QUAD_WORDS) {
    const start = quads[quad + 2]!;
    const height = worldQuadHeight(quads[quad + 1]!);
    const last = texels[start + height - 1]!;
    let length = height + (last >>> 16);
    for (let mask = last & 0xffff; mask !== 0; mask &= mask - 1) length += 1;
    let hash = Math.imul(length, 31) + height;
    for (let index = start; index < start + length; index += 1) hash = Math.imul(hash ^ texels[index]!, 0x01000193) ^ (hash >>> 15);
    let offset = offsets.get(hash);
    if (offset !== undefined) {
      for (let index = 0; index < length; index += 1) {
        if (offset + index >= used || shared[offset + index] !== texels[start + index]) {
          offset = undefined;
          break;
        }
      }
    }
    if (offset === undefined) {
      offset = used;
      shared.set(texels.subarray(start, start + length), offset);
      offsets.set(hash, offset);
      used += length;
    }
    quads[quad + 2] = offset;
  }
  const height = Math.ceil(used / PAGE_WIDTH);
  return { ...page, quads, texels: shared.slice(0, height * PAGE_WIDTH), height };
}
