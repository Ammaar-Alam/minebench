import assert from "node:assert/strict";
import { prepareArenaBuildFromBuild } from "../../../lib/arena/buildArtifacts";
import { encodeMeshSnapshotArtifact } from "../../../lib/arena/buildSnapshotArtifacts";
import type { VoxelBlock } from "../../../lib/voxel/types";
import { getPalette } from "../../../lib/blocks/palettes";
import { buildMeshPayload } from "../../../lib/voxel/mesh.worker";
import { decodeMeshArtifact, encodeMeshArtifact } from "../../../lib/voxel/meshArtifact";
import { packVoxelBlocks } from "../../../lib/voxel/packedBlocks";
import { encodeWorldMeshPayload } from "../../../lib/voxel/worldMesh";
import { buildCompactMeshPayload } from "../../../lib/voxel/worldMeshSource";

function cube(size: number, keep: (x: number, y: number, z: number) => boolean): VoxelBlock[] {
  const blocks: VoxelBlock[] = [];
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let z = 0; z < size; z += 1) {
        if (keep(x, y, z)) blocks.push({ x, y, z, type: "stone" });
      }
    }
  }
  return blocks;
}

function meshOf(blocks: VoxelBlock[]) {
  const prepared = prepareArenaBuildFromBuild(
    {
      id: "mesh-build",
      gridSize: 64,
      palette: "simple",
      blockCount: blocks.length,
      voxelByteSize: null,
      voxelCompressedByteSize: null,
      voxelSha256: null,
      voxelData: null,
      voxelStorageBucket: null,
      voxelStoragePath: null,
      voxelStorageEncoding: null,
    },
    { version: "1.0", blocks },
  );
  const payload = decodeMeshArtifact(encodeMeshSnapshotArtifact(prepared));
  let faces = 0;
  for (const quads of [payload.worldQuads!.opaque, ...(payload.worldQuads!.surfaces ?? []).map((page) => page.quads)]) {
    for (let offset = 0; offset < (quads?.length ?? 0); offset += 4) {
      faces += (quads![offset + 1]! & 1023) * ((quads![offset + 1]! >>> 10) & 1023);
    }
  }
  return { faces, blockCount: payload.filteredBlockCount, hintCount: prepared.hints.fullBlockCount, water: payload.worldQuads!.water };
}

const solid = meshOf(cube(8, () => true));
assert.equal(solid.faces, 6 * 64, "a solid cube must only draw its outside");
assert.equal(solid.blockCount, 8 ** 3 - 6 ** 3);
assert.equal(solid.blockCount, solid.hintCount, "clients compare the mesh count with the stored hints");

const inRoom = (value: number) => value >= 3 && value <= 4;
const hollow = meshOf(cube(8, (x, y, z) => !(inRoom(x) && inRoom(y) && inRoom(z))));
assert.equal(hollow.faces, 6 * 64 + 6 * 4, "the walls of a sealed room must be kept");

const water = (keep: Parameters<typeof cube>[1]) => cube(6, keep).map((block) => ({ ...block, type: "water" }));
const inPool = (value: number) => value >= 1 && value <= 4;
const poolShell = packVoxelBlocks(water((x, y, z) => !(inPool(x) && inPool(y) && inPool(z))));
assert.deepEqual(
  meshOf(water(() => true)).water,
  buildCompactMeshPayload(poolShell, getPalette("simple").map((block) => block.id), { size: { x: 64, y: 64, z: 64 } }).worldQuads!.water,
  "deep water must look the way it does when drawn from blocks",
);

const types = ["stone", "dirt", "glass", "water", "oak_leaves", "glowstone", "oak_planks"];
const mixed = cube(24, (x, y, z) => (x * 7 + y * 13 + z * 29) % 5 !== 0 || y < 4)
  .map((block) => ({ ...block, type: types[(block.x * 3 + block.y * 5 + block.z * 11) % types.length]! }));
const paletteIds = getPalette("advanced").map((block) => block.id);
const region = { size: { x: 256, y: 256, z: 256 } };
const payload = buildCompactMeshPayload(packVoxelBlocks(mixed), paletteIds, region);
const expected = Buffer.from(encodeWorldMeshPayload(payload));
assert.ok(
  expected.equals(encodeWorldMeshPayload(buildMeshPayload(packVoxelBlocks(mixed), paletteIds, undefined, region))),
  "the browser must mesh a build the way the artifact does",
);
for (const name of ["cutout", "transparent", "water", "emissive"] as const) {
  assert.ok(payload.worldQuads![name]?.length, `the fixture must cover ${name}`);
}
assert.ok(payload.worldQuads!.surfaces?.length);
const encoded = encodeMeshArtifact(payload);
assert.ok(
  expected.equals(encodeWorldMeshPayload(decodeMeshArtifact(encoded))),
  "the artifact must restore the mesh exactly",
);
assert.throws(() => decodeMeshArtifact(encoded.slice(0, -1)), /truncated/);

console.log("mesh artifact checks passed");
