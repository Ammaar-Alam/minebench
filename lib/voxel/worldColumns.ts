import { getRenderKind } from "@/lib/blocks/registry";
import type { SpatialBlockLookup } from "@/lib/voxel/ambientOcclusion";
import { BLOCK_LIGHT_MAX_LEVEL } from "@/lib/voxel/blockLight";
import { grow } from "@/lib/voxel/meshBuckets";
import type { VoxelMeshPayload } from "@/lib/voxel/meshTypes";
import { createPackedVoxelBlocks, reservePackedVoxelBlocks } from "@/lib/voxel/packedBlocks";
import { isVoxelOccluder } from "@/lib/voxel/renderVisibility";
import type { VoxelPoint } from "@/lib/voxel/types";
import type { VoxelWorldBounds } from "@/lib/voxel/world";
import { dropSkyLight, spreadLamps, spreadSkyLight, wordsOf } from "@/lib/voxel/worldColumnLight";
import type { ColumnBounds, ColumnRegion, WorldInterior } from "@/lib/voxel/worldColumnMessages";
import { COLUMNS_PER_AXIS, forEachBox, PAD, PADDED, ROW_WORDS } from "@/lib/voxel/worldColumnSource";
import { VOXEL_WORLD_BATCH_SIZE as COLUMN_SIZE, VOXEL_WORLD_MIXED_LEAF_SIZE as LEAF } from "@/lib/voxel/worldLayout";
import { buildCompactMeshPayload } from "@/lib/voxel/worldMeshSource";
import { WORLD_QUAD_SIDES } from "@/lib/voxel/worldQuadData";
import { forEachMergedRect } from "@/lib/voxel/worldRegionMesh";
import { addSkyLight, AIR_CODES, createCells, decodeWorldCells, encodeWorldCells, type CellGrid } from "@/lib/voxel/worldRegionParts";

const LEAVES = COLUMN_SIZE / LEAF;

type ColumnBatch = { bounds: VoxelWorldBounds; blockCount: number; payload: VoxelMeshPayload };

// one column at a time runs in a worker, so its grid is reused instead of piling up for the garbage collector
let columnBuffer: ArrayBuffer | undefined;

function codeOccluders(codes: readonly number[], paletteIds: readonly string[]): Uint8Array {
  return Uint8Array.from(codes, (id, code) => code >= AIR_CODES && isVoxelOccluder(paletteIds[id]!) ? 1 : 0);
}

const isLamp = (id: string) => getRenderKind(id) === "emissive";

// lamp light by code, open air holds its own level
function codeLevels(codes: readonly number[], paletteIds: readonly string[]): Uint8Array {
  return Uint8Array.from(codes, (id, code) => code < AIR_CODES ? code : isLamp(paletteIds[id]!) ? BLOCK_LIGHT_MAX_LEVEL : 0);
}

class CellLookup implements SpatialBlockLookup {
  private readonly cells: Uint8Array | Uint16Array;
  private readonly mask: number;
  private readonly codes: Int32Array;

  constructor(private readonly grid: CellGrid, private readonly base: number, private readonly levels: Uint8Array) {
    this.cells = grid.cells;
    this.mask = grid.lit - 1;
    this.codes = Int32Array.from(grid.codes).fill(-1, 0, AIR_CODES);
  }

  // blocks that light passes get what their brightest neighbor leaves them
  light(x: number, y: number, z: number): number {
    const { cells, mask, levels, grid: { width, depth } } = this;
    const index = this.base + (y * depth + z) * width + x;
    const code = cells[index]! & mask;
    if (code < AIR_CODES) return code;
    const column = index % width, row = Math.floor(index / width) % depth, layer = width * depth;
    const at = (next: number) => levels[cells[next]! & mask]!;
    return Math.max(1, at(index), at(index + layer), at(index - layer),
      column > 0 ? at(index - 1) : 0, column < width - 1 ? at(index + 1) : 0,
      row > 0 ? at(index - width) : 0, row < depth - 1 ? at(index + width) : 0) - 1;
  }

  get(x: number, y: number, z: number): number {
    return this.codes[this.cells[this.base + (y * this.grid.depth + z) * this.grid.width + x]! & this.mask]!;
  }
}

// exterior faces touch a cell the sky reaches, the rest only show from inside
function meshCells(
  grid: CellGrid,
  base: number,
  size: VoxelPoint,
  paletteIds: string[],
  exterior: boolean,
): VoxelMeshPayload | null {
  const { cells, lit, width } = grid;
  const layer = width * grid.depth;
  const mask = lit - 1;
  const wanted = exterior ? lit : 0;
  const occluders = codeOccluders(grid.codes, paletteIds);
  const packed = createPackedVoxelBlocks(4096);
  let faces = new Uint8Array(4096);
  const { words, perWord, litWord } = wordsOf(grid);
  for (let y = 0; y < size.y; y += 1) for (let z = 0; z < size.z; z += 1) {
    let index = base + ((y + 1) * grid.depth + z + 1) * width + 1;
    for (let x = 0; x < size.x; x += 1, index += 1) {
      const code = cells[index]! & mask;
      if (code < AIR_CODES) {
        while (index % perWord === perWord - 1 && x + perWord < size.x && (words[(index + 1) / perWord]! & ~litWord) === 0) {
          x += perWord;
          index += perWord;
        }
        continue;
      }
      const east = cells[index + 1]!, west = cells[index - 1]!;
      const north = cells[index - width]!, south = cells[index + width]!;
      const up = cells[index + layer]!, down = cells[index - layer]!;
      let visible = 0;
      if ((east & lit) === wanted && (east & mask) !== code && !occluders[east & mask]) visible |= 1;
      if ((west & lit) === wanted && (west & mask) !== code && !occluders[west & mask]) visible |= 2;
      if ((north & lit) === wanted && (north & mask) !== code && !occluders[north & mask]) visible |= 4;
      if ((south & lit) === wanted && (south & mask) !== code && !occluders[south & mask]) visible |= 8;
      if ((up & lit) === wanted && (up & mask) !== code && !occluders[up & mask]) visible |= 16;
      if ((down & lit) === wanted && (down & mask) !== code && !occluders[down & mask]) visible |= 32;
      if (visible === 0) continue;
      const count = packed.count;
      if (count === faces.length) {
        reservePackedVoxelBlocks(packed, count * 2);
        faces = grow(faces, count * 2, count);
      }
      packed.positions[count * 3] = x;
      packed.positions[count * 3 + 1] = y;
      packed.positions[count * 3 + 2] = z;
      packed.typeIds[count] = code - AIR_CODES;
      faces[count] = visible;
      packed.count += 1;
    }
  }
  if (packed.count === 0 && !exterior) return null;
  packed.typeNames = grid.codes.slice(AIR_CODES).map((id) => paletteIds[id]!);
  const table = new CellLookup(grid, base, codeLevels(grid.codes, paletteIds));
  return buildCompactMeshPayload(packed, paletteIds, { size, cells: { visibilityMasks: faces, table } }, true);
}

// regions and batches in createWorldMeshBatches order, scenes pair them by index
// both are saved, see COLUMN_IMPORT_VERSION
export function buildWorldColumn(
  column: number,
  chunks: readonly Uint32Array[],
  root: ColumnBounds,
  paletteIds: string[],
): { regions: ColumnRegion[]; batches: ColumnBatch[] } {
  const left = (column % COLUMNS_PER_AXIS) * COLUMN_SIZE;
  const front = Math.floor(column / COLUMNS_PER_AXIS) * COLUMN_SIZE;
  let minY = Infinity;
  let maxY = -1;
  let occupied = false;
  const codeOf = new Uint16Array(paletteIds.length + 1);
  const codes = new Array<number>(AIR_CODES).fill(0);
  for (const rows of chunks) forEachBox(rows, (x1, y1, z1, x2, y2, z2, material) => {
    if (y1 < minY) minY = y1;
    if (y2 > maxY) maxY = y2;
    if (codeOf[material] === 0) {
      codeOf[material] = codes.length;
      codes.push(material - 1);
    }
    occupied ||= x1 < PAD + COLUMN_SIZE && x2 >= PAD && z1 < PAD + COLUMN_SIZE && z2 >= PAD;
  });
  if (!occupied) return { regions: [], batches: [] };

  const height = maxY - minY + 3;
  const layer = PADDED * PADDED;
  const grid: CellGrid = { ...createCells(layer * height, codes.length, columnBuffer), width: PADDED, depth: PADDED, codes };
  const { cells } = grid;
  columnBuffer = cells.buffer as ArrayBuffer;
  const leafRows = Math.ceil((maxY + 1) / LEAF);
  const leafCounts = new Uint32Array(LEAVES * LEAVES * leafRows);
  const forEachLeaf = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, visit: (leaf: number) => void) => {
    // boxes touching a leaf from outside are part of its border
    const first = (low: number) => Math.max(0, Math.floor((low - 1) / LEAF));
    const last = (high: number, count: number) => Math.min(count - 1, Math.floor((high + 1) / LEAF));
    for (let y = first(y1); y <= last(y2, leafRows); y += 1) for (let z = first(z1 - PAD); z <= last(z2 - PAD, LEAVES); z += 1) {
      for (let x = first(x1 - PAD); x <= last(x2 - PAD, LEAVES); x += 1) visit((y * LEAVES + z) * LEAVES + x);
    }
  };
  for (const rows of chunks) forEachBox(rows, (x1, y1, z1, x2, y2, z2, material) => {
    const code = codeOf[material]!;
    const wide = x2 - x1 > 16;
    for (let y = y1 - minY + 1; y <= y2 - minY + 1; y += 1) for (let z = z1; z <= z2; z += 1) {
      const start = (y * PADDED + z) * PADDED;
      if (wide) cells.fill(code, start + x1, start + x2 + 1);
      else for (let x = x1; x <= x2; x += 1) cells[start + x] = code;
    }
    forEachLeaf(x1, y1, z1, x2, y2, z2, (leaf) => { leafCounts[leaf]! += 1; });
  });

  const occluders = codeOccluders(codes, paletteIds);
  const levels = codeLevels(codes, paletteIds);
  const blocksLight = Uint8Array.from(codes, (id, code) => {
    if (code < AIR_CODES) return 0;
    if (occluders[code]) return 1;
    return paletteIds[id] !== "water" && getRenderKind(paletteIds[id]!) === "transparent" ? 2 : 0;
  });
  dropSkyLight(grid, height, blocksLight);

  const lamps: number[] = [];
  for (const rows of chunks) forEachBox(rows, (x1, y1, z1, x2, y2, z2, material) => {
    const code = codeOf[material]!;
    if (levels[code] === 0) return;
    for (let y = y1 - minY + 1; y <= y2 - minY + 1; y += 1) for (let z = z1; z <= z2; z += 1) {
      const start = (y * PADDED + z) * PADDED;
      // a later box can have replaced the lamp, and buried ones light nothing
      for (let cell = start + x1; cell <= start + x2; cell += 1) if ((cells[cell]! & (grid.lit - 1)) === code &&
        (cells[cell - 1] === 0 || cells[cell + 1] === 0 || cells[cell - PADDED] === 0 || cells[cell + PADDED] === 0 || cells[cell - layer] === 0 || cells[cell + layer] === 0)) lamps.push(cell);
    }
  });
  spreadLamps(grid, height, Object.assign([], { [BLOCK_LIGHT_MAX_LEVEL]: lamps }));
  spreadSkyLight(grid, height, blocksLight);

  const leafBoxes = new Array<Uint32Array | undefined>(leafCounts.length);
  const leafUsed = new Uint32Array(leafCounts.length);
  for (const rows of chunks) forEachBox(rows, (x1, y1, z1, x2, y2, z2, _material, row) => {
    forEachLeaf(x1, y1, z1, x2, y2, z2, (leaf) => {
      const target = leafBoxes[leaf] ??= new Uint32Array(leafCounts[leaf]! * ROW_WORDS);
      const offset = leafUsed[leaf]!;
      for (let word = 0; word < ROW_WORDS; word += 1) target[offset + word] = rows[row + word]!;
      leafUsed[leaf] = offset + ROW_WORDS;
    });
  });

  const regions: ColumnRegion[] = [];
  const batches: ColumnBatch[] = [];
  for (let batchRow = 0; batchRow < leafRows; batchRow += LEAVES) {
    let batch: { bounds: ColumnBounds; blockCount: number } | null = null;
    for (let leaf = batchRow * LEAVES * LEAVES; leaf < Math.min(leafRows, batchRow + LEAVES) * LEAVES * LEAVES; leaf += 1) {
      const x = left + (leaf % LEAVES) * LEAF;
      const z = front + (Math.floor(leaf / LEAVES) % LEAVES) * LEAF;
      const y = Math.floor(leaf / (LEAVES * LEAVES)) * LEAF;
      const area = {
        x1: Math.max(x, root.x1), y1: Math.max(y, minY), z1: Math.max(z, root.z1),
        x2: Math.min(x + LEAF - 1, root.x2), y2: Math.min(y + LEAF - 1, maxY), z2: Math.min(z + LEAF - 1, root.z2),
      };
      if (area.x1 > area.x2 || area.y1 > area.y2 || area.z1 > area.z2) continue;
      const middle = (((area.y1 + area.y2) >> 1) - minY + 1) * layer
        + (((area.z1 + area.z2) >> 1) - front + PAD) * PADDED + ((area.x1 + area.x2) >> 1) - left + PAD;
      // air the sky reaches needs no region, enclosed air keeps the rooms around it connected
      const enclosed = cells[middle]! < grid.lit;
      if (!leafBoxes[leaf] && !enclosed) continue;
      const region = encodeRegion(grid, area, leafBoxes[leaf] ?? new Uint32Array(), { left, front, minY }, paletteIds, occluders, levels, enclosed);
      leafBoxes[leaf] = undefined;
      if (!region) continue;
      regions.push(region);
      if (!batch) batch = { bounds: { ...area }, blockCount: 0 };
      batch.blockCount += region.blockCount;
      batch.bounds.x1 = Math.min(batch.bounds.x1, area.x1); batch.bounds.x2 = Math.max(batch.bounds.x2, area.x2);
      batch.bounds.y1 = Math.min(batch.bounds.y1, area.y1); batch.bounds.y2 = Math.max(batch.bounds.y2, area.y2);
      batch.bounds.z1 = Math.min(batch.bounds.z1, area.z1); batch.bounds.z2 = Math.max(batch.bounds.z2, area.z2);
    }
    if (!batch?.blockCount) continue;
    const bounds = toWorldBounds(batch.bounds);
    const base = ((batch.bounds.y1 - minY) * PADDED + batch.bounds.z1 - front + PAD - 1) * PADDED + batch.bounds.x1 - left + PAD - 1;
    batches.push({ bounds, blockCount: batch.blockCount, payload: meshCells(grid, base, bounds.size, paletteIds, true)! });
  }
  return { regions, batches };
}

function toWorldBounds(bounds: ColumnBounds): VoxelWorldBounds {
  return {
    origin: { x: bounds.x1, y: bounds.y1, z: bounds.z1 },
    size: { x: bounds.x2 - bounds.x1 + 1, y: bounds.y2 - bounds.y1 + 1, z: bounds.z2 - bounds.z1 + 1 },
  };
}

function encodeRegion(
  grid: CellGrid,
  area: ColumnBounds,
  rows: Uint32Array,
  origin: { left: number; front: number; minY: number },
  paletteIds: string[],
  occluders: Uint8Array,
  levels: Uint8Array,
  keepEmpty: boolean,
): ColumnRegion | null {
  const { cells, lit } = grid;
  const mask = lit - 1;
  const bounds = toWorldBounds(area);
  const { size } = bounds;
  const width = size.x + 2, height = size.y + 2, depth = size.z + 2;
  const base = ((area.y1 - origin.minY) * PADDED + area.z1 - origin.front + PAD - 1) * PADDED + area.x1 - origin.left + PAD - 1;

  let blockCount = 0;
  const previous = new Uint8Array(width * depth);
  let runs = new Uint32Array(256);
  let runCount = 0;
  let run = 0;
  let changed = 0;
  // solid cells keep the value below them so walls and floors cost nothing
  const keeps = new Uint8Array(lit * 2);
  for (let value = 0; value < keeps.length; value += 1) keeps[value] = occluders[value & mask] ?? 0;
  for (let y = 0; y < height; y += 1) for (let z = 0; z < depth; z += 1) {
    const start = base + (y * PADDED + z) * PADDED;
    const inside = y > 0 && y < height - 1 && z > 0 && z < depth - 1;
    for (let x = 0, cell = z * width; x < width; x += 1, cell += 1) {
      const value = cells[start + x]!;
      if (inside && (value & mask) >= AIR_CODES && x > 0 && x < width - 1) blockCount += 1;
      let difference = 0;
      if (keeps[value] === 0) {
        const next = value >= lit ? 1 : 0;
        difference = next ^ previous[cell]!;
        previous[cell] = next;
      }
      if (difference === changed) run += 1;
      else {
        runs = grow(runs, runCount + 1, runCount);
        runs[runCount++] = run;
        run = 1;
        changed = difference;
      }
    }
  }
  if (blockCount === 0 && !keepEmpty) return null;

  // light that no brighter cell in here explains comes from outside
  const lamps: number[] = [];
  for (let y = 0; y < height; y += 1) for (let z = 0; z < depth; z += 1) {
    const start = base + (y * PADDED + z) * PADDED;
    const edge = y === 0 || y === height - 1 || z === 0 || z === depth - 1;
    for (let x = 0; x < width; x += edge ? 1 : width - 1) {
      const index = start + x;
      const level = cells[index]! & mask;
      if (level === 0 || level >= AIR_CODES) continue;
      const brighter = (next: number) => levels[cells[next]! & mask]! > level;
      if ((x > 0 && brighter(index - 1)) || (x < width - 1 && brighter(index + 1)) ||
        (z > 0 && brighter(index - PADDED)) || (z < depth - 1 && brighter(index + PADDED)) ||
        (y > 0 && brighter(index - PADDED * PADDED)) || (y < height - 1 && brighter(index + PADDED * PADDED))) continue;
      lamps.push((((y * depth + z) * width + x) << 4) | level);
    }
  }

  const names: string[] = [];
  const nameOf = new Uint16Array(paletteIds.length + 1);
  const boxes = new Uint32Array(rows.length / ROW_WORDS * 2);
  const shiftX = origin.left - PAD - area.x1 + 1;
  const shiftZ = origin.front - PAD - area.z1 + 1;
  let words = 0;
  forEachBox(rows, (left, bottom, front, right, top, back, material) => {
    const x1 = Math.max(0, left + shiftX), x2 = Math.min(width - 1, right + shiftX);
    const y1 = Math.max(0, bottom - area.y1 + 1), y2 = Math.min(height - 1, top - area.y1 + 1);
    const z1 = Math.max(0, front + shiftZ), z2 = Math.min(depth - 1, back + shiftZ);
    if (x1 > x2 || y1 > y2 || z1 > z2) return;
    if (nameOf[material] === 0) {
      names.push(paletteIds[material - 1]!);
      nameOf[material] = names.length;
    }
    boxes[words] = x1 | (y1 << 7) | (z1 << 14) | (x2 << 21);
    boxes[words + 1] = y2 | (z2 << 7) | (nameOf[material]! << 14);
    words += 2;
  });
  const bytes = encodeWorldCells({ names, size, blockCount, boxes: boxes.subarray(0, words), runs: runs.subarray(0, runCount), lamps });
  return { bounds, blockCount, bytes };
}

export function buildWorldInterior(bytes: Uint8Array, paletteIds: string[]): WorldInterior {
  const { grid, names, size, runs, lamps } = decodeWorldCells(bytes);
  const paletteIndex = new Map(paletteIds.map((id, index) => [id, index]));
  grid.codes = [...new Array<number>(AIR_CODES).fill(0), ...names.map((name) => {
    const index = paletteIndex.get(name);
    if (index === undefined) throw new Error("World region has an unknown block");
    return index;
  })];
  const { cells, lit, width, depth } = grid;
  const layer = width * depth;
  const occluders = codeOccluders(grid.codes, paletteIds);
  const levels = codeLevels(grid.codes, paletteIds);
  const starts: number[][] = Array.from({ length: AIR_CODES }, () => []);
  for (const lamp of lamps) starts[lamp & 15]!.push(lamp >>> 4);
  for (let index = 0; index < cells.length; index += 1) if (levels[cells[index]!] === BLOCK_LIGHT_MAX_LEVEL) starts[BLOCK_LIGHT_MAX_LEVEL]!.push(index);
  spreadLamps(grid, size.y + 2, starts);
  addSkyLight(grid, runs);
  const dark = (index: number) => cells[index]! < lit && !occluders[cells[index]!];
  const strides = { x: 1, y: layer, z: width };
  const openings = WORLD_QUAD_SIDES.map(({ positive, normal, u: uAxis, v: vAxis }) => {
    const columns = size[uAxis], rows = size[vAxis];
    const corner = layer + width + 1 + (positive ? (size[normal] - 1) * strides[normal] : 0);
    const step = positive ? strides[normal] : -strides[normal];
    const open: number[] = [];
    for (let v = 0; v < rows; v += 1) for (let u = 0; u < columns; u += 1) {
      const index = corner + u * strides[uAxis] + v * strides[vAxis];
      if (dark(index) && (occluders[cells[index + step]! & (lit - 1)] || dark(index + step))) open.push(v * columns + u);
    }
    const rects: number[] = [];
    forEachMergedRect(open, columns, rows, new Uint8Array(columns * rows), (...rect) => rects.push(...rect));
    return rects;
  });
  return { payload: meshCells(grid, 0, size, paletteIds, false), openings };
}
