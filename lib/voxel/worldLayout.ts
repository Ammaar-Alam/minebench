import { MAX_VOXEL_COORDINATE } from "@/lib/voxel/coordinateKeys";
import type { VoxelPoint } from "@/lib/voxel/types";

// how large worlds are cut up, apart from the manifest schemas so workers stay small
export const VOXEL_WORLD_MAX_GRID_SIZE = MAX_VOXEL_COORDINATE + 1;
export const VOXEL_WORLD_MIXED_LEAF_SIZE = 64;
// regions in one cube of this size share a mesh, imports are split along the same lines
export const VOXEL_WORLD_BATCH_SIZE = 512;

export const worldBatchCorner = (origin: VoxelPoint): VoxelPoint => ({
  x: Math.floor(origin.x / VOXEL_WORLD_BATCH_SIZE) * VOXEL_WORLD_BATCH_SIZE,
  y: Math.floor(origin.y / VOXEL_WORLD_BATCH_SIZE) * VOXEL_WORLD_BATCH_SIZE,
  z: Math.floor(origin.z / VOXEL_WORLD_BATCH_SIZE) * VOXEL_WORLD_BATCH_SIZE,
});
