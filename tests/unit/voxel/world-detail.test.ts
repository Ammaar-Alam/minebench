import assert from "node:assert/strict";
import * as THREE from "three";
import { getPalette } from "@/lib/blocks/palettes";
import type { VoxelGroup, VoxelMeshPayload } from "@/lib/voxel/meshTypes";
import { packVoxelBlocks } from "@/lib/voxel/packedBlocks";
import { buildWorldDetail, WORLD_DETAIL_SCALES } from "@/lib/voxel/worldDetail";
import { decodeWorldMeshPayload, encodeWorldMeshPayload } from "@/lib/voxel/worldMesh";
import { buildCompactMeshPayload } from "@/lib/voxel/worldMeshSource";
import type { WorldRegionMeshOptions } from "@/lib/voxel/worldRegionMesh";
import { createWorldFarMesh } from "@/lib/voxel/worldFarMesh";
import { createWorldSections } from "@/lib/voxel/worldSections";

const ids = getPalette("advanced").map((block) => block.id);
type Block = { x: number; y: number; z: number; type: string };

function detailOf(blocks: Block[], origin = { x: 0, y: 0, z: 0 }, cells?: WorldRegionMeshOptions["cells"]): VoxelMeshPayload[] {
  const payload = buildCompactMeshPayload(packVoxelBlocks(blocks), ids, { size: { x: 256, y: 64, z: 256 }, cells }, true);
  return buildWorldDetail(payload, origin).map((level) => decodeWorldMeshPayload(encodeWorldMeshPayload(level)));
}

// side:plane,u,v to its color
function cellsOf(payload: VoxelMeshPayload): Map<string, number> {
  const cells = new Map<string, number>();
  for (const page of payload.worldQuads!.surfaces ?? []) for (let word = 0; word < page.quads.length; word += 4) {
    const [low, high, start] = [page.quads[word]!, page.quads[word + 1]!, page.quads[word + 2]!];
    const height = (high >>> 10) & 1023;
    let next = start + height;
    for (let row = 0; row < height; row += 1) for (let column = 0; column < 16; column += 1) {
      if (((page.texels[start + row]! >>> column) & 1) === 0) continue;
      const key = `${high >>> 20}:${low & 1023},${((low >>> 10) & 1023) + column},${(low >>> 20) + row}`;
      assert.ok(!cells.has(key), key);
      cells.set(key, page.texels[next++]!);
    }
  }
  return cells;
}

function box(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, type: string | ((x: number, y: number, z: number) => string)): Block[] {
  const blocks: Block[] = [];
  for (let x = x1; x <= x2; x += 1) for (let y = y1; y <= y2; y += 1) for (let z = z1; z <= z2; z += 1) {
    blocks.push({ x, y, z, type: typeof type === "string" ? type : type(x, y, z) });
  }
  return blocks;
}

const channels = (color: number) => [(color >>> 16) & 255, (color >>> 8) & 255, color & 255];

async function main(): Promise<void> {
  {
    // a cube on cell borders keeps its exact shape at every scale
    const levels = detailOf(box(16, 16, 16, 31, 31, 31, "stone"), { x: 512, y: 0, z: 1024 });
    assert.equal(levels.length, WORLD_DETAIL_SCALES.length);
    for (const [index, level] of levels.entries()) {
      const scale = WORLD_DETAIL_SCALES[index]!;
      assert.deepEqual(level.bounds.min, [16 / scale, 16 / scale, 16 / scale]);
      assert.deepEqual(level.bounds.max, [32 / scale, 32 / scale, 32 / scale]);
      assert.equal(cellsOf(level).size, 6 * (16 / scale) ** 2);
      assert.equal(new Set(cellsOf(level).values()).size, 1, "one material stays one color");
    }
  }

  {
    // offsets within a section line up with the grid of the section, not of the mesh
    const [level] = detailOf(box(0, 0, 0, 3, 3, 3, "stone"), { x: 513, y: 5, z: 1020 });
    assert.deepEqual([level!.bounds.min, level!.bounds.max], [[0, 2, 254], [3, 5, 256]]);
  }

  {
    // two colors blend and the outermost block of a cell wins
    const white = detailOf(box(0, 0, 0, 15, 15, 15, "white_concrete"));
    const black = detailOf(box(0, 0, 0, 15, 15, 15, "black_concrete"));
    const mixed = detailOf(box(0, 0, 0, 15, 15, 15, (x, y, z) => (x + y + z) % 2 ? "white_concrete" : "black_concrete"));
    const buried = detailOf([...box(0, 0, 0, 15, 14, 15, "black_concrete"), ...box(0, 15, 0, 15, 15, 15, "white_concrete")]);
    for (let index = 0; index < WORLD_DETAIL_SCALES.length; index += 1) {
      const top = `4:${16 / WORLD_DETAIL_SCALES[index]!},0,0`;
      const [light, dark, blend] = [white, black, mixed].map((levels) => channels(cellsOf(levels[index]!).get(top)!)) as [number[], number[], number[]];
      for (let channel = 0; channel < 3; channel += 1) assert.ok(blend[channel]! > dark[channel]! + 40 && blend[channel]! < light[channel]! - 20);
      assert.deepEqual(channels(cellsOf(buried[index]!).get(top)!), light);
    }
  }

  {
    const glow = (type: string) => (cellsOf(detailOf(box(0, 0, 0, 7, 7, 7, type))[2]!).get("4:1,0,0")! >>> 24) & 127;
    assert.equal(glow("glowstone"), 127);
    assert.equal(glow("stone"), 0);

    // light on a wall and in a window reaches every scale
    const lit = (type: string, light: number) => {
      const blocks = box(0, 0, 0, 15, 15, 15, type);
      const cells = {
        // only the top shows
        visibilityMasks: Uint8Array.from(blocks, ({ y }) => y === 15 ? 16 : 0),
        table: { get: () => -1, light: () => light },
      };
      return detailOf(blocks, undefined, cells).map((level, index) => cellsOf(level).get(`4:${16 / WORLD_DETAIL_SCALES[index]!},0,0`)!);
    };
    for (const type of ["stone", "glass"]) {
      const [dark, dim, bright] = [0, 6, 13].map((light) => lit(type, light));
      for (const [index, cell] of bright!.entries()) {
        assert.equal((dark![index]! >>> 24) & 127, 0);
        assert.ok((cell >>> 24) > (dim![index]! >>> 24) && (dim![index]! >>> 24) > (dark![index]! >>> 24), `${type} ${index}`);
      }
    }
  }

  {
    // uneven ground stays closed from above, and at the section edge where another scale can meet it
    const height = (x: number, z: number) => 8 + Math.floor(5 * Math.sin(x / 5) + 3 * Math.cos(z / 7));
    const blocks: Block[] = [];
    for (let x = 0; x < 64; x += 1) for (let z = 0; z < 64; z += 1) blocks.push(...box(x, 0, z, x, height(x, z), z, "grass_block"));
    for (const [index, level] of detailOf(blocks).entries()) {
      const scale = WORLD_DETAIL_SCALES[index]!;
      const cells = cellsOf(level);
      for (let x = 0; x < 64 / scale; x += 1) for (let z = 0; z < 64 / scale; z += 1) {
        let top = -1;
        for (let dx = 0; dx < scale; dx += 1) for (let dz = 0; dz < scale; dz += 1) top = Math.max(top, height(x * scale + dx, z * scale + dz));
        const plane = Math.floor(top / scale) + 1;
        assert.ok(cells.has(`4:${plane},${x},${z}`), `top at ${x},${z}`);
        if (x === 0) assert.ok(cells.has(`1:0,${z},${plane - 1}`), `edge at ${z}`);
      }
    }
  }

  {
    // sections of every scale share one draw, which lists the sides facing the camera
    const far = createWorldFarMesh({ x: 0, y: 0, z: 0 });
    const place = (x: number, y: number, z: number, blocks: Block[], level: number) => far.add(
      detailOf(blocks)[level]!, { x, y, z }, WORLD_DETAIL_SCALES[level]!, new THREE.Box3(new THREE.Vector3(x, y, z), new THREE.Vector3(x + 512, y + 64, z + 512)),
    );
    const near = place(0, 0, 0, box(0, 0, 0, 15, 15, 15, "stone"), 2);
    place(3072, 512, 0, box(0, 0, 0, 255, 0, 255, "stone"), 0);
    assert.equal(far.group.children.length, 1);
    const mesh = far.group.children[0] as THREE.Mesh;
    const geometry = mesh.geometry as THREE.InstancedBufferGeometry;
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: "", fragmentShader: "" };
    (mesh.material as THREE.Material).onBeforeCompile(shader as never, undefined as never);
    const memory = new Map(["worldQuadData", "worldSurfaceData"].map((name) => {
      const texture = shader.uniforms[name]!.value as THREE.DataTexture;
      return [texture, new Uint32Array(texture.image.width * texture.image.height * (name === "worldQuadData" ? 4 : 1))];
    }));
    let copies = 0;
    const renderer = { copyTextureToTexture(from: THREE.DataTexture, to: THREE.DataTexture, _region: null, at: THREE.Vector2) {
      const target = memory.get(to)!;
      target.set(from.image.data as Uint32Array, at.y * (target.length / to.image.height));
      copies += 1;
    } } as unknown as THREE.WebGLRenderer;
    const [quads, texels] = [...memory.values()] as [Uint32Array, Uint32Array];
    const list = shader.uniforms.worldQuadList!.value.image.data as Uint32Array;
    // position of every drawn section and side, after checking that its cells are its own
    const drawn = () => {
      const found = new Set<string>();
      for (let index = 0; index < geometry.instanceCount; index += 1) {
        const [first, at] = [list[index * 2]!, list[index * 2 + 1]!];
        for (let quad = first; quad < first + 64; quad += 1) {
          const [, high, start] = quads.subarray(quad * 4, quad * 4 + 3) as unknown as [number, number, number];
          if (high === 0) continue;
          assert.notEqual(texels[start]! & 0xffff, 0);
          assert.equal(texels[start]! >>> 16, 0, "quads point at the first row of their own cells");
          found.add(`${at & 127},${(at >>> 7) & 127},${(at >>> 14) & 127}x${(at >>> 21) & 15}:${high >>> 20}`);
        }
      }
      return [...found].sort();
    };
    const view = (camera: THREE.Camera, position: [number, number, number], target: [number, number, number]) => {
      camera.position.set(...position);
      camera.lookAt(...target);
      camera.updateMatrixWorld();
      return camera;
    };
    const draw = (camera: THREE.Camera) => mesh.onBeforeRender(renderer, undefined as never, camera, geometry, undefined as never, undefined as never);
    const look = (...args: [[number, number, number], [number, number, number]]) => {
      draw(view(new THREE.PerspectiveCamera(60, 1, 1, 10_000), ...args));
      return drawn();
    };
    // a stone block fits one instance, so its hidden sides come along
    assert.deepEqual(look([256, 32, 2_000], [256, 32, 0]), [0, 1, 2, 3, 4, 5].map((side) => `0,0,0x8:${side}`));
    assert.equal(copies, 4);
    assert.deepEqual(look([256, 32, 2_000], [256, 32, 4_000]), []);
    assert.ok(look([3_328, 2_000, 256], [3_328, 0, 257]).includes("6,1,0x2:4"));
    assert.equal(geometry.instanceCount, 2, "the instance with only undersides is skipped from above");
    near.group.visible = false;
    assert.deepEqual(look([256, 32, 2_000], [256, 32, 0]), []);
    near.group.visible = true;
    const sun = view(new THREE.OrthographicCamera(-5_000, 5_000, 5_000, -5_000, 1, 20_000), [-3_000, -9_000, -4_000], [0, 0, 0]);
    mesh.onBeforeShadow(renderer, undefined as never, undefined as never, sun, geometry, undefined as never, undefined as never);
    assert.equal(geometry.instanceCount, 3, "a light from below needs no undersides");
    // the view is sent before the frame, drawing shadows or less of the distance must not send it again
    const eye = view(new THREE.PerspectiveCamera(60, 1, 1, 10_000), [-2_000, 300, 256], [0, 300, 256]) as THREE.PerspectiveCamera;
    let sent = 0;
    far.prepare(Object.assign(renderer, { initTexture: () => { sent += 1; } }), eye);
    assert.equal(sent, 1);
    const prepared = shader.uniforms.worldQuadList!.value as THREE.DataTexture;
    const version = prepared.version;
    const all = geometry.instanceCount;
    mesh.onBeforeShadow(renderer, undefined as never, undefined as never, sun, geometry, undefined as never, undefined as never);
    assert.notEqual(shader.uniforms.worldQuadList!.value, prepared);
    eye.far = 4_000;
    eye.updateProjectionMatrix();
    draw(eye);
    assert.ok(geometry.instanceCount > 0 && geometry.instanceCount < all, "only the nearer section is drawn");
    eye.far = 10_000;
    eye.updateProjectionMatrix();
    draw(eye);
    assert.equal(geometry.instanceCount, all);
    assert.equal(shader.uniforms.worldQuadList!.value, prepared);
    assert.equal(prepared.version, version);
    // a removed section makes room for the next one
    near.dispose();
    place(0, 0, 1536, box(0, 0, 0, 15, 15, 15, "gold_block"), 2);
    assert.deepEqual(look([256, 32, 4_000], [256, 32, 0]), [0, 1, 2, 3, 4, 5].map((side) => `0,0,3x8:${side}`));
    assert.equal(list[0], 0);
    assert.equal(copies, 6);
  }

  {
    const alive = new Set<string>();
    const covers = new Map<string, number>();
    const pending: Array<() => void> = [];
    const group = new THREE.Group();
    const makeSection = (x: number, name: string) => ({
      box: new THREE.Box3(new THREE.Vector3(x, 0, 0), new THREE.Vector3(x + 512, 64, 512)),
      scales: [1, 2, 4, 8],
      load: (scale: number) => new Promise<() => VoxelGroup>((resolve) => pending.push(() => resolve(() => {
        const key = `${name}:${scale}`;
        alive.add(key);
        const object = new THREE.Group();
        object.name = key;
        return {
          group: object,
          dispose: () => { alive.delete(key); covers.delete(key); },
          ...(scale > 1 && { setCover: (cover: number) => covers.set(key, cover) }),
        } as unknown as VoxelGroup;
      }))),
    });
    const sections = createWorldSections([makeSection(0, "near"), makeSection(20_000, "far")], group, undefined);
    const flush = async () => {
      for (const resolve of pending.splice(0)) resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const base = sections.loadBase(() => undefined);
    await flush();
    await base;
    const visible = () => group.children.filter((child) => child.visible).map((child) => child.name).sort();
    assert.deepEqual(visible(), ["far:8", "near:8"]);
    // blocks are 1000 pixels tall one block away, so a two block cell needs 1334 blocks of distance
    const seen = new Set<string>();
    for (let x = 0; x <= 20_000; x += 50) {
      sections.update({ position: new THREE.Vector3(x, 10, 10), distance: Infinity, blockPixels: 1_000, step: 1 });
      if (x % 150 === 0) await flush();
      assert.equal(visible().length, 2, "each section always shows exactly one mesh");
      for (const name of visible()) seen.add(name);
    }
    while (!sections.isSettled()) {
      await flush();
      sections.update({ position: new THREE.Vector3(20_000, 10, 10), distance: Infinity, blockPixels: 1_000, step: 1 });
    }
    assert.deepEqual([...seen].sort(), ["far:1", "far:2", "far:4", "far:8", "near:1", "near:2", "near:4", "near:8"]);
    assert.deepEqual(visible(), ["far:1", "near:8"]);
    assert.deepEqual([...alive].sort(), ["far:1", "far:8", "near:8"]);
    sections.update({ position: new THREE.Vector3(20_000, 10, 10), distance: 2_048, blockPixels: 1_000, step: 1 });
    assert.deepEqual(visible(), ["far:1"]);

    // sections behind the fog keep only their simplest mesh
    for (const distance of [Infinity, 2_048]) {
      do {
        sections.update({ position: new THREE.Vector3(17_000, 10, 10), distance, blockPixels: 1_000, step: 1 });
        await flush();
      } while (!sections.isSettled());
      assert.equal(alive.has("far:4"), distance === Infinity);
    }
    assert.deepEqual([...alive].sort(), ["far:8", "near:8"]);

    // a coarser mesh changes little by little, above a finer one that is fully drawn
    const steps = new Set<number>();
    for (let x = 20_000; x >= 14_000; x -= 25) {
      const before = new Map(covers);
      sections.update({ position: new THREE.Vector3(x, 10, 10), distance: Infinity, blockPixels: 1_000, step: 0.25 });
      await flush();
      const drawn = visible().filter((name) => name.startsWith("far")).map((name) => Number(name.slice(4)));
      const fading = drawn.filter((scale) => scale > drawn[0]!);
      assert.ok((covers.get(`far:${drawn[0]}`) ?? 1) === 1, "something always covers the section");
      for (const scale of fading) {
        const change = Math.abs(covers.get(`far:${scale}`)! - (before.get(`far:${scale}`) ?? 0));
        assert.ok(change <= 0.25, `${scale} fades`);
        steps.add(scale);
      }
    }
    assert.deepEqual([...steps].sort(), [2, 4, 8]);
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
