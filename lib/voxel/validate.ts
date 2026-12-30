import { z } from "zod";
import type { BlockDefinition } from "@/lib/blocks/palettes";
import {
  decodeVoxelPositionKey,
  encodeVoxelPositionKey,
  MAX_VOXEL_COORDINATE,
} from "@/lib/voxel/coordinateKeys";
import type { VoxelBlock, VoxelBuild } from "@/lib/voxel/types";
import {
  createPackedVoxelBlocks,
  isPackedVoxelBlocks,
  isPackedVoxelBoxes,
  voxelBuildBoxes,
  type RenderableVoxelBuild,
} from "@/lib/voxel/packedBlocks";

const blockSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  type: z.string().min(1),
});

const pointSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

const boxSchema = z.object({
  x1: z.number().int(),
  y1: z.number().int(),
  z1: z.number().int(),
  x2: z.number().int(),
  y2: z.number().int(),
  z2: z.number().int(),
  type: z.string().min(1),
});

const lineSchema = z.object({
  from: pointSchema,
  to: pointSchema,
  type: z.string().min(1),
});

const buildSchema = z.object({
  version: z.literal("1.0"),
  blocks: z.array(blockSchema),
  boxes: z.array(boxSchema).optional(),
  lines: z.array(lineSchema).optional(),
});

export type ValidateVoxelOptions = {
  gridSize: number;
  palette: BlockDefinition[];
  maxBlocks: number;
  output?: "objects" | "packed";
};

export type ValidatedVoxelBuild<Build extends VoxelBuild = RenderableVoxelBuild> = {
  build: Build;
  warnings: string[];
};

type VoxelValidationResult<Build extends VoxelBuild = RenderableVoxelBuild> =
  | { ok: true; value: ValidatedVoxelBuild<Build> }
  | { ok: false; error: string };

function normalizeParsedBuild(data: z.infer<typeof buildSchema>): VoxelBuild {
  return {
    version: "1.0",
    boxes: data.boxes ?? [],
    lines: data.lines ?? [],
    blocks: data.blocks,
  };
}

export function parseVoxelBuildSpec(
  input: unknown,
): { ok: true; value: VoxelBuild } | { ok: false; error: string } {
  if (isRecord(input) && (input.packed !== undefined || input.packedBoxes !== undefined)) return parseOwnedVoxelBuildSpec(input);
  const parsed = buildSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.message };

  return {
    ok: true,
    value: normalizeParsedBuild(parsed.data),
  };
}

const TYPE_ALIASES: Record<string, string> = {
  // Common LLM drift / minecraft namespace prefixes
  oak_plank: "oak_planks",
  wood_planks: "oak_planks",
  planks: "oak_planks",
  oak_wood: "oak_log",
  wood_log: "oak_log",
  log: "oak_log",
  grass: "grass_block",
  glowstone_block: "glowstone",
  iron: "iron_block",
  gold: "gold_block",
  stonebrick: "stone_bricks",
  stone_brick: "stone_bricks",
  snow_block: "snow",
  ice_block: "ice",
};

export function normalizeBlockType(rawType: string, allowed: Set<string>): string | null {
  const trimmed = rawType.trim();
  if (!trimmed) return null;

  let t = trimmed.toLowerCase();
  if (t.startsWith("minecraft:")) t = t.slice("minecraft:".length);
  t = t.replace(/-/g, "_");

  if (allowed.has(t)) return t;

  const aliased = TYPE_ALIASES[t];
  if (aliased && allowed.has(aliased)) return aliased;

  return null;
}

function clampInt(n: number, min: number, max: number): number {
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

const LEGACY_COORDINATE_KEY_GRID_EXTENT = 1024;

function encodeLegacyPositionKey(x: number, y: number, z: number): number {
  return ((x & 1023) | ((y & 1023) << 10) | ((z & 1023) << 20)) >>> 0;
}

function decodeLegacyPositionKey(value: number): [number, number, number] {
  return [value & 1023, (value >>> 10) & 1023, (value >>> 20) & 1023];
}

function validateVoxelBuildSpecInternal(
  build: RenderableVoxelBuild,
  opts: ValidateVoxelOptions,
  releaseInput: boolean,
): VoxelValidationResult {
  if (build.packed !== undefined && !isPackedVoxelBlocks(build.packed)) {
    return { ok: false, error: "Invalid packed blocks" };
  }
  if (build.packedBoxes !== undefined && !isPackedVoxelBoxes(build.packedBoxes)) {
    return { ok: false, error: "Invalid packed boxes" };
  }
  const allowed = new Set(opts.palette.map((b) => b.id));
  const paletteIndex = new Map(opts.palette.map((block, index) => [block.id, index + 1]));
  const warnings: string[] = [];
  let droppedNegative = 0;
  let droppedOutOfBounds = 0;
  const droppedUnknownTypeCounts = new Map<string, number>();
  const gridExtent = Number.isFinite(opts.gridSize)
    ? Math.min(Math.max(0, Math.floor(opts.gridSize)), MAX_VOXEL_COORDINATE + 1)
    : 0;
  const useLegacyCoordinateKeys = gridExtent <= LEGACY_COORDINATE_KEY_GRID_EXTENT;
  const makeOccupiedArray = (length: number) =>
    useLegacyCoordinateKeys ? new Uint32Array(length) : new Float64Array(length);
  const encodeOccupiedKey = useLegacyCoordinateKeys
    ? encodeLegacyPositionKey
    : encodeVoxelPositionKey;
  const decodeOccupiedKey = useLegacyCoordinateKeys
    ? decodeLegacyPositionKey
    : decodeVoxelPositionKey;

  // Sparse typed chunks keep coordinate dedupe outside V8's object heap
  const chunks = new Map<number, Uint8Array | Uint16Array>();
  let occupied = makeOccupiedArray(16_384);
  let occupiedCount = 0;
  const makeChunk = () =>
    opts.palette.length <= 255 ? new Uint8Array(16 ** 3) : new Uint16Array(16 ** 3);
  // keep the old 10-bit keys for <=1024 grids, wider worlds have up to 2048 chunks per axis
  const chunkKey = (x: number, y: number, z: number) =>
    useLegacyCoordinateKeys
      ? (x >> 4) | ((y >> 4) << 6) | ((z >> 4) << 12)
      : (x >> 4) + (y >> 4) * 2048 + (z >> 4) * 2048 ** 2;

  // Hard cap to prevent pathological expansions from primitives. We enforce this BEFORE building any huge intermediate arrays.
  const expansionBudget = Math.max(opts.maxBlocks * 2, 20000);
  let expandedCount = 0;
  const charge = (n: number) => {
    expandedCount += n;
    if (expandedCount > expansionBudget) {
      throw new Error(`Too many blocks after expanding primitives (${expandedCount})`);
    }
  };

  const bumpUnknownType = (rawType: string, count: number) => {
    const key = rawType.trim() ? rawType.trim().toLowerCase() : "(empty)";
    droppedUnknownTypeCounts.set(key, (droppedUnknownTypeCounts.get(key) ?? 0) + count);
  };

  const put = (xRaw: number, yRaw: number, zRaw: number, type: string) => {
    if (xRaw < 0 || yRaw < 0 || zRaw < 0) {
      droppedNegative += 1;
      return;
    }
    if (xRaw >= gridExtent || yRaw >= gridExtent || zRaw >= gridExtent) {
      droppedOutOfBounds += 1;
      return;
    }

    const x = clampInt(Math.trunc(xRaw), 0, gridExtent - 1);
    const y = clampInt(Math.trunc(yRaw), 0, gridExtent - 1);
    const z = clampInt(Math.trunc(zRaw), 0, gridExtent - 1);
    const encodedType = paletteIndex.get(type);
    if (encodedType === undefined) return;

    const key = chunkKey(x, y, z);
    let chunk = chunks.get(key);
    if (!chunk) {
      chunk = makeChunk();
      chunks.set(key, chunk);
    }
    const localIndex = (x & 15) | ((y & 15) << 4) | ((z & 15) << 8);
    if (chunk[localIndex] === 0) {
      if (occupiedCount >= opts.maxBlocks) {
        throw new Error(
          `Too many blocks (${occupiedCount + 1}) > maxBlocks (${opts.maxBlocks})`,
        );
      }
      if (occupiedCount === occupied.length) {
        const grown = makeOccupiedArray(occupied.length * 2);
        grown.set(occupied);
        occupied = grown;
      }
      occupied[occupiedCount] = encodeOccupiedKey(x, y, z);
      occupiedCount += 1;
    }
    chunk[localIndex] = encodedType;
  };

  try {
    const boxes = voxelBuildBoxes(build);
    const lines = build.lines ?? [];

    for (const box of boxes) {
      const xMin = Math.min(box.x1, box.x2);
      const xMax = Math.max(box.x1, box.x2);
      const yMin = Math.min(box.y1, box.y2);
      const yMax = Math.max(box.y1, box.y2);
      const zMin = Math.min(box.z1, box.z2);
      const zMax = Math.max(box.z1, box.z2);

      const vol = (xMax - xMin + 1) * (yMax - yMin + 1) * (zMax - zMin + 1);
      if (!Number.isFinite(vol) || vol <= 0) continue;
      charge(vol);

      const normalizedType = normalizeBlockType(box.type, allowed);
      if (!normalizedType) {
        bumpUnknownType(box.type, vol);
        continue;
      }

      for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
          for (let z2 = zMin; z2 <= zMax; z2++) {
            put(x, y, z2, normalizedType);
          }
        }
      }
    }

    for (const line of lines) {
      const x1 = line.from.x;
      const y1 = line.from.y;
      const z1 = line.from.z;
      const x2 = line.to.x;
      const y2 = line.to.y;
      const z2 = line.to.z;

      const dx = x2 - x1;
      const dy = y2 - y1;
      const dz = z2 - z1;
      const steps = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
      const len = Math.max(1, steps + 1);
      charge(len);

      const normalizedType = normalizeBlockType(line.type, allowed);
      if (!normalizedType) {
        bumpUnknownType(line.type, len);
        continue;
      }

      if (steps <= 0) {
        put(x1, y1, z1, normalizedType);
        continue;
      }

      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        // DDA line; duplicates are fine (deduped by key map)
        const x = Math.round(x1 + dx * t);
        const y = Math.round(y1 + dy * t);
        const z = Math.round(z1 + dz * t);
        put(x, y, z, normalizedType);
      }
    }

    // Explicit blocks last so they can override primitives at the same coordinate.
    const blocks = build.blocks;
    charge(blocks.length);
    for (const b of blocks) {
      const normalizedType = normalizeBlockType(b.type, allowed);
      if (!normalizedType) {
        bumpUnknownType(b.type, 1);
        continue;
      }
      put(b.x, b.y, b.z, normalizedType);
    }
    if (build.packed) {
      const packed = build.packed;
      charge(packed.count);
      const types = packed.typeNames.map((type) => normalizeBlockType(type, allowed));
      for (let index = 0; index < packed.count; index += 1) {
        const typeId = packed.typeIds[index]!;
        const type = types[typeId];
        if (!type) bumpUnknownType(packed.typeNames[typeId]!, 1);
        else put(packed.positions[index * 3]!, packed.positions[index * 3 + 1]!, packed.positions[index * 3 + 2]!, type);
      }
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Failed to expand primitives" };
  }

  if (droppedNegative > 0)
    warnings.push(`Dropped ${droppedNegative} blocks with negative coordinates`);
  if (droppedOutOfBounds > 0)
    warnings.push(`Dropped ${droppedOutOfBounds} blocks outside the grid bounds`);

  if (droppedUnknownTypeCounts.size > 0) {
    const top = Array.from(droppedUnknownTypeCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    for (const [t, count] of top) {
      warnings.push(`Dropped unknown block type: ${t} (${count})`);
    }
    const remaining = droppedUnknownTypeCounts.size - top.length;
    if (remaining > 0) warnings.push(`Dropped ${remaining} additional unknown block types`);
  }

  if (releaseInput) {
    build.blocks.length = 0;
    if (build.boxes) build.boxes.length = 0;
    if (build.lines) build.lines.length = 0;
    delete build.packed;
    delete build.packedBoxes;
  }
  const packed = opts.output === "packed" ? createPackedVoxelBlocks(occupiedCount) : undefined;
  const packedTypeIds = packed ? new Int32Array(opts.palette.length).fill(-1) : undefined;
  const blocks: VoxelBlock[] = packed ? [] : new Array(occupiedCount);
  for (let index = 0; index < occupiedCount; index += 1) {
    const key = occupied[index]!;
    const [x, y, z] = decodeOccupiedKey(key);
    const key2 = chunkKey(x, y, z);
    const localIndex = (x & 15) | ((y & 15) << 4) | ((z & 15) << 8);
    const paletteId = (chunks.get(key2)?.[localIndex] ?? 1) - 1;
    const type = opts.palette[paletteId]!.id;
    if (packed) {
      let typeId = packedTypeIds![paletteId]!;
      if (typeId < 0) {
        typeId = packed.typeNames.length;
        packed.typeNames.push(type);
        packedTypeIds![paletteId] = typeId;
      }
      packed.positions[index * 3] = x;
      packed.positions[index * 3 + 1] = y;
      packed.positions[index * 3 + 2] = z;
      packed.typeIds[index] = typeId;
    } else {
      blocks[index] = { x, y, z, type };
    }
  }

  const normalizedBuild: RenderableVoxelBuild = { version: "1.0", blocks };
  if (packed) {
    packed.count = occupiedCount;
    normalizedBuild.packed = packed;
  }
  return { ok: true, value: { build: normalizedBuild, warnings } };
}

export function validateVoxelBuildSpec(
  build: RenderableVoxelBuild,
  opts: ValidateVoxelOptions & { output?: "objects" },
): VoxelValidationResult<Omit<VoxelBuild, "packed">>;
export function validateVoxelBuildSpec(
  build: RenderableVoxelBuild,
  opts: ValidateVoxelOptions,
): VoxelValidationResult;
export function validateVoxelBuildSpec(
  build: RenderableVoxelBuild,
  opts: ValidateVoxelOptions,
): VoxelValidationResult {
  return validateVoxelBuildSpecInternal(build, opts, false);
}

export function validateVoxelBuild(
  input: unknown,
  opts: ValidateVoxelOptions & { output?: "objects" },
): VoxelValidationResult<Omit<VoxelBuild, "packed">>;
export function validateVoxelBuild(
  input: unknown,
  opts: ValidateVoxelOptions,
): VoxelValidationResult;
export function validateVoxelBuild(
  input: unknown,
  opts: ValidateVoxelOptions,
): VoxelValidationResult {
  const parsed = parseVoxelBuildSpec(input);
  if (!parsed.ok) return parsed;
  return validateVoxelBuildSpec(parsed.value, opts);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPoint(value: unknown): boolean {
  return (
    isRecord(value) &&
    Number.isInteger(value.x) &&
    Number.isInteger(value.y) &&
    Number.isInteger(value.z)
  );
}

export function parseOwnedVoxelBuildSpec(
  input: unknown,
): { ok: true; value: RenderableVoxelBuild } | { ok: false; error: string } {
  if (!isRecord(input) || input.version !== "1.0" || !Array.isArray(input.blocks)) {
    return { ok: false, error: "Build must contain version 1.0 and a blocks list" };
  }
  for (let index = 0; index < input.blocks.length; index += 1) {
    const block = input.blocks[index];
    if (!isPoint(block) || typeof block.type !== "string" || !block.type) {
      return { ok: false, error: `Invalid block at index ${index}` };
    }
  }
  if (input.boxes !== undefined) {
    if (!Array.isArray(input.boxes)) return { ok: false, error: "Boxes must be a list" };
    for (let index = 0; index < input.boxes.length; index += 1) {
      const box = input.boxes[index];
      if (
        !isRecord(box) ||
        !Number.isInteger(box.x1) ||
        !Number.isInteger(box.y1) ||
        !Number.isInteger(box.z1) ||
        !Number.isInteger(box.x2) ||
        !Number.isInteger(box.y2) ||
        !Number.isInteger(box.z2) ||
        typeof box.type !== "string" ||
        !box.type
      ) {
        return { ok: false, error: `Invalid box at index ${index}` };
      }
    }
  }
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines)) return { ok: false, error: "Lines must be a list" };
    for (let index = 0; index < input.lines.length; index += 1) {
      const line = input.lines[index];
      if (
        !isRecord(line) ||
        !isPoint(line.from) ||
        !isPoint(line.to) ||
        typeof line.type !== "string" ||
        !line.type
      ) {
        return { ok: false, error: `Invalid line at index ${index}` };
      }
    }
  }
  if (input.packed !== undefined && !isPackedVoxelBlocks(input.packed)) {
    return { ok: false, error: "Invalid packed blocks" };
  }
  if (input.packedBoxes !== undefined && !isPackedVoxelBoxes(input.packedBoxes)) {
    return { ok: false, error: "Invalid packed boxes" };
  }
  return { ok: true, value: input as RenderableVoxelBuild };
}

// Large uploaded builds are already owned by the worker, so avoid Zod's deep copy
export function validateOwnedVoxelBuild(
  input: unknown,
  opts: ValidateVoxelOptions & { output?: "objects" },
): VoxelValidationResult<Omit<VoxelBuild, "packed">>;
export function validateOwnedVoxelBuild(
  input: unknown,
  opts: ValidateVoxelOptions,
): VoxelValidationResult;
export function validateOwnedVoxelBuild(
  input: unknown,
  opts: ValidateVoxelOptions,
): VoxelValidationResult {
  const parsed = parseOwnedVoxelBuildSpec(input);
  if (!parsed.ok) return parsed;
  return validateVoxelBuildSpecInternal(parsed.value, opts, true);
}
