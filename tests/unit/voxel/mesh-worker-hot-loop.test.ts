import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildMeshPayload,
  buildMeshPayloadFromFacts,
} from "../../../lib/voxel/mesh.worker";
import { packVoxelBlocks } from "../../../lib/voxel/packedBlocks";
import { createVoxelMeshFacts } from "../../../lib/voxel/meshFacts";
import { getPalette } from "../../../lib/blocks/palettes";
import type { SerializedMeshBucket } from "../../../lib/voxel/meshBuckets";

function testWorkerMeshingVariousMaterials() {
  const palette = getPalette("simple");
  const allowed = palette.map((p) => p.id);

  const build = packVoxelBlocks([
    { x: 0, y: 0, z: 0, type: "stone" },
    { x: 0, y: 1, z: 0, type: "grass_block" },
    { x: 0, y: 2, z: 0, type: "oak_leaves" },
    { x: 1, y: 0, z: 0, type: "water" },
    { x: 1, y: 1, z: 0, type: "water" },
    { x: 2, y: 0, z: 0, type: "glass" },
    { x: 2, y: 1, z: 0, type: "glowstone" },
  ]);

  const payload = buildMeshPayload(build, allowed);
  assert.deepEqual(buildMeshPayloadFromFacts(createVoxelMeshFacts(build), allowed), payload);

  assert.equal(payload.filteredBlockCount, 7);
  assert.ok(payload.opaque != null, "should have opaque geometry");
  assert.ok(payload.water != null, "should have water geometry");
  assert.ok(payload.transparent != null, "should have transparent geometry for glass");
  assert.ok(payload.emissive != null, "should have emissive geometry for glowstone");

  // Verify bounds
  assert.ok(Number.isFinite(payload.bounds.radius));
  assert.ok(payload.bounds.radius > 0);
  assert.equal(payload.bounds.min.length, 3);
  assert.equal(payload.bounds.max.length, 3);
}

function testWorkerMeshingOcclusionCulling() {
  const palette = getPalette("simple");
  const allowed = palette.map((p) => p.id);

  // A 3x3x3 solid cube of stone: 27 blocks total
  // Center block (1,1,1) is completely occluded and must be filtered out
  const blocks: Array<{ x: number; y: number; z: number; type: string }> = [];
  for (let x = 0; x < 3; x++) {
    for (let y = 0; y < 3; y++) {
      for (let z = 0; z < 3; z++) {
        blocks.push({ x, y, z, type: "stone" });
      }
    }
  }

  const build = packVoxelBlocks(blocks);
  const payload = buildMeshPayload(build, allowed);
  assert.deepEqual(buildMeshPayloadFromFacts(createVoxelMeshFacts(build), allowed), payload);

  // 26 outer blocks remain visible, 1 center block culled
  assert.equal(payload.filteredBlockCount, 26);
  assert.ok(payload.opaque != null);
}

function testMeshFactsFallbackWhenPaletteFiltersBlocks() {
  const allowed = ["stone"];
  const build = packVoxelBlocks([
    { x: 0, y: 0, z: 0, type: "stone" },
    { x: 1, y: 0, z: 0, type: "bricks" },
  ]);

  assert.deepEqual(
    buildMeshPayloadFromFacts(createVoxelMeshFacts(build), allowed),
    buildMeshPayload(build, allowed),
  );
}

function testWorkerMeshingEmptyBuild() {
  const palette = getPalette("simple");
  const allowed = palette.map((p) => p.id);

  const build = packVoxelBlocks([]);
  const payload = buildMeshPayload(build, allowed);
  assert.deepEqual(buildMeshPayloadFromFacts(createVoxelMeshFacts(build), allowed), payload);

  assert.equal(payload.filteredBlockCount, 0);
  assert.equal(payload.opaque, null);
  assert.equal(payload.water, null);
  assert.equal(payload.cutout, null);
  assert.equal(payload.transparent, null);
  assert.equal(payload.emissive, null);
}

function digestBucket(bucket: SerializedMeshBucket | null): string | null {
  if (!bucket) return null;
  const hash = createHash("sha256");
  for (const [name, array] of Object.entries(bucket)) {
    hash.update(name);
    hash.update(array.constructor.name);
    hash.update(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
  }
  return hash.digest("hex");
}

function testGoldenFixtureParity() {
  const allowed = ["stone", "grass_block", "oak_leaves", "glass", "water", "glowstone"];
  const packed = packVoxelBlocks([
    { x: 0, y: 0, z: 0, type: "stone" },
    { x: 1, y: 0, z: 0, type: "stone" },
    { x: 0, y: 1, z: 0, type: "stone" },
    { x: 1, y: 1, z: 1, type: "grass_block" },
    { x: 2, y: 0, z: 0, type: "oak_leaves" },
    { x: 3, y: 0, z: 0, type: "glass" },
    { x: 4, y: 0, z: 0, type: "water" },
    { x: 4, y: 1, z: 0, type: "water" },
    { x: 5, y: 0, z: 0, type: "glowstone" },
  ]);
  const payload = buildMeshPayload(packed, allowed);
  assert.deepEqual(buildMeshPayloadFromFacts(createVoxelMeshFacts(packed), allowed), payload);
  assert.deepEqual(
    buildMeshPayloadFromFacts(createVoxelMeshFacts(packed), allowed, true),
    buildMeshPayload(packed, allowed, undefined, true),
  );

  // frozen from the preoptimization mesher so byte changes require deliberate review
  // atlas rebuilds may change only the packed uv bytes
  assert.deepEqual(
    {
      filteredBlockCount: payload.filteredBlockCount,
      bounds: payload.bounds,
      opaque: digestBucket(payload.opaque),
      cutout: digestBucket(payload.cutout),
      transparent: digestBucket(payload.transparent),
      water: digestBucket(payload.water),
      emissive: digestBucket(payload.emissive),
    },
    {
      filteredBlockCount: 9,
      bounds: {
        min: [-3, 0, -1],
        max: [3, 2, 1],
        center: [0, 1, 0],
        radius: 3.3166247903554,
      },
      opaque: "304ed625847c80cde0c54c51bbfa573dcca40ad2a59713f6ac8cd7c4a279c008",
      cutout: "9884315e5ccbaf5c36a22bf2e7cc2c4da2e29b7bbbeacd7d71d1c389af914323",
      transparent: "ad052efe0e3221555b97b852828b269ff3a846de651a0a2dd5ed5afd7719909a",
      water: "3837124069a5028ab0ced933f1191134f2d3de55cb9673a833940f06ce5323b2",
      emissive: "0373349598bdca66f1e6863ce37467c25889091b78b064c2bf6133225d96f519",
    },
  );

  assert.ok(buildMeshPayload({ ...packed, count: 4 }, allowed).filteredBlockCount <= 4);
}

function main() {
  testWorkerMeshingVariousMaterials();
  testWorkerMeshingOcclusionCulling();
  testMeshFactsFallbackWhenPaletteFiltersBlocks();
  testWorkerMeshingEmptyBuild();
  testGoldenFixtureParity();
  console.log("worker hot loop optimization unit tests passed");
}

main();
