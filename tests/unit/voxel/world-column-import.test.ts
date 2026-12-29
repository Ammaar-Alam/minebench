import assert from "node:assert/strict";
import * as THREE from "three";

import { getPalette } from "../../../lib/blocks/palettes";
import { createExplorerCollisionWorld } from "../../../components/voxel/explorer/collision";
import { createLocalVoxelWorldForTest } from "../../../lib/voxel/localWorld";
import { parseVoxelWorldManifest, parseVoxelWorldRegionPage, type VoxelWorldRegion } from "../../../lib/voxel/world";
import { createVoxelWorldScene } from "../../../lib/voxel/worldScene";
import { decodeWorldRegionPart } from "../../../lib/voxel/worldRegionParts";

type Box = [number, number, number, number, number, number, string];
type World = Awaited<ReturnType<typeof createLocalVoxelWorldForTest>>;

const source = (boxes: Box[]) => new Blob([`{"version":"1.0","boxes":[${boxes.map(([x1, y1, z1, x2, y2, z2, type]) =>
  JSON.stringify({ x1, y1, z1, x2, y2, z2, type })).join(",")}],"lines":[],"blocks":[]}`]);
const wholeColumns = (world: World) => [...world.parts.values()].some((part) => part instanceof Blob);

async function blocksOf(world: World): Promise<Map<string, string>> {
  const manifest = world.build.world!.manifest;
  const regions: VoxelWorldRegion[] = [...manifest.regions ?? []];
  for (const pageRef of manifest.regionPages ?? []) {
    const page = parseVoxelWorldRegionPage(JSON.parse(new TextDecoder().decode(await world.readPart(pageRef.data.key))), {
      gridSize: manifest.gridSize, worldBounds: manifest.bounds, pageRef, allowLocalBlobRefs: true,
    });
    if (!page.ok) throw new Error(page.error);
    regions.push(...page.value.regions);
  }
  const blocks = new Map<string, string>();
  for (const region of regions) {
    const { x, y, z } = region.origin;
    if (region.kind === "uniform") {
      for (let dx = 0; dx < region.size.x; dx += 1) for (let dy = 0; dy < region.size.y; dy += 1) for (let dz = 0; dz < region.size.z; dz += 1) {
        blocks.set(`${x + dx},${y + dy},${z + dz}`, region.type);
      }
      continue;
    }
    const packed = decodeWorldRegionPart(region, await world.readPart(region.data.key));
    for (let i = 0; i < packed.count; i += 1) {
      blocks.set(`${x + packed.positions[i * 3]!},${y + packed.positions[i * 3 + 1]!},${z + packed.positions[i * 3 + 2]!}`, packed.typeNames[packed.typeIds[i]!]!);
    }
  }
  return blocks;
}

async function main() {
  const columns = { columnMinBytes: 0, columnRangeBytes: 90, palette: "simple" as const };

  {
    // later boxes win across file ranges, and both importers agree on everything reported
    const file = source([
      [500, 0, 500, 530, 3, 520, "stone"], [510, 1, 505, 515, 9, 515, "glass"], [505, 0, 500, 512, 2, 512, "bricks"],
      [-4, 0, 0, 1, 1, 1, "stone"], [0, 0, 0, 1, 1, 2048, "stone"], [3, 3, 3, 3, 3, 3, "missing_block"],
    ]);
    const split = await createLocalVoxelWorldForTest(file, { ...columns, gridSize: 2048 });
    const strict = await createLocalVoxelWorldForTest(file, { ...columns, columnMinBytes: Infinity, gridSize: 2048 });
    assert.equal(split.blockCount, strict.blockCount);
    assert.deepEqual(split.warnings, strict.warnings);
    assert.deepEqual([...await blocksOf(split)].sort(), [...await blocksOf(strict)].sort());
    assert.ok(wholeColumns(split));
    assert.ok(!wholeColumns(strict));

    const spaced = await createLocalVoxelWorldForTest(new Blob([` ${await file.text()}`]), { ...columns, gridSize: 2048 });
    assert.equal(spaced.blockCount, strict.blockCount, "other formatting falls back to the strict parser");
    assert.ok(!wholeColumns(spaced));
  }

  {
    // canceling midway leaves nothing behind
    const controller = new AbortController();
    const parts = new Map<string, Uint8Array | Blob>();
    await assert.rejects(createLocalVoxelWorldForTest(source([[0, 0, 0, 20, 4, 20, "stone"], [900, 0, 900, 940, 4, 940, "stone"]]), {
      ...columns, gridSize: 2048, signal: controller.signal, parts, onPutPart: () => controller.abort(),
    }), { name: "AbortError" });
    assert.equal(parts.size, 0);
  }

  {
    const edge = 32_767;
    const near = edge - 20;
    const world = await createLocalVoxelWorldForTest(source([
      [0, 0, 0, 0, 0, 0, "stone"],
      // a closed room with a window, touching the far corner
      [near, 0, near, edge, 0, edge, "stone"], [near, 12, near, edge, 12, edge, "stone"],
      [near, 1, near, near, 11, edge, "stone"], [edge, 1, near, edge, 11, edge, "stone"],
      [near, 1, near, edge, 11, near, "stone"], [near, 1, edge, edge, 11, edge, "stone"],
      [edge, 4, edge - 12, edge, 8, edge - 6, "glass"], [edge - 10, 1, edge - 10, edge - 10, 2, edge - 10, "gold_block"],
    ]), { ...columns, gridSize: 32_768 });
    const { manifest } = world.build.world!;
    const parsed = parseVoxelWorldManifest(manifest, { allowLocalBlobRefs: true });
    assert.equal(parsed.ok, true);
    assert.deepEqual(manifest.bounds, { origin: { x: 0, y: 0, z: 0 }, size: { x: 32_768, y: 13, z: 32_768 } });
    assert.equal((await blocksOf(world)).get(`${edge},12,${edge}`), "stone");

    const delivery = { manifest, resolvePart: world.readPart };
    const scene = await createVoxelWorldScene(delivery, getPalette("simple"), new THREE.Texture());
    const batches = () => scene.group.children.filter((child) => child.name === "VoxelWorldMeshBatch" && child.visible);
    const settle = async (position: THREE.Vector3, distance: number, shown = scene) => {
      const camera = new THREE.PerspectiveCamera(90);
      camera.position.copy(position);
      const deadline = Date.now() + 20_000;
      do {
        shown.update({ camera, distance, pixelHeight: 2_000 });
        await new Promise((resolve) => setTimeout(resolve, 15));
      } while (!shown.isSettled() && Date.now() < deadline);
      assert.ok(shown.isSettled());
    };
    assert.equal(scene.group.getObjectsByProperty("name", "VoxelWorldFarMesh").length, 1, "every section starts with its simplest mesh");
    assert.equal(batches().length, 0);
    const corner = new THREE.Vector3(16_384 - 10, 4, 16_384 - 10);
    await settle(corner, 1024);
    assert.equal(batches().length, 1, "only the corner is close enough");
    assert.equal(batches()[0]!.scale.x, 1);
    const bounds = new THREE.Box3().setFromObject(batches()[0]!);
    assert.deepEqual([bounds.max.x, bounds.max.y, bounds.max.z], [16_384, 13, 16_384]);
    const interiors = scene.group.getObjectByName("VoxelWorldInteriors")!;
    const rooms = () => interiors.children.filter((child) => child instanceof THREE.Group).length;
    assert.equal(rooms(), 1, "the closed room shows up next to the camera");
    const glass: THREE.Object3D[] = [];
    batches()[0]!.traverse((child) => { if (child.userData.worldDepthRole === "source") glass.push(child); });
    assert.ok(glass.length > 0 && glass.every((mesh) => mesh.visible));

    await settle(new THREE.Vector3(0, 4, 0), 1024);
    assert.equal(scene.getResidentStats().meshBatches, 0, "far sections keep only their simplest mesh");
    assert.equal(rooms(), 0);
    await settle(new THREE.Vector3(0, 4, 0), Infinity);
    scene.dispose();

    const full = new Set(manifest.mesh!.batches.map((batch) => batch.data.key));
    let failed = 0;
    const broken = await createVoxelWorldScene({
      manifest,
      async resolvePart(key: string) {
        if (!full.has(key)) return world.readPart(key);
        failed += 1;
        throw new Error("Part is gone");
      },
    }, getPalette("simple"), new THREE.Texture());
    await settle(corner, Infinity, broken);
    assert.ok(failed > 0);
    assert.equal(broken.getResidentStats().meshBatches, 0, "a section that fails to load keeps its simplified mesh");
    broken.dispose();

    // a sealed hall with a whole section of nothing but air in the middle
    const hall = await createLocalVoxelWorldForTest(source([
      [511, 440, 511, 1024, 440, 1024, "stone"], [511, 1030, 511, 1024, 1030, 1024, "stone"], [511, 441, 511, 511, 1029, 1024, "stone"],
      [1024, 441, 511, 1024, 1029, 1024, "stone"], [512, 441, 511, 1023, 1029, 511, "stone"], [512, 441, 1024, 1023, 1029, 1024, "stone"],
    ]), { ...columns, gridSize: 2048 });
    assert.equal(parseVoxelWorldManifest(hall.build.world!.manifest, { allowLocalBlobRefs: true }).ok, true);
    const sealed = await createVoxelWorldScene({ manifest: hall.build.world!.manifest, resolvePart: hall.readPart }, getPalette("simple"), new THREE.Texture());
    const curtain = sealed.group.getObjectByName("VoxelWorldInteriors")!.children.find((child) => child instanceof THREE.Mesh)!;
    for (const eye of [new THREE.Vector3(1, 5, 2), new THREE.Vector3(1, 330, 2)]) {
      await settle(eye, Infinity, sealed);
      for (const [x, y, z] of [[1, 0, 0.1], [-1, 0, 0.1], [0.1, 0, 1], [0.1, 0, -1], ...(eye.y < 64 ? [[0.01, 1, 0.01], [1, 1, 0.1]] : [])]) {
        const hits = new THREE.Raycaster(eye, new THREE.Vector3(x, y, z).normalize()).intersectObject(curtain);
        assert.ok(hits.length > 0, `the sky must not show from ${eye.y} toward ${x},${y},${z}`);
      }
    }
    sealed.dispose();

    const collision = await createExplorerCollisionWorld({ version: "1.0", blocks: [], world: delivery });
    const at = (x: number, y: number, z: number) => ({ x: x + 0.5 - 16_384, y, z: z + 0.5 - 16_384 });
    await collision.updateActiveCamera?.(at(edge - 10, 14.7, edge - 10));
    assert.equal(collision.collides(at(edge, 14.7, edge)), false);
    assert.equal(collision.collides(at(edge, 13.5, edge)), true);
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
