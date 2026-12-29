import type { VoxelMeshPayload } from "@/lib/voxel/meshTypes";
import type { VoxelWorldBounds, VoxelWorldPalette } from "@/lib/voxel/world";

// messages between pages and column workers, apart from the work so pages stay small

// taller builds do not fit a column grid
export const MAX_COLUMN_HEIGHT = 1024;

export type ColumnBounds = { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number };

export type BoxRangeResult = {
  // rows per column in paint order
  columns: Array<{ column: number; rows: Uint32Array }>;
  bounds: ColumnBounds | null;
  droppedNegative: number;
  droppedOutOfBounds: number;
  droppedUnknown: Array<[string, number]>;
  sha256: ArrayBuffer;
};

export type ColumnRegion = { bounds: VoxelWorldBounds; blockCount: number; bytes: Uint8Array };
export type WorldInterior = {
  payload: VoxelMeshPayload | null;
  // open cells on each side of the region as [u, v, width, height], in WORLD_QUAD_SIDES order
  openings: number[][];
};

// raise when regions, light or simplified meshes come out different
// saved imports still open with the old ones otherwise
export const COLUMN_IMPORT_VERSION = 1;
export type WorldColumnPart = { offset: number; byteSize: number };
type WorldColumnParts = {
  // every part of the column back to back
  bytes: Blob;
  regions: Array<Omit<ColumnRegion, "bytes"> & { part: WorldColumnPart }>;
  batches: Array<{ bounds: VoxelWorldBounds; blockCount: number; part: WorldColumnPart; detail: Array<{ scale: number; part: WorldColumnPart }> }>;
};

export type WorldColumnTasks = {
  parse: { input: { source: Blob; start: number; end: number; gridSize: number }; output: BoxRangeResult };
  column: { input: { column: number; rows: Uint32Array[]; root: ColumnBounds }; output: WorldColumnParts };
  interior: { input: { bytes: Uint8Array }; output: WorldInterior };
  mesh: { input: { bytes: Uint8Array }; output: VoxelMeshPayload };
};
export type TaskName = keyof WorldColumnTasks;
export type WorldColumnRequest = { [Name in TaskName]: { task: Name; palette: VoxelWorldPalette; input: WorldColumnTasks[Name]["input"] } }[TaskName];
export type WorldColumnResponse = { output: WorldColumnTasks[TaskName]["output"] } | { error: string; unsupported: boolean };

// the file needs the general parser
export class SourceFormatError extends Error {}

export function collectBuffers(value: unknown, buffers = new Set<ArrayBuffer>()): Set<ArrayBuffer> {
  if (value instanceof ArrayBuffer) buffers.add(value);
  else if (ArrayBuffer.isView(value)) buffers.add(value.buffer as ArrayBuffer);
  else if (value && typeof value === "object" && !(value instanceof Blob)) {
    for (const child of Object.values(value)) if (typeof child === "object") collectBuffers(child, buffers);
  }
  return buffers;
}
