import { ATLAS } from "@/lib/blocks/atlas";
import { getRenderKind, hasLeafTint, WATER_BLOCK_ID } from "@/lib/blocks/registry";
import type { Face } from "@/lib/blocks/textures";
import type { SerializedBuildBounds, WorldQuadAnchor, WorldSurfaceTilePage } from "@/lib/voxel/meshTypes";

// also the byte order in stored files
export const WORLD_QUAD_BUCKET_NAMES = ["opaque", "cutout", "transparent", "water", "emissive"] as const;
export type WorldQuadBucketName = (typeof WORLD_QUAD_BUCKET_NAMES)[number];
export type WorldQuadTintIndex = 0 | 1 | 2 | 3;

export type WorldQuadBucket = {
  words: Uint32Array;
  wordCount: number;
};

// stored files and the browser cache hold these words as they are, so a new layout
// needs new versions in meshArtifact.ts, worldMesh.ts and meshPayloadCache.ts
export const WORLD_QUAD_WORDS = 4;
export const WORLD_QUAD_FIELD_MAX = 1023;
// the side number of a quad: east, west, north, south, up, down. water swaps u and v on the x sides
export const WORLD_QUAD_SIDES = [
  { positive: true, axis: 0, normal: "x", u: "z", v: "y" },
  { positive: false, axis: 0, normal: "x", u: "z", v: "y" },
  { positive: false, axis: 2, normal: "z", u: "x", v: "y" },
  { positive: true, axis: 2, normal: "z", u: "x", v: "y" },
  { positive: true, axis: 1, normal: "y", u: "x", v: "z" },
  { positive: false, axis: 1, normal: "y", u: "x", v: "z" },
] as const;
export const WORLD_QUAD_TINT_WHITE: WorldQuadTintIndex = 0;
export const WORLD_QUAD_TINT_LEAVES: WorldQuadTintIndex = 1;
export const WORLD_QUAD_TINT_GRASS: WorldQuadTintIndex = 2;
export const WORLD_QUAD_TINT_WATER: WorldQuadTintIndex = 3;
// the level of lamp light sits above tint, corner shades and diagonal in the last word
export const WORLD_QUAD_LIGHT_SHIFT = 11;
export const WORLD_QUAD_AO_LEVELS = [0.58, 0.72, 0.86, 1] as const;
const ATLAS_PIXEL_MAX = 0xffff;

const INITIAL_QUADS = 512;
const COLOR_UNIT = 255;
const EMPTY_WORDS = new Uint32Array(0);

type Tint = readonly [number, number, number];

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function srgbByteToLinear(byte: number): number {
  const s = Math.min(1, Math.max(0, byte / 255));
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function hexToLinearRgb(hex: number): Tint {
  return [
    srgbByteToLinear((hex >> 16) & 0xff),
    srgbByteToLinear((hex >> 8) & 0xff),
    srgbByteToLinear(hex & 0xff),
  ];
}

export const WORLD_QUAD_TINTS: readonly Tint[] = [
  [1, 1, 1],
  hexToLinearRgb(0x48b518),
  hexToLinearRgb(0x7fb238),
  hexToLinearRgb(0x3f76e4),
];

export function worldQuadTintIndex(blockType: string, face: Face): WorldQuadTintIndex {
  if (hasLeafTint(blockType)) return WORLD_QUAD_TINT_LEAVES;
  if (blockType === WATER_BLOCK_ID) return WORLD_QUAD_TINT_WATER;
  if (blockType === "grass_block" && face === "up") return WORLD_QUAD_TINT_GRASS;
  return WORLD_QUAD_TINT_WHITE;
}

// water draws in its own bucket whatever its render kind
export function worldQuadBucketFor(blockType: string): WorldQuadBucketName {
  return blockType === WATER_BLOCK_ID ? "water" : getRenderKind(blockType) ?? "opaque";
}

// null when the tile origin does not fit the two 16-bit halves of the word
export function worldQuadAtlasWord(tile: { x: number; y: number; h: number }): number | null {
  const u0 = tile.x;
  const v0 = ATLAS.atlasHeight - tile.y - tile.h;
  if (
    !Number.isInteger(u0) || !Number.isInteger(v0) ||
    u0 < 0 || v0 < 0 || u0 > ATLAS_PIXEL_MAX || v0 > ATLAS_PIXEL_MAX
  ) return null;
  return (u0 | (v0 << 16)) >>> 0;
}

// meshes are anchored on the floor of their blocks, centered on x and z
export function meshFrame(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): { anchor: WorldQuadAnchor; bounds: SerializedBuildBounds } {
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0;
    maxX = maxY = maxZ = 0;
  }
  const anchor: WorldQuadAnchor = [(minX + maxX + 1) / 2, minY, (minZ + maxZ + 1) / 2];
  const min: [number, number, number] = [minX - anchor[0], minY - anchor[1], minZ - anchor[2]];
  const max: [number, number, number] = [maxX - anchor[0] + 1, maxY - anchor[1] + 1, maxZ - anchor[2] + 1];
  const center: [number, number, number] = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  const dx = max[0] - center[0];
  const dy = max[1] - center[1];
  const dz = max[2] - center[2];
  return { anchor, bounds: { min, max, center, radius: Math.max(0.001, Math.sqrt(dx * dx + dy * dy + dz * dz)) } };
}

// word0 holds plane, u and v, word1 width, height and face, ten bits each
export function packWorldQuadPosition(plane: number, u: number, v: number): number {
  return (plane | (u << 10) | (v << 20)) >>> 0;
}

export function packWorldQuadSize(width: number, height: number, face: number): number {
  return (width | (height << 10) | (face << 20)) >>> 0;
}

export function worldQuadPlane(word0: number): number {
  return word0 & WORLD_QUAD_FIELD_MAX;
}

export function worldQuadU(word0: number): number {
  return (word0 >>> 10) & WORLD_QUAD_FIELD_MAX;
}

export function worldQuadV(word0: number): number {
  return (word0 >>> 20) & WORLD_QUAD_FIELD_MAX;
}

export function worldQuadWidth(word1: number): number {
  return word1 & WORLD_QUAD_FIELD_MAX;
}

export function worldQuadHeight(word1: number): number {
  return (word1 >>> 10) & WORLD_QUAD_FIELD_MAX;
}

export function worldQuadFace(word1: number): number {
  return (word1 >>> 20) & 0x7;
}

export function worldQuadTint(word3: number): WorldQuadTintIndex {
  return (word3 & 3) as WorldQuadTintIndex;
}

function colorByte(tintIndex: WorldQuadTintIndex, aoLevel: number, channel: 0 | 1 | 2): number {
  return Math.round(clamp01(WORLD_QUAD_TINTS[tintIndex]![channel] * WORLD_QUAD_AO_LEVELS[aoLevel]!) * COLOR_UNIT);
}

function buildWorldQuadColors(): Float32Array {
  const colors = new Float32Array(WORLD_QUAD_TINTS.length * WORLD_QUAD_AO_LEVELS.length * 3);
  for (let tintIndex = 0; tintIndex < WORLD_QUAD_TINTS.length; tintIndex += 1) {
    for (let aoLevel = 0; aoLevel < WORLD_QUAD_AO_LEVELS.length; aoLevel += 1) {
      const offset = (tintIndex * WORLD_QUAD_AO_LEVELS.length + aoLevel) * 3;
      colors[offset] = colorByte(tintIndex as WorldQuadTintIndex, aoLevel, 0) / COLOR_UNIT;
      colors[offset + 1] = colorByte(tintIndex as WorldQuadTintIndex, aoLevel, 1) / COLOR_UNIT;
      colors[offset + 2] = colorByte(tintIndex as WorldQuadTintIndex, aoLevel, 2) / COLOR_UNIT;
    }
  }
  return colors;
}

export const WORLD_QUAD_COLORS = buildWorldQuadColors();

export const WORLD_GLASS_OPACITY = 0.85;
// average look of a room, for windows without one behind them
// fitted to 24 views of a city, like the share of lamp light such a window gives off
export const WORLD_ROOM_COLOR: Tint = [0.42, 0.39, 0.34];
export const WORLD_ROOM_LAMP_SHARE: Tint = [0.62, 0.75, 0.97];
export const WORLD_WATER_OPACITY = 0.6;
export const WORLD_WATER_EMISSIVE = 0x0b214f;
export const WORLD_WATER_EMISSIVE_INTENSITY = 0.18;
export const WORLD_WATER_GLOW = hexToLinearRgb(WORLD_WATER_EMISSIVE).map((value) => value * WORLD_WATER_EMISSIVE_INTENSITY);

function buildWorldQuadLuminance(): Uint16Array {
  const luminance = new Uint16Array(WORLD_QUAD_TINTS.length * WORLD_QUAD_AO_LEVELS.length);
  for (let tintIndex = 0; tintIndex < WORLD_QUAD_TINTS.length; tintIndex += 1) {
    for (let aoLevel = 0; aoLevel < WORLD_QUAD_AO_LEVELS.length; aoLevel += 1) {
      const offset = tintIndex * WORLD_QUAD_AO_LEVELS.length + aoLevel;
      luminance[offset] =
        colorByte(tintIndex as WorldQuadTintIndex, aoLevel, 0) +
        colorByte(tintIndex as WorldQuadTintIndex, aoLevel, 1) +
        colorByte(tintIndex as WorldQuadTintIndex, aoLevel, 2);
    }
  }
  return luminance;
}

const WORLD_QUAD_LUMINANCE = buildWorldQuadLuminance();

export function createWorldQuadBucket(): WorldQuadBucket {
  return { words: new Uint32Array(INITIAL_QUADS * WORLD_QUAD_WORDS), wordCount: 0 };
}

function ensureWorldQuadCapacity(bucket: WorldQuadBucket, extraWords: number): void {
  const needed = bucket.wordCount + extraWords;
  if (needed <= bucket.words.length) return;
  let nextLength = Math.max(bucket.words.length, WORLD_QUAD_WORDS);
  while (nextLength < needed) nextLength *= 2;
  const grown = new Uint32Array(nextLength);
  grown.set(bucket.words.subarray(0, bucket.wordCount));
  bucket.words = grown;
}

export function appendWorldQuad(bucket: WorldQuadBucket, word0: number, word1: number, word2: number, word3: number): void {
  ensureWorldQuadCapacity(bucket, WORLD_QUAD_WORDS);
  const offset = bucket.wordCount;
  bucket.words[offset] = word0 >>> 0;
  bucket.words[offset + 1] = word1 >>> 0;
  bucket.words[offset + 2] = word2 >>> 0;
  bucket.words[offset + 3] = word3 >>> 0;
  bucket.wordCount += WORLD_QUAD_WORDS;
}

export function serializeWorldQuadBucket(bucket: WorldQuadBucket): Uint32Array | null {
  if (bucket.wordCount === 0) return null;
  const words = bucket.words.length === bucket.wordCount
    ? bucket.words
    : bucket.words.slice(0, bucket.wordCount);
  bucket.words = EMPTY_WORDS;
  bucket.wordCount = 0;
  return words;
}

export function worldQuadFlipDiagonal(tintIndex: WorldQuadTintIndex, packedAoByte: number): 0 | 1 {
  const offset = tintIndex * WORLD_QUAD_AO_LEVELS.length;
  const l0 = WORLD_QUAD_LUMINANCE[offset + (packedAoByte & 0x3)]!;
  const l1 = WORLD_QUAD_LUMINANCE[offset + ((packedAoByte >> 2) & 0x3)]!;
  const l2 = WORLD_QUAD_LUMINANCE[offset + ((packedAoByte >> 4) & 0x3)]!;
  const l3 = WORLD_QUAD_LUMINANCE[offset + ((packedAoByte >> 6) & 0x3)]!;
  return l0 + l2 < l1 + l3 ? 1 : 0;
}
