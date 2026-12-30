import { decodeBinaryVoxelBuild } from "@/lib/voxel/binaryBuild";
import { BLOCK_LIGHT_MAX_LEVEL } from "@/lib/voxel/blockLight";
import { createPackedVoxelBlocks, type PackedVoxelBlocks } from "@/lib/voxel/packedBlocks";
import type { VoxelPoint } from "@/lib/voxel/types";
import type { VoxelWorldMixedRegion } from "@/lib/voxel/world";
import { VOXEL_WORLD_MIXED_LEAF_SIZE } from "@/lib/voxel/worldLayout";

// a region part holds its boxes in paint order plus where the sky and lamps outside reach, with a one block border
const REGION_MAGIC = 0x4d424232; // MBB2
const REGION_HEADER_WORDS = 9;

// codes below this are open air, the code is the level of the lamp light there
export const AIR_CODES = BLOCK_LIGHT_MAX_LEVEL + 1;

// one integer per cell: a type code with a flag for cells the sky reaches, y then z then x
export type CellGrid = {
  cells: Uint8Array | Uint16Array;
  lit: number;
  width: number;
  depth: number;
  // palette index per code, from AIR_CODES on
  codes: number[];
};

export function createCells(length: number, codes: number, reuse?: ArrayBuffer): Pick<CellGrid, "cells" | "lit"> {
  const lit = codes <= 0x7f ? 0x80 : 0x8000;
  const Cells = lit === 0x80 ? Uint8Array : Uint16Array;
  if (!reuse || reuse.byteLength < length * Cells.BYTES_PER_ELEMENT) return { cells: new Cells(length), lit };
  return { cells: new Cells(reuse, 0, length).fill(0), lit };
}

export function encodeWorldCells(region: {
  names: string[];
  size: VoxelPoint;
  blockCount: number;
  boxes: Uint32Array;
  runs: Uint32Array;
  // cells light enters through, each its index and then 4 bits for the level
  lamps: number[];
}): Uint8Array {
  const { size, boxes, runs, lamps } = region;
  const names = new TextEncoder().encode(JSON.stringify(region.names));
  const boxStart = REGION_HEADER_WORDS + Math.ceil(names.length / 4);
  const words = new Uint32Array(boxStart + boxes.length + runs.length + lamps.length);
  words.set([REGION_MAGIC, region.blockCount, size.x, size.y, size.z, names.length, boxes.length, runs.length, lamps.length]);
  const bytes = new Uint8Array(words.buffer);
  bytes.set(names, REGION_HEADER_WORDS * 4);
  words.set(boxes, boxStart);
  words.set(runs, boxStart + boxes.length);
  words.set(lamps, boxStart + boxes.length + runs.length);
  return bytes;
}

type DecodedRegion = { grid: CellGrid; names: string[]; size: VoxelPoint; blockCount: number; runs: Uint32Array; lamps: Uint32Array };

// sky light is left out, spread the lamps before addSkyLight
export function decodeWorldCells(bytes: Uint8Array): DecodedRegion {
  if (bytes.byteLength < REGION_HEADER_WORDS * 4 || bytes.byteLength % 4 !== 0) throw new Error("World region data is truncated");
  const words = bytes.byteOffset % 4 === 0
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
    : new Uint32Array(bytes.slice().buffer);
  const [magic, blockCount, x, y, z, nameLength, boxWords, runCount, lampCount] = words as unknown as number[];
  const size = { x: x!, y: y!, z: z! };
  const boxStart = REGION_HEADER_WORDS + Math.ceil(nameLength! / 4);
  if (magic !== REGION_MAGIC || Object.values(size).some((value) => value < 1 || value > VOXEL_WORLD_MIXED_LEAF_SIZE) || boxStart + boxWords! + runCount! + lampCount! !== words.length) {
    throw new Error("World region data is invalid");
  }
  const names = JSON.parse(new TextDecoder().decode(bytes.subarray(REGION_HEADER_WORDS * 4, REGION_HEADER_WORDS * 4 + nameLength!))) as string[];
  const width = size.x + 2, height = size.y + 2, depth = size.z + 2;
  const grid: CellGrid = { ...createCells(width * height * depth, names.length + AIR_CODES), width, depth, codes: [] };
  const { cells } = grid;
  for (let offset = boxStart; offset < boxStart + boxWords!; offset += 2) {
    const low = words[offset]!, high = words[offset + 1]!;
    const x1 = low & 127, x2 = (low >>> 21) & 127, y2 = high & 127, z2 = (high >>> 7) & 127, code = high >>> 14;
    if (x2 >= width || y2 >= height || z2 >= depth || code < 1 || code > names.length) throw new Error("World region data is invalid");
    for (let cy = (low >>> 7) & 127; cy <= y2; cy += 1) for (let cz = (low >>> 14) & 127; cz <= z2; cz += 1) {
      const start = (cy * depth + cz) * width;
      for (let cx = x1; cx <= x2; cx += 1) cells[start + cx] = code - 1 + AIR_CODES;
    }
  }
  const lampStart = words.length - lampCount!;
  return { grid, names, size, blockCount: blockCount!, runs: words.subarray(lampStart - runCount!, lampStart), lamps: words.subarray(lampStart) };
}

export function addSkyLight({ cells, lit, width, depth }: CellGrid, runs: Uint32Array): void {
  const layer = width * depth;
  const state = new Uint8Array(layer);
  let cell = 0;
  let changed = 0;
  for (let index = 0; index <= runs.length; index += 1) {
    const end = index < runs.length ? cell + runs[index]! : cells.length;
    for (; cell < end; cell += 1) {
      const column = cell % layer;
      state[column]! ^= changed;
      if (state[column]) cells[cell]! |= lit;
    }
    changed ^= 1;
  }
}

function decodeWorldBoxRegion(bytes: Uint8Array): PackedVoxelBlocks {
  const { grid, names, size, blockCount } = decodeWorldCells(bytes);
  const packed = createPackedVoxelBlocks(blockCount);
  packed.typeNames = names;
  let count = 0;
  for (let x = 0; x < size.x; x += 1) for (let y = 0; y < size.y; y += 1) for (let z = 0; z < size.z; z += 1) {
    const code = grid.cells[((y + 1) * grid.depth + z + 1) * grid.width + x + 1]!;
    if (code < AIR_CODES) continue;
    if (count >= blockCount) throw new Error("World region block count mismatch");
    packed.positions[count * 3] = x;
    packed.positions[count * 3 + 1] = y;
    packed.positions[count * 3 + 2] = z;
    packed.typeIds[count] = code - AIR_CODES;
    count += 1;
  }
  if (count !== blockCount) throw new Error("World region block count mismatch");
  packed.count = count;
  return packed;
}

export function decodeWorldRegionPart(region: Pick<VoxelWorldMixedRegion, "format" | "key" | "blockCount">, bytes: Uint8Array): PackedVoxelBlocks {
  const packed = region.format === "boxes" ? decodeWorldBoxRegion(bytes) : decodeBinaryVoxelBuild(bytes);
  if (packed.count !== region.blockCount) throw new Error(`Voxel world region ${region.key} block count mismatch`);
  return packed;
}
