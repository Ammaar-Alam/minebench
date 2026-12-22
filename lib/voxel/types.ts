export type VoxelBlock = {
  x: number;
  y: number;
  z: number;
  type: string;
};

export type VoxelPoint = {
  x: number;
  y: number;
  z: number;
};

export type VoxelBox = {
  x1: number;
  y1: number;
  z1: number;
  x2: number;
  y2: number;
  z2: number;
  type: string;
};

export type VoxelLine = {
  from: VoxelPoint;
  to: VoxelPoint;
  type: string;
};

// Blocks cost roughly 80 bytes each as JS objects and 8 bytes each in typed
// arrays, plus one shared palette. Stream chunks are written directly into
// these arrays so their parsed objects can be released instead of retained for
// the lifetime of the lane.
export type PackedVoxelBlocks = {
  // x, y, z interleaved
  positions: Int16Array;
  typeIds: Uint16Array;
  typeNames: string[];
  // filled entries, which is below the array capacity while a stream is in flight
  count: number;
};

export type PackedVoxelBoxChunk = {
  start: number;
  // x1, y1, z1, x2, y2, z2 interleaved
  coordinates: Int16Array | Float64Array;
  typeIds: Uint16Array;
  count: number;
};

export type PackedVoxelBoxes = {
  chunks: PackedVoxelBoxChunk[];
  typeNames: string[];
  count: number;
};

export type VoxelBuild = {
  version: "1.0";
  boxes?: VoxelBox[];
  packedBoxes?: PackedVoxelBoxes;
  lines?: VoxelLine[];
  blocks: VoxelBlock[];
  packed?: PackedVoxelBlocks;
};
