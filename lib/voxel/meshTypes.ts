import type * as THREE from "three";
import type { SerializedMeshBucket } from "@/lib/voxel/meshBuckets";
import type { PackedVoxelBlocks } from "@/lib/voxel/types";

export type WorldQuadAnchor = [number, number, number];

export type WorldSurfaceTilePage = {
  quads: Uint32Array;
  texels: Uint32Array;
  width: number;
  height: number;
  // tiles whose textures have holes
  cutout?: boolean;
  // cells hold plain colors instead of atlas tiles
  colors?: boolean;
};

export type WorldQuadTransparentDepthPayload = {
  quads: Uint32Array | null;
  surfaces: WorldSurfaceTilePage[];
};

export type WorldQuadPayload = {
  anchor: WorldQuadAnchor;
  opaque: Uint32Array | null;
  cutout: Uint32Array | null;
  transparent: Uint32Array | null;
  water: Uint32Array | null;
  emissive: Uint32Array | null;
  surfaces?: WorldSurfaceTilePage[];
  transparentDepth?: WorldQuadTransparentDepthPayload;
};

export type SerializedBuildBounds = {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  radius: number;
};

export type VoxelMeshPayload = {
  opaque: SerializedMeshBucket | null;
  cutout: SerializedMeshBucket | null;
  transparent: SerializedMeshBucket | null;
  water: SerializedMeshBucket | null;
  emissive: SerializedMeshBucket | null;
  worldQuads?: WorldQuadPayload;
  bounds: SerializedBuildBounds;
  filteredBlockCount: number;
};

export type VoxelMeshFacts = {
  blocks: PackedVoxelBlocks;
  visibilityMasks: Uint8Array;
  ambientOcclusion: Uint8Array;
  visibleFaceCount: number;
  filteredBlockCount: number;
};

export type VoxelGroup = {
  group: THREE.Group;
  dispose: () => void;
  bounds: { box: THREE.Box3; center: THREE.Vector3; radius: number };
  stats: { blockCount: number };
};
