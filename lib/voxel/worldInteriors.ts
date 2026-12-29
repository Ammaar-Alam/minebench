import * as THREE from "three";
import { createVoxelGroupFromMeshPayload } from "@/lib/voxel/mesh";
import type { VoxelGroup } from "@/lib/voxel/meshTypes";
import { configureWorldGlass, configureWorldQuadMesh } from "@/lib/voxel/worldQuadGeometry";
import { WORLD_QUAD_SIDES } from "@/lib/voxel/worldQuadData";
import type { WorldColumnPool } from "@/lib/voxel/worldColumnPool";
import type { VoxelWorldBounds, VoxelWorldMixedRegion, VoxelWorldRegion } from "@/lib/voxel/world";
import { VOXEL_WORLD_BATCH_SIZE, VOXEL_WORLD_MAX_GRID_SIZE, VOXEL_WORLD_MIXED_LEAF_SIZE as LEAF, worldBatchCorner } from "@/lib/voxel/worldLayout";

const LOAD_DISTANCE = 112;
const DROP_DISTANCE = 144;
// windows open up between these, rooms had time to load by then
const GLASS_DISTANCES = [56, 104] as const;
const MAX_ACTIVE_LOADS = 4;
const BATCH_LEAVES = VOXEL_WORLD_BATCH_SIZE / LEAF;
const LEAF_AXIS = VOXEL_WORLD_MAX_GRID_SIZE / LEAF;

type Interior = { region: VoxelWorldMixedRegion; group: VoxelGroup | null; openings: number[][]; ready: number };

const leafKey = (x: number, y: number, z: number) => (y * LEAF_AXIS + z) * LEAF_AXIS + x;
const KEY_STEP = { x: leafKey(1, 0, 0), y: leafKey(0, 1, 0), z: leafKey(0, 0, 1) };
const leafOf = ({ x, y, z }: { x: number; y: number; z: number }) => [Math.floor(x / LEAF), Math.floor(y / LEAF), Math.floor(z / LEAF)] as const;

type WorldInteriors = {
  prepareBatch(group: THREE.Object3D, bounds: VoxelWorldBounds, anchor: readonly [number, number, number]): void;
  // step is the share of a fade that passed since the last update
  update(position: THREE.Vector3, step: number): boolean;
  isSettled(): boolean;
  dispose(): void;
};

export function createWorldInteriors(args: {
  regions: readonly VoxelWorldRegion[];
  center: { x: number; y: number; z: number };
  atlasTexture: THREE.Texture;
  pool: WorldColumnPool;
  readPart: (region: VoxelWorldMixedRegion) => Promise<Uint8Array>;
}): WorldInteriors & { group: THREE.Group } {
  const { center, atlasTexture } = args;
  const group = new THREE.Group();
  group.name = "VoxelWorldInteriors";
  const regions = new Map<number, VoxelWorldMixedRegion>();
  for (const region of args.regions) if (region.kind === "mixed") regions.set(leafKey(...leafOf(region.origin)), region);

  const interiors = new Map<number, Interior>();
  const loading = new Set<number>();
  const arrived: { key: number; region: VoxelWorldMixedRegion; payload: Awaited<ReturnType<typeof load>> }[] = [];
  // how far the room of each leaf in a batch has faded in, up to 255
  const readyRooms = new Map<number, Uint8Array<ArrayBuffer>>();
  let fading = false;
  const batchRooms = (x: number, y: number, z: number) => {
    const key = leafKey(Math.floor(x / BATCH_LEAVES), Math.floor(y / BATCH_LEAVES), Math.floor(z / BATCH_LEAVES));
    let ready = readyRooms.get(key);
    if (!ready) readyRooms.set(key, ready = new Uint8Array(BATCH_LEAVES ** 3));
    return ready;
  };
  const openGlass = new Map<THREE.Object3D, Uint8Array>();
  const curtain = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial({ color: 0x000000, side: THREE.DoubleSide }));
  curtain.visible = false;
  group.add(curtain);
  const point = new THREE.Vector3();
  const box = new THREE.Box3();
  let disposed = false;

  const distanceTo = (region: VoxelWorldMixedRegion) => {
    box.min.set(region.origin.x, region.origin.y, region.origin.z);
    box.max.set(region.origin.x + region.size.x, region.origin.y + region.size.y, region.origin.z + region.size.z);
    return box.distanceToPoint(point);
  };
  const load = async (region: VoxelWorldMixedRegion) => args.pool.run("interior", { bytes: await args.readPart(region) });

  const setReady = (key: number, ready: number) => {
    const [x, y, z] = [key % LEAF_AXIS, Math.floor(key / LEAF_AXIS / LEAF_AXIS), Math.floor(key / LEAF_AXIS) % LEAF_AXIS];
    batchRooms(x, y, z)[((y % BATCH_LEAVES) * BATCH_LEAVES + z % BATCH_LEAVES) * BATCH_LEAVES + x % BATCH_LEAVES] = Math.ceil(ready * 255);
  };
  const drop = (key: number) => {
    const interior = interiors.get(key)!;
    if (interior.group) {
      group.remove(interior.group.group);
      interior.group.dispose();
    }
    interiors.delete(key);
    setReady(key, 0);
  };

  // unloaded rooms next to loaded ones read as dark instead of showing the sky
  const drawCurtain = () => {
    const positions: number[] = [];
    for (const [key, { region: { origin, size }, openings }] of interiors) WORLD_QUAD_SIDES.forEach(({ positive, normal, u: uAxis, v: vAxis }, index) => {
      const neighbor = key + (positive ? KEY_STEP[normal] : -KEY_STEP[normal]);
      if (openings[index]!.length === 0 || interiors.has(neighbor) || !regions.has(neighbor)) return;
      for (let rect = 0; rect < openings[index]!.length; rect += 4) {
        const [u, v, width, height] = openings[index]!.slice(rect, rect + 4) as [number, number, number, number];
        const corners = [[u, v], [u + width, v], [u + width, v + height], [u, v], [u + width, v + height], [u, v + height]];
        for (const corner of corners) {
          const vertex = { ...origin };
          if (positive) vertex[normal] += size[normal];
          vertex[uAxis] += corner[0]!;
          vertex[vAxis] += corner[1]!;
          positions.push(vertex.x - center.x, vertex.y - center.y, vertex.z - center.z);
        }
      }
    });
    curtain.geometry.dispose();
    curtain.geometry = new THREE.BufferGeometry();
    curtain.geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    curtain.geometry.computeVertexNormals();
    curtain.visible = positions.length > 0;
  };

  return {
    group,
    prepareBatch(batch, bounds, anchor) {
      const ready = batchRooms(...leafOf(bounds.origin));
      const offset = new THREE.Vector3().copy(bounds.origin).sub(worldBatchCorner(bounds.origin));
      for (const child of [...batch.children]) {
        // water draws above other blended surfaces and never closes a room
        if (!(child instanceof THREE.Mesh) || !child.material.transparent || child.renderOrder > 0 || child.userData.worldDepthRole) continue;
        const closed = new THREE.Mesh(child.geometry, child.material.clone());
        configureWorldQuadMesh(closed, anchor, false);
        child.userData.worldDepthRole = "source";
        closed.userData.worldDepthRole = "replacement";
        batch.add(closed);
      }
      batch.traverse((child) => {
        if (!(child instanceof THREE.Mesh) || !child.userData.worldDepthRole) return;
        configureWorldGlass(child, { ready, offset, distances: GLASS_DISTANCES });
        child.visible = true;
        if (child.userData.worldDepthRole !== "source") return;
        child.visible = ready.some(Boolean);
        openGlass.set(child, ready);
        child.geometry.addEventListener("dispose", () => openGlass.delete(child));
      });
    },
    // one room is added per frame so walking stays smooth
    update(position, step) {
      if (disposed) return false;
      fading = false;
      for (const [key, interior] of interiors) if (interior.ready < 1) {
        interior.ready = Math.min(1, interior.ready + step);
        setReady(key, interior.ready);
        fading ||= interior.ready < 1;
      }
      point.set(position.x + center.x, position.y + center.y, position.z + center.z);
      let changed = false;
      for (const [key, { region }] of interiors) if (distanceTo(region) > DROP_DISTANCE) {
        drop(key);
        changed = true;
      }
      const next = arrived.shift();
      if (next) {
        loading.delete(next.key);
        if (distanceTo(next.region) <= DROP_DISTANCE) {
          const { payload, openings } = next.payload;
          const rendered = payload && createVoxelGroupFromMeshPayload(payload, atlasTexture);
          if (rendered) {
            const anchor = payload.worldQuads!.anchor;
            const { origin } = next.region;
            rendered.group.position.set(origin.x + anchor[0] - center.x, origin.y + anchor[1] - center.y, origin.z + anchor[2] - center.z);
            group.add(rendered.group);
          }
          interiors.set(next.key, { region: next.region, group: rendered, openings, ready: 0 });
          setReady(next.key, Number.EPSILON);
          fading = true;
          changed = true;
        }
      }
      if (loading.size < MAX_ACTIVE_LOADS) {
        const [cx, cy, cz] = leafOf(point);
        const reach = Math.ceil(LOAD_DISTANCE / LEAF);
        const wanted: { key: number; region: VoxelWorldMixedRegion; distance: number }[] = [];
        for (let y = Math.max(0, cy - reach); y <= cy + reach; y += 1) for (let z = Math.max(0, cz - reach); z <= cz + reach; z += 1) for (let x = Math.max(0, cx - reach); x <= cx + reach; x += 1) {
          const key = leafKey(x, y, z);
          const region = regions.get(key);
          if (!region || interiors.has(key) || loading.has(key)) continue;
          const distance = distanceTo(region);
          if (distance <= LOAD_DISTANCE) wanted.push({ key, region, distance });
        }
        wanted.sort((a, b) => a.distance - b.distance);
        for (const { key, region } of wanted.slice(0, MAX_ACTIVE_LOADS - loading.size)) {
          loading.add(key);
          load(region).then((payload) => arrived.push({ key, region, payload }), (error: unknown) => {
            loading.delete(key);
            regions.delete(key);
            if (!disposed) console.warn("World interior failed", error);
          });
        }
      }
      if (changed) {
        drawCurtain();
        for (const [glass, ready] of openGlass) glass.visible = ready.some(Boolean);
      }
      return changed;
    },
    isSettled: () => !fading && loading.size === 0,
    dispose() {
      disposed = true;
      for (const key of [...interiors.keys()]) drop(key);
      curtain.geometry.dispose();
      curtain.material.dispose();
    },
  };
}
