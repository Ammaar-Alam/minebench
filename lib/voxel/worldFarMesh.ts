import * as THREE from "three";
import type { VoxelMeshPayload, WorldSurfaceTilePage } from "@/lib/voxel/meshTypes";
import type { VoxelPoint } from "@/lib/voxel/types";
import { WORLD_QUAD_SIDES, worldQuadFace } from "@/lib/voxel/worldQuadData";
import {
  configureWorldQuadMesh,
  createIntegerTexture,
  createWorldQuadInstances,
  packWorldSection,
  QUADS_PER_INSTANCE,
  shadowViewpoint,
} from "@/lib/voxel/worldQuadGeometry";
import type { WorldSectionMesh } from "@/lib/voxel/worldSections";
import { WORLD_SURFACE_PAGE_WIDTH as TEXEL_WIDTH } from "@/lib/voxel/worldSurfaceTiles";

const TEXEL_ROWS = 2048;
const QUAD_WIDTH = 8 * QUADS_PER_INSTANCE;
const QUAD_ROWS = 512;
const LIST_WIDTH = 1024;

export type WorldFarMesh = {
  group: THREE.Group;
  // sends what the camera sees to the graphics card
  // doing it while a picture is drawn makes the card save and reload that picture
  prepare(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void;
  // the returned group is empty, its visible flag decides whether the section is drawn
  add(payload: VoxelMeshPayload, corner: VoxelPoint, scale: number, box: THREE.Box3): WorldSectionMesh;
};

// instances holding the faces of each side
type Section = { group: THREE.Group; box: THREE.Box3; place: { word: number }; sides: Array<{ side: number; start: number; end: number }> };

// simplified sections share a few draws, a far city has hundreds of them in view
export function createWorldFarMesh(center: VoxelPoint): WorldFarMesh {
  const group = new THREE.Group();
  const pools: ReturnType<typeof createPool>[] = [];
  return {
    group,
    prepare: (renderer, camera) => { for (const pool of pools) pool.prepare(renderer, camera); },
    add(payload, corner, scale, box) {
      const section = new THREE.Group();
      const place = { word: packWorldSection(corner, scale, 1) };
      const removers = payload.worldQuads!.surfaces!.map((page) => {
        for (const pool of pools) {
          const remove = pool.add(page, section, box, place);
          if (remove) return remove;
        }
        const pool = createPool(center, Math.max(QUAD_ROWS, quadRows(page)));
        pools.push(pool);
        group.add(pool.mesh);
        return pool.add(page, section, box, place)!;
      });
      return {
        group: section,
        setCover: (cover) => { place.word = packWorldSection(corner, scale, cover); },
        dispose: () => { for (const remove of removers) remove(); },
      };
    },
  };
}

const quadRows = (page: WorldSurfaceTilePage) => Math.ceil(page.quads.length / 4 / QUAD_WIDTH);

function createRows(capacity: number) {
  const taken: Array<{ start: number; end: number }> = [];
  return {
    // first row of a free gap, or -1
    take(count: number): number {
      let start = 0;
      let at = 0;
      while (at < taken.length && taken[at]!.start - start < count) start = taken[at++]!.end;
      if (start + count > capacity) return -1;
      taken.splice(at, 0, { start, end: start + count });
      return start;
    },
    release(start: number) {
      taken.splice(taken.findIndex((rows) => rows.start === start), 1);
    },
  };
}

function createPool(center: VoxelPoint, rows: number) {
  const quads = createIntegerTexture(null, QUAD_WIDTH, rows, "RGBA32UI");
  const texels = createIntegerTexture(null, TEXEL_WIDTH, TEXEL_ROWS, "R32UI");
  const listRows = Math.ceil(rows * QUAD_WIDTH / QUADS_PER_INSTANCE / LIST_WIDTH);
  const [viewList, shadowList] = [0, 1].map(() => createIntegerTexture(new Uint32Array(LIST_WIDTH * listRows * 2), LIST_WIDTH, listRows, "RG32UI")) as [THREE.DataTexture, THREE.DataTexture];
  const list = { value: viewList };
  const freeQuads = createRows(rows);
  const freeTexels = createRows(TEXEL_ROWS);
  const sections = new Set<Section>();
  const uploads = new Map<Section, Array<{ from: THREE.DataTexture; to: THREE.DataTexture; row: number }>>();

  const geometry = createWorldQuadInstances(quads);
  geometry.boundingSphere = new THREE.Sphere();
  geometry.addEventListener("dispose", () => { viewList.dispose(); shadowList.dispose(); });
  const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial());
  mesh.name = "VoxelWorldFarMesh";
  mesh.frustumCulled = false;
  mesh.position.set(-center.x, -center.y, -center.z);
  configureWorldQuadMesh(mesh, [0, 0, 0], false, texels, list);

  const frustum = new THREE.Frustum();
  const matrix = new THREE.Matrix4();
  const eye = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const nearest = new THREE.Vector3();
  const row = new THREE.Vector2();
  // lists what the camera sees, with the faces that can be seen from the viewpoint
  const choose = (texture: THREE.DataTexture, renderer: THREE.WebGLRenderer, camera: THREE.Camera, viewpoint: THREE.Vector3) => {
    list.value = texture;
    const entries = texture.image.data as Uint32Array;
    for (const [section, parts] of uploads) {
      for (const part of parts) renderer.copyTextureToTexture(part.from, part.to, null, row.set(0, part.row));
      uploads.delete(section);
    }
    // boxes are in the space of the world group, which the preview can turn
    const world = mesh.parent!.matrixWorld;
    viewpoint.applyMatrix4(matrix.copy(world).invert());
    camera.getWorldDirection(forward).transformDirection(matrix);
    frustum.setFromProjectionMatrix(
      matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(world), camera.coordinateSystem, camera.reversedDepth,
    );
    let count = 0;
    let changed = false;
    // near sections first so what they hide is not shaded
    // by depth so a camera that sees less far uses the start of the same list
    const depth = ({ min, max }: THREE.Box3) =>
      nearest.set(forward.x > 0 ? min.x : max.x, forward.y > 0 ? min.y : max.y, forward.z > 0 ? min.z : max.z).dot(forward);
    const visible = [...sections].filter(({ group, box }) => group.visible && frustum.intersectsBox(box))
      .map((section) => ({ section, away: depth(section.box) })).sort((a, b) => a.away - b.away);
    for (const { section: { box, place, sides } } of visible) {
      let drawn = 0;
      for (const { side, start, end } of sides) {
        const { positive, normal } = WORLD_QUAD_SIDES[side]!;
        if (positive ? viewpoint[normal] <= box.min[normal] : viewpoint[normal] >= box.max[normal]) continue;
        // two sides can share an instance
        for (let index = Math.max(start, drawn); index < end; index += 1) {
          const at = count * 2;
          if (entries[at] !== index * QUADS_PER_INSTANCE || entries[at + 1] !== place.word) {
            entries[at] = index * QUADS_PER_INSTANCE;
            entries[at + 1] = place.word;
            changed = true;
          }
          count += 1;
        }
        drawn = end;
      }
    }
    geometry.instanceCount = count;
    if (changed) texture.needsUpdate = true;
  };
  const look = (renderer: THREE.WebGLRenderer, camera: THREE.Camera) => choose(viewList, renderer, camera, eye.setFromMatrixPosition(camera.matrixWorld));
  mesh.onBeforeRender = (renderer, _scene, camera) => look(renderer, camera);
  mesh.onBeforeShadow = (renderer, _object, _camera, shadowCamera) => choose(shadowList, renderer as THREE.WebGLRenderer, shadowCamera, shadowViewpoint(shadowCamera, eye));

  return {
    mesh,
    prepare(renderer: THREE.WebGLRenderer, camera: THREE.Camera) {
      look(renderer, camera);
      renderer.initTexture(viewList);
    },
    // returns how to remove the page again, or nothing when it does not fit
    add(page: WorldSurfaceTilePage, group: THREE.Group, box: THREE.Box3, place: Section["place"]): (() => void) | undefined {
      const texelRow = freeTexels.take(page.height);
      if (texelRow < 0) return undefined;
      const quadRow = freeQuads.take(quadRows(page));
      if (quadRow < 0) {
        freeTexels.release(texelRow);
        return undefined;
      }
      const words = new Uint32Array(quadRows(page) * QUAD_WIDTH * 4);
      words.set(page.quads);
      const section: Section = { group, box, place, sides: [] };
      const first = quadRow * QUAD_WIDTH;
      for (let quad = 0; quad < page.quads.length / 4; quad += 1) {
        words[quad * 4 + 2]! += texelRow * TEXEL_WIDTH;
        const side = worldQuadFace(words[quad * 4 + 1]!);
        const instance = Math.floor((first + quad) / QUADS_PER_INSTANCE);
        if (section.sides.at(-1)?.side !== side) section.sides.push({ side, start: instance, end: instance });
        section.sides.at(-1)!.end = instance + 1;
      }
      sections.add(section);
      uploads.set(section, [
        { from: createIntegerTexture(words, QUAD_WIDTH, quadRows(page), "RGBA32UI"), to: quads, row: quadRow },
        { from: createIntegerTexture(page.texels, TEXEL_WIDTH, page.height, "R32UI"), to: texels, row: texelRow },
      ]);
      return () => {
        sections.delete(section);
        uploads.delete(section);
        freeTexels.release(texelRow);
        freeQuads.release(quadRow);
      };
    },
  };
}
