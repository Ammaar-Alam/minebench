import atlasColors from "@/lib/blocks/atlas-colors.json";
import { ATLAS } from "@/lib/blocks/atlas";
import type { VoxelMeshPayload, WorldSurfaceTilePage } from "@/lib/voxel/meshTypes";
import type { VoxelPoint } from "@/lib/voxel/types";
import { blockLight } from "@/lib/voxel/blockLight";
import { LINEAR, toSrgbByte } from "@/lib/voxel/downsample";
import { VOXEL_WORLD_BATCH_SIZE as BATCH_SIZE, worldBatchCorner } from "@/lib/voxel/worldLayout";
import {
  WORLD_GLASS_OPACITY,
  WORLD_QUAD_COLORS,
  WORLD_QUAD_SIDES,
  WORLD_QUAD_TINT_WATER,
  WORLD_QUAD_WORDS,
  WORLD_ROOM_COLOR,
  WORLD_WATER_GLOW,
  WORLD_WATER_OPACITY,
  worldQuadAtlasWord,
  worldQuadFace,
  worldQuadHeight,
  worldQuadPlane,
  worldQuadU,
  worldQuadV,
  worldQuadWidth,
} from "@/lib/voxel/worldQuadData";
import {
  createWorldSurfacePageWriter,
  surfaceTexel,
  surfaceTexelLight,
  WORLD_SURFACE_TILE_SIZE as TILE_SIZE,
  WORLD_TEXEL_ATLAS_MASK,
} from "@/lib/voxel/worldSurfaceTiles";

// far sections draw as larger blocks, each step halves the resolution of the one before
// a cell is solid when anything in it is, a face averages the outermost faces it stands for
export const WORLD_DETAIL_SCALES = [2, 4, 8] as const;

const UP = 4;

// faces by side and then layer, starts has the first face of each
// a cell holds u and v along the face and the layer n of the solid cell behind it, 10 bits each
type Faces = { starts: Uint32Array; cells: Uint32Array; colors: Uint32Array };
type Color = readonly [red: number, green: number, blue: number, glow: number];

const TO_BYTE = Uint8Array.from({ length: 4097 }, (_, step) => toSrgbByte(step / 4096));
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const toByte = (value: number) => TO_BYTE[Math.round(Math.min(1, value) * 4096)]!;

// top bit marks a color cell, then 7 bits of glow and sRGB bytes
// glow is the lamp light for each part of the color, a full one is a lamp
function packColor(red: number, green: number, blue: number, glow: number): number {
  return (0x80000000 | (Math.round(glow * 127) << 24) | (toByte(red) << 16) | (toByte(green) << 8) | toByte(blue)) >>> 0;
}

function unpackColor(color: number): Color {
  return [LINEAR[(color >>> 16) & 255]!, LINEAR[(color >>> 8) & 255]!, LINEAR[color & 255]!, ((color >>> 24) & 127) / 127];
}

const tileColors = new Map<number, readonly number[]>();
for (const [key, tile] of Object.entries(ATLAS.keys)) {
  tileColors.set(surfaceTexel(worldQuadAtlasWord(tile)!, 0), atlasColors[key as keyof typeof atlasColors]);
}

const WATER_TILE = atlasColors.water_still;
const WATER_ALPHA = WORLD_WATER_OPACITY * WATER_TILE[3]!;

// water blends over the lit ground on screen, so bytes mix here instead of linear light
function waterColor(ground: number | undefined): number {
  const byte = [0, 1, 2].map((channel) => {
    const tint = WORLD_QUAD_COLORS[(WORLD_QUAD_TINT_WATER * 4 + 3) * 3 + channel]!;
    const water = toByte(WATER_TILE[channel]! / WATER_TILE[3]! * tint + WORLD_WATER_GLOW[channel]!);
    const below = ground === undefined ? water : (ground >>> (16 - channel * 8)) & 255;
    return Math.round(water * WATER_ALPHA + below * (1 - WATER_ALPHA));
  });
  return (0x80000000 | (byte[0]! << 16) | (byte[1]! << 8) | byte[2]!) >>> 0;
}

function readFaces(payload: VoxelMeshPayload, offset: VoxelPoint): Faces {
  const quads = payload.worldQuads!;
  // from a plane and position in the mesh to a cell of its section
  const bases = WORLD_QUAD_SIDES.map((axes) => ((offset[axes.normal] - (axes.positive ? 1 : 0)) << 20) + (offset[axes.v] << 10) + offset[axes.u]);
  const cachedColors = new Map<number, number>();
  const colorOf = (texel: number, bucket: "opaque" | "transparent" | "emissive"): number => {
    const key = bucket === "opaque" ? texel : texel + (bucket === "transparent" ? 1 : 2) * 2 ** 31;
    let color = cachedColors.get(key);
    if (color !== undefined) return color;
    const [red, green, blue, alpha] = tileColors.get(texel & WORLD_TEXEL_ATLAS_MASK)! as [number, number, number, number];
    const shade = [0, 0, 0];
    for (let corner = 0; corner < 4; corner += 1) {
      const index = (((texel >>> 20) & 3) * 4 + ((texel >>> (22 + corner * 2)) & 3)) * 3;
      for (let channel = 0; channel < 3; channel += 1) shade[channel]! += WORLD_QUAD_COLORS[index + channel]! / 4;
    }
    const channels = [red, green, blue].map((value, channel) => bucket === "transparent"
      ? WORLD_ROOM_COLOR[channel]! * (1 - WORLD_GLASS_OPACITY * alpha) + value * shade[channel]! * WORLD_GLASS_OPACITY
      : value / Math.max(alpha, 1 / 255) * shade[channel]!);
    color = packColor(channels[0]!, channels[1]!, channels[2]!, bucket === "emissive" ? 1 : sum(blockLight(surfaceTexelLight(texel))) / 3);
    cachedColors.set(key, color);
    return color;
  };
  const quadLists = ([
    [quads.opaque, "opaque"], [quads.cutout, "opaque"], [quads.transparent, "transparent"], [quads.emissive, "emissive"], [quads.water, "water"],
  ] as const).filter((list): list is [Uint32Array, typeof list[1]] => Boolean(list[0]));
  const pages = quads.surfaces ?? [];

  const starts = new Uint32Array(6 * BATCH_SIZE + 1);
  const layerOf = (low: number, high: number) => {
    const side = worldQuadFace(high);
    return side * BATCH_SIZE + ((bases[side]! + (worldQuadPlane(low) << 20)) >>> 20);
  };
  for (const [words] of quadLists) for (let word = 0; word < words.length; word += WORLD_QUAD_WORDS) {
    const high = words[word + 1]!;
    starts[layerOf(words[word]!, high) + 1]! += worldQuadWidth(high) * worldQuadHeight(high);
  }
  for (const { quads: words, texels } of pages) for (let word = 0; word < words.length; word += WORLD_QUAD_WORDS) {
    const high = words[word + 1]!, start = words[word + 2]!;
    const layer = layerOf(words[word]!, high) + 1;
    for (let row = start; row < start + worldQuadHeight(high); row += 1) {
      for (let mask = texels[row]! & 0xffff; mask !== 0; mask &= mask - 1) starts[layer]! += 1;
    }
  }
  for (let layer = 0; layer < 6 * BATCH_SIZE; layer += 1) starts[layer + 1]! += starts[layer]!;
  const count = starts[6 * BATCH_SIZE]!;
  const cells = new Uint32Array(count);
  const colors = new Uint32Array(count);

  const ends = starts.slice();
  for (const [words, bucket] of quadLists) for (let word = 0; word < words.length; word += WORLD_QUAD_WORDS) {
    const low = words[word]!, high = words[word + 1]!;
    const side = worldQuadFace(high), layer = layerOf(low, high);
    const u = worldQuadU(low), v = worldQuadV(low);
    // water keeps no color until the ground below it is known
    const color = bucket === "water" ? 0 : colorOf(surfaceTexel(words[word + 2]!, words[word + 3]!), bucket);
    const swapped = bucket === "water" && side < 2;
    const base = bases[side]! + (worldQuadPlane(low) << 20);
    let face = ends[layer]!;
    for (let row = v; row < v + worldQuadHeight(high); row += 1) for (let column = u; column < u + worldQuadWidth(high); column += 1) {
      cells[face] = base + (swapped ? (column << 10) + row : (row << 10) + column);
      colors[face++] = color;
    }
    ends[layer] = face;
  }
  let lastTexel = -1, lastColor = 0;
  for (const { quads: words, texels } of pages) for (let word = 0; word < words.length; word += WORLD_QUAD_WORDS) {
    const low = words[word]!, high = words[word + 1]!, start = words[word + 2]!;
    const height = worldQuadHeight(high), layer = layerOf(low, high);
    const base = bases[worldQuadFace(high)]! + (worldQuadPlane(low) << 20) + (worldQuadV(low) << 10) + worldQuadU(low);
    let face = ends[layer]!, next = start + height;
    for (let row = 0; row < height; row += 1) for (let mask = texels[start + row]! & 0xffff; mask !== 0; mask &= mask - 1) {
      const texel = texels[next++]!;
      if (texel !== lastTexel) lastColor = colorOf(lastTexel = texel, "opaque");
      cells[face] = base + (row << 10) + 31 - Math.clz32(mask & -mask);
      colors[face++] = lastColor;
    }
    ends[layer] = face;
  }

  if (quads.water) {
    const surface = new Int16Array(1 << 20).fill(-1);
    const ground = new Uint32Array(1 << 20);
    const [first, last] = [starts[UP * BATCH_SIZE]!, starts[(UP + 1) * BATCH_SIZE]!];
    for (let face = first; face < last; face += 1) if (colors[face] === 0) surface[cells[face]! & 0xfffff] = cells[face]! >>> 20;
    // layers go up, so the last one below the surface stays
    for (let face = first; face < last; face += 1) {
      const at = cells[face]! & 0xfffff;
      if (colors[face] !== 0 && cells[face]! >>> 20 < surface[at]!) ground[at] = colors[face]!;
    }
    const mixed = new Map<number, number>();
    for (let face = 0; face < count; face += 1) {
      if (colors[face] !== 0) continue;
      const below = face >= first && face < last ? ground[cells[face]! & 0xfffff]! : 0;
      let color = mixed.get(below);
      if (color === undefined) mixed.set(below, color = waterColor(below || undefined));
      colors[face] = color;
    }
  }
  return { starts, cells, colors };
}

// the cells of the next scale that have anything in them
function solidsOf(faces: Faces, size: VoxelPoint): Uint8Array {
  const solids = new Uint8Array(size.x * size.y * size.z);
  for (let side = 0; side < 6; side += 1) {
    const { normal, u: uAxis, v: vAxis } = WORLD_QUAD_SIDES[side]!;
    const strides = { x: 1, y: size.x * size.z, z: size.x };
    const [nStride, uStride, vStride] = [strides[normal], strides[uAxis], strides[vAxis]];
    for (let face = faces.starts[side * size.x * 2]!; face < faces.starts[(side + 1) * size.x * 2]!; face += 1) {
      const cell = faces.cells[face]!;
      solids[(cell >>> 21) * nStride + ((cell & 1023) >> 1) * uStride + (((cell >>> 10) & 1023) >> 1) * vStride] = 1;
    }
  }
  return solids;
}

function halve(faces: Faces, size: VoxelPoint): { faces: Faces; surfaces: WorldSurfaceTilePage[] } {
  const solids = solidsOf(faces, size);
  const strides = { x: 1, y: size.x * size.z, z: size.x };
  const edge = size.x;
  // at most one face for each before, and closed sides around the section
  const capacity = faces.cells.length + 2 * edge * (edge + 2 * size.y);
  const nextCells = new Uint32Array(capacity);
  const nextColors = new Uint32Array(capacity);
  let count = 0;
  const nextStarts = new Uint32Array(6 * edge + 1);
  const pages = createWorldSurfacePageWriter(true);

  // sections meet at different scales, so their outer cells need closed sides
  const borderColors = new Map<number, number>();
  for (let side = 0; side < 6; side += 1) {
    const { normal, u: uAxis, v: vAxis } = WORLD_QUAD_SIDES[side]!;
    const [nEnd, uEnd, vEnd] = [size[normal] - 1, size[uAxis] - 1, size[vAxis] - 1];
    const [nStride, uStride, vStride] = [strides[normal], strides[uAxis], strides[vAxis]];
    for (let face = faces.starts[side * edge * 2]!; face < faces.starts[(side + 1) * edge * 2]!; face += 1) {
      const cell = faces.cells[face]!;
      const n = cell >>> 21, u = (cell & 1023) >> 1, v = ((cell >>> 10) & 1023) >> 1;
      if (n === 0 || n === nEnd || u === 0 || u === uEnd || v === 0 || v === vEnd) borderColors.set(n * nStride + u * uStride + v * vStride, faces.colors[face]!);
    }
  }

  // the outermost colors of this layer and of the one behind it, each with the layer it belongs to
  const fine = [new Uint32Array(1 << 21), new Uint32Array(1 << 21)] as const;
  const mark = new Uint32Array(1 << 20);
  const tiles = BATCH_SIZE / TILE_SIZE;
  const rows = new Uint32Array(tiles * tiles * TILE_SIZE);
  const cells = new Uint32Array(tiles * tiles * TILE_SIZE * TILE_SIZE);
  const tileMark = new Uint32Array(tiles * tiles);
  const touched: number[] = [];
  for (let side = 0; side < 6; side += 1) {
    const { positive, normal, u: uAxis, v: vAxis } = WORLD_QUAD_SIDES[side]!;
    const outward = positive ? 1 : -1;
    const last = size[normal] - 1;
    const [nStride, uStride, vStride] = [strides[normal], strides[uAxis], strides[vAxis]];
    const readLayer = (n: number) => {
      const colors = fine[n & 1]!;
      const stamp = side * edge + n + 1;
      for (const half of positive ? [0, 1] : [1, 0]) {
        const layer = side * edge * 2 + n * 2 + half;
        for (let face = faces.starts[layer]!; face < faces.starts[layer + 1]!; face += 1) {
          const at = (faces.cells[face]! & 0xfffff) * 2;
          colors[at] = stamp;
          colors[at + 1] = faces.colors[face]!;
        }
      }
    };
    for (let n = 0; n <= last; n += 1) {
      const layer = side * edge * 2 + n * 2;
      const stamp = side * edge + n + 1;
      const open = n + outward < 0 || n + outward > last;
      const emit = (u: number, v: number, color: number) => {
        if (!open && solids[(n + outward) * nStride + u * uStride + v * vStride] !== 0) return;
        nextCells[count] = u | (v << 10) | (n << 20);
        nextColors[count++] = color;
        const tile = (v >> 4) * tiles + (u >> 4);
        const row = tile * TILE_SIZE + (v & 15);
        if (tileMark[tile] !== stamp) touched.push(tile);
        tileMark[tile] = stamp;
        rows[row]! |= 1 << (u & 15);
        cells[row * TILE_SIZE + (u & 15)] = color;
      };
      const behind = n - outward;
      const hasBehind = behind >= 0 && behind <= last;
      if (positive || n === 0) readLayer(n);
      if (!positive && hasBehind) readLayer(behind);
      const near = fine[n & 1]!, far = fine[behind & 1]!;
      const farStamp = hasBehind ? stamp - outward : 0;
      for (let face = faces.starts[layer]!; face < faces.starts[layer + 2]!; face += 1) {
        const cell = faces.cells[face]!;
        const u = (cell & 1023) >> 1, v = ((cell >>> 10) & 1023) >> 1;
        const at = (v << 10) | u;
        if (mark[at] === stamp) continue;
        mark[at] = stamp;
        let red = 0, green = 0, blue = 0, glow = 0, seen = 0;
        for (let quarter = 0; quarter < 4; quarter += 1) {
          const entry = ((((v << 1) | (quarter >> 1)) << 10) | (u << 1) | (quarter & 1)) * 2;
          // recessed windows still show between the posts in front of them
          const color = near[entry] === stamp ? near[entry + 1]! : farStamp && far[entry] === farStamp ? far[entry + 1]! : 0;
          if (color === 0) continue;
          const [r, g, b, share] = unpackColor(color);
          red += r;
          green += g;
          blue += b;
          // bright windows keep their light next to dark walls
          glow += share * (r + g + b);
          seen += 1;
        }
        emit(u, v, packColor(red / seen, green / seen, blue / seen, glow / Math.max(red + green + blue, 1e-6)));
      }
      if (open) for (let v = 0; v < size[vAxis]; v += 1) for (let u = 0; u < size[uAxis]; u += 1) {
        const index = n * nStride + u * uStride + v * vStride;
        if (solids[index] === 0 || mark[(v << 10) | u] === stamp) continue;
        const color = borderColors.get(index);
        if (color !== undefined) emit(u, v, color);
      }
      for (const tile of touched.sort((a, b) => a - b)) {
        pages.append(side, n + (positive ? 1 : 0), tile % tiles, Math.floor(tile / tiles),
          rows.subarray(tile * TILE_SIZE, (tile + 1) * TILE_SIZE), cells.subarray(tile * TILE_SIZE * TILE_SIZE, (tile + 1) * TILE_SIZE * TILE_SIZE));
      }
      touched.length = 0;
      nextStarts[stamp] = count;
    }
    nextStarts.fill(count, side * edge + last + 2, (side + 1) * edge + 1);
  }
  return {
    faces: { starts: nextStarts, cells: nextCells.subarray(0, count), colors: nextColors.subarray(0, count) },
    surfaces: pages.finish().map((page) => ({ ...page, colors: true })),
  };
}

function boundsOf(faces: Faces, layers: number): VoxelMeshPayload["bounds"] {
  const min = { x: layers, y: layers, z: layers }, max = { x: 0, y: 0, z: 0 };
  for (let side = 0; side < 6; side += 1) {
    const axes = WORLD_QUAD_SIDES[side]!;
    let [nMin, uMin, vMin, nMax, uMax, vMax] = [layers, layers, layers, 0, 0, 0];
    for (let face = faces.starts[side * layers]!; face < faces.starts[(side + 1) * layers]!; face += 1) {
      const cell = faces.cells[face]!;
      const n = cell >>> 20, u = cell & 1023, v = (cell >>> 10) & 1023;
      [nMin, uMin, vMin] = [Math.min(nMin, n), Math.min(uMin, u), Math.min(vMin, v)];
      [nMax, uMax, vMax] = [Math.max(nMax, n + 1), Math.max(uMax, u + 1), Math.max(vMax, v + 1)];
    }
    for (const [axis, low, high] of [[axes.normal, nMin, nMax], [axes.u, uMin, uMax], [axes.v, vMin, vMax]] as const) {
      min[axis] = Math.min(min[axis], low);
      max[axis] = Math.max(max[axis], high);
    }
  }
  const center = { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: (min.z + max.z) / 2 };
  return {
    min: [min.x, min.y, min.z],
    max: [max.x, max.y, max.z],
    center: [center.x, center.y, center.z],
    radius: Math.hypot(max.x - center.x, max.y - center.y, max.z - center.z),
  };
}

// one mesh per WORLD_DETAIL_SCALES entry, in cells of that scale from worldBatchCorner
// saved, see COLUMN_IMPORT_VERSION
export function buildWorldDetail(payload: VoxelMeshPayload, origin: VoxelPoint): VoxelMeshPayload[] {
  const corner = worldBatchCorner(origin);
  const offset = { x: origin.x - corner.x, y: origin.y - corner.y, z: origin.z - corner.z };
  let faces = readFaces(payload, offset);
  if (faces.cells.length === 0) return [];
  const height = offset.y + payload.worldQuads!.anchor[1] + payload.bounds.max[1];
  return WORLD_DETAIL_SCALES.map((scale) => {
    const edge = BATCH_SIZE / scale;
    const level = halve(faces, { x: edge, y: Math.ceil(height / scale), z: edge });
    faces = level.faces;
    return {
      opaque: null, cutout: null, transparent: null, water: null, emissive: null,
      bounds: boundsOf(faces, edge),
      filteredBlockCount: payload.filteredBlockCount,
      worldQuads: { anchor: [0, 0, 0], opaque: null, cutout: null, transparent: null, water: null, emissive: null, surfaces: level.surfaces },
    };
  });
}
