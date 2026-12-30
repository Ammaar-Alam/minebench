import * as THREE from "three";
import { getAtlasUv, hasAtlasKey } from "@/lib/blocks/atlas";
import type { BlockDefinition } from "@/lib/blocks/palettes";
import { WATER_BLOCK_ID } from "@/lib/blocks/registry";
import { getTextureKey, type Face } from "@/lib/blocks/textures";
import { ATLAS_SAMPLE_GLSL } from "@/lib/voxel/atlasSampling";
import {
  configureAtlasTexture,
  createBucketMaterial,
  createVoxelGroupAsync,
  type CreateVoxelGroupAsyncOpts,
  createVoxelGroupFromMeshPayload,
  disposeObject,
} from "@/lib/voxel/mesh";
import type { VoxelGroup } from "@/lib/voxel/meshTypes";
import type { PackedVoxelBlocks, RenderableVoxelBuild } from "@/lib/voxel/packedBlocks";
import { isVoxelOccluder } from "@/lib/voxel/renderVisibility";
import type { VoxelPoint } from "@/lib/voxel/types";
import { createWorldMeshBatches, packWorldMeshBatch } from "@/lib/voxel/worldMeshSource";
import { decodeWorldRegionPart } from "@/lib/voxel/worldRegionParts";
import { createWorldColumnPool } from "@/lib/voxel/worldColumnPool";
import { createWorldInteriors } from "@/lib/voxel/worldInteriors";
import { decodeWorldMeshPayload, isWorldMeshVersionSupported } from "@/lib/voxel/worldMesh";
import {
  WORLD_QUAD_TINTS,
  worldQuadBucketFor,
  worldQuadTintIndex,
  type WorldQuadBucketName,
} from "@/lib/voxel/worldQuadData";
import { createWorldFarMesh } from "@/lib/voxel/worldFarMesh";
import { createWorldSections, type WorldSections } from "@/lib/voxel/worldSections";
import { worldBatchCorner } from "@/lib/voxel/worldLayout";
import {
  forEachConcurrent,
  parseVoxelWorldManifest,
  parseVoxelWorldRegionPage,
  readVoxelWorldPartBytes,
  type VoxelWorldBounds,
  type VoxelWorldDelivery,
  type VoxelWorldRegion,
  type VoxelWorldUniformRegion,
} from "@/lib/voxel/world";

export type VoxelWorldSceneStats = {
  residentRegions: number;
  uniformRegions: number;
  mixedRegions: number;
  residentRegionPages: number;
  meshBatches: number;
};

type WorldView = {
  camera: THREE.PerspectiveCamera;
  // nothing beyond this is drawn
  distance: number;
  // height of the whole picture
  pixelHeight: number;
};

export type VoxelWorldScene = VoxelGroup & {
  getResidentStats: () => VoxelWorldSceneStats;
  // picks what the next frame draws, true when meshes were added or removed
  update: (view: WorldView) => boolean;
  isSettled: () => boolean;
};

export type VoxelWorldSceneOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: { processedBlocks: number; totalBlocks: number; stageLabel?: string } | null) => void;
  // uploads meshes before they come into view
  renderer?: THREE.WebGLRenderer;
};

type WorldCenter = { x: number; y: number; z: number };
type UniformMaterialKind = WorldQuadBucketName;
type UniformFaceIndex = Map<string, VoxelWorldUniformRegion[]>;
const PART_LOAD_CONCURRENCY = 2;
// how long windows and levels of detail take to change
const FADE_MS = 450;

function worldCenterFromBounds(bounds: VoxelWorldBounds): WorldCenter {
  return {
    x: bounds.origin.x + bounds.size.x / 2,
    y: bounds.origin.y,
    z: bounds.origin.z + bounds.size.z / 2,
  };
}

function emptyBounds(): { box: THREE.Box3; center: THREE.Vector3; radius: number } {
  const origin = new THREE.Vector3(0, 0, 0);
  return { box: new THREE.Box3(origin.clone(), origin.clone()), center: origin, radius: 0.001 };
}

function boundsBox(bounds: VoxelWorldBounds, center: WorldCenter): THREE.Box3 {
  const min = new THREE.Vector3(bounds.origin.x - center.x, bounds.origin.y - center.y, bounds.origin.z - center.z);
  return new THREE.Box3(min, min.clone().add(new THREE.Vector3(bounds.size.x, bounds.size.y, bounds.size.z)));
}

function boundsForWorld(bounds: VoxelWorldBounds | null): { box: THREE.Box3; center: THREE.Vector3; radius: number } {
  if (!bounds) return emptyBounds();
  const center = worldCenterFromBounds(bounds);
  const box = boundsBox(bounds, center);
  const sphere = new THREE.Sphere();
  box.getBoundingSphere(sphere);
  return {
    box,
    center: box.getCenter(new THREE.Vector3()),
    radius: Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere.radius : 0.001,
  };
}

function endOf(bounds: VoxelWorldBounds): VoxelPoint {
  return {
    x: bounds.origin.x + bounds.size.x,
    y: bounds.origin.y + bounds.size.y,
    z: bounds.origin.z + bounds.size.z,
  };
}

function regionBounds(region: Pick<VoxelWorldRegion, "origin" | "size">): VoxelWorldBounds {
  return { origin: region.origin, size: region.size };
}

function patchRepeatingAtlasMaterial(material: THREE.Material) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <uv_pars_vertex>",
        "#include <uv_pars_vertex>\nattribute vec4 atlasUvFrame;\nvarying vec4 vAtlasUvFrame;",
      )
      .replace(
        "#include <uv_vertex>",
        "#include <uv_vertex>\nvAtlasUvFrame = atlasUvFrame;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <uv_pars_fragment>",
        `#include <uv_pars_fragment>\nvarying vec4 vAtlasUvFrame;\n${ATLAS_SAMPLE_GLSL}`,
      )
      .replace(
        "#include <map_fragment>",
        [
          "#ifdef USE_MAP",
          "  vec2 atlasTileSpan = vAtlasUvFrame.zw - vAtlasUvFrame.xy;",
          "  vec2 atlasTileUv = vAtlasUvFrame.xy + fract(vMapUv) * atlasTileSpan;",
          "  vec4 sampledDiffuseColor = sampleAtlas(map, atlasTileUv, dFdx(vMapUv) * atlasTileSpan, dFdy(vMapUv) * atlasTileSpan);",
          "  diffuseColor *= sampledDiffuseColor;",
          "#endif",
        ].join("\n"),
      );
  };
  material.customProgramCacheKey = () => "voxel-world-repeating-atlas-v2";
}

function makeUniformMaterial(kind: UniformMaterialKind, atlasTexture: THREE.Texture): THREE.Material {
  const material = createBucketMaterial(kind, atlasTexture);
  if (kind !== "water") patchRepeatingAtlasMaterial(material);
  return material;
}

type UniformGeometryData = {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  atlasUvFrames: number[];
  indices: number[];
  vertexCount: number;
};

function makeUniformGeometryData(): UniformGeometryData {
  return {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    atlasUvFrames: [],
    indices: [],
    vertexCount: 0,
  };
}

function appendUniformQuad(
  data: UniformGeometryData,
  verts: readonly (readonly [number, number, number])[],
  normal: readonly [number, number, number],
  tint: readonly [number, number, number],
  uvRepeat: readonly [number, number],
  atlasFrame: readonly [number, number, number, number],
) {
  const base = data.vertexCount;
  const uv: readonly (readonly [number, number])[] = [
    [0, 0],
    [0, uvRepeat[1]],
    [uvRepeat[0], uvRepeat[1]],
    [uvRepeat[0], 0],
  ];

  for (let index = 0; index < 4; index += 1) {
    data.positions.push(verts[index][0], verts[index][1], verts[index][2]);
    data.normals.push(normal[0], normal[1], normal[2]);
    data.uvs.push(uv[index][0], uv[index][1]);
    data.colors.push(
      Math.round(tint[0] * 255),
      Math.round(tint[1] * 255),
      Math.round(tint[2] * 255),
    );
    data.atlasUvFrames.push(atlasFrame[0], atlasFrame[1], atlasFrame[2], atlasFrame[3]);
  }

  data.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  data.vertexCount += 4;
}

function buildGeometry(data: UniformGeometryData): THREE.BufferGeometry | null {
  if (data.indices.length === 0) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(data.positions), 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(data.normals), 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(data.uvs), 2));
  geometry.setAttribute("color", new THREE.BufferAttribute(new Uint8Array(data.colors), 3, true));
  geometry.setAttribute("atlasUvFrame", new THREE.BufferAttribute(new Float32Array(data.atlasUvFrames), 4));
  geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(data.indices), 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function fullyOccludedByUniformNeighbor(
  region: VoxelWorldUniformRegion,
  face: Face,
  faceIndex: UniformFaceIndex,
): boolean {
  const regionEnd = endOf(regionBounds(region));
  const axis = face === "east" || face === "west" ? "x" : face === "up" || face === "down" ? "y" : "z";
  const plane = face === "east" || face === "up" || face === "south" ? regionEnd[axis] : region.origin[axis];
  for (const candidate of faceIndex.get(`${face}:${plane}`) ?? []) {
    if (candidate.key === region.key || candidate.kind !== "uniform") continue;
    if (!isVoxelOccluder(candidate.type) && !(region.type === WATER_BLOCK_ID && candidate.type === WATER_BLOCK_ID)) continue;
    const candidateEnd = endOf(regionBounds(candidate));
    const coversY = candidate.origin.y <= region.origin.y && candidateEnd.y >= regionEnd.y;
    const coversX = candidate.origin.x <= region.origin.x && candidateEnd.x >= regionEnd.x;
    const coversZ = candidate.origin.z <= region.origin.z && candidateEnd.z >= regionEnd.z;

    if (face === "east" && candidate.origin.x === regionEnd.x && coversY && coversZ) return true;
    if (face === "west" && candidateEnd.x === region.origin.x && coversY && coversZ) return true;
    if (face === "up" && candidate.origin.y === regionEnd.y && coversX && coversZ) return true;
    if (face === "down" && candidateEnd.y === region.origin.y && coversX && coversZ) return true;
    if (face === "south" && candidate.origin.z === regionEnd.z && coversX && coversY) return true;
    if (face === "north" && candidateEnd.z === region.origin.z && coversX && coversY) return true;
  }
  return false;
}

function appendUniformRegion(
  buckets: Map<UniformMaterialKind, UniformGeometryData>,
  region: VoxelWorldUniformRegion,
  center: WorldCenter,
  faceIndex: UniformFaceIndex,
) {
  const kind = worldQuadBucketFor(region.type);
  const data = buckets.get(kind) ?? makeUniformGeometryData();
  buckets.set(kind, data);

  const x0 = region.origin.x - center.x;
  const y0 = region.origin.y - center.y;
  const z0 = region.origin.z - center.z;
  const x1 = x0 + region.size.x;
  const y1 = y0 + region.size.y;
  const z1 = z0 + region.size.z;
  const faces: Array<{
    face: Face;
    normal: readonly [number, number, number];
    verts: readonly (readonly [number, number, number])[];
    repeat: readonly [number, number];
  }> = [
    { face: "east", normal: [1, 0, 0], verts: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], repeat: [region.size.z, region.size.y] },
    { face: "west", normal: [-1, 0, 0], verts: [[x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0]], repeat: [region.size.z, region.size.y] },
    { face: "north", normal: [0, 0, -1], verts: [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]], repeat: [region.size.x, region.size.y] },
    { face: "south", normal: [0, 0, 1], verts: [[x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1]], repeat: [region.size.x, region.size.y] },
    { face: "up", normal: [0, 1, 0], verts: [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]], repeat: [region.size.z, region.size.x] },
    { face: "down", normal: [0, -1, 0], verts: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], repeat: [region.size.z, region.size.x] },
  ];

  for (const face of faces) {
    if (fullyOccludedByUniformNeighbor(region, face.face, faceIndex)) continue;
    const textureKey = getTextureKey(region.type, face.face);
    if (!hasAtlasKey(textureKey)) continue;
    const uv = getAtlasUv(textureKey);
    appendUniformQuad(
      data,
      face.verts,
      face.normal,
      WORLD_QUAD_TINTS[worldQuadTintIndex(region.type, face.face)]!,
      face.repeat,
      [uv.u0, uv.v0, uv.u1, uv.v1],
    );
  }
}

function buildUniformGroup(
  regions: readonly VoxelWorldUniformRegion[],
  center: WorldCenter,
  atlasTexture: THREE.Texture,
): THREE.Group | null {
  if (regions.length === 0) return null;
  configureAtlasTexture(atlasTexture);
  const faceIndex: UniformFaceIndex = new Map();
  for (const region of regions) {
    const end = endOf(regionBounds(region));
    for (const [face, plane] of [
      ["east", region.origin.x], ["west", end.x],
      ["up", region.origin.y], ["down", end.y],
      ["south", region.origin.z], ["north", end.z],
    ] as const) {
      const key = `${face}:${plane}`;
      const candidates = faceIndex.get(key);
      if (candidates) candidates.push(region);
      else faceIndex.set(key, [region]);
    }
  }
  const buckets = new Map<UniformMaterialKind, UniformGeometryData>();
  for (const region of regions) appendUniformRegion(buckets, region, center, faceIndex);

  const group = new THREE.Group();
  group.name = "VoxelWorldUniformRegions";
  for (const [kind, data] of buckets) {
    const geometry = buildGeometry(data);
    if (!geometry) continue;
    const mesh = new THREE.Mesh(geometry, makeUniformMaterial(kind, atlasTexture));
    if (kind === "transparent" || kind === "water") mesh.renderOrder = 1;
    group.add(mesh);
  }
  return group.children.length > 0 ? group : null;
}

function parseJsonBytes(bytes: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

// a whole city of texels is too much to keep twice
function releaseTexels(group: THREE.Object3D) {
  group.traverse((child) => {
    const texels = child instanceof THREE.Mesh && child.geometry.userData.worldSurfaceTexture as THREE.DataTexture | undefined;
    if (texels) texels.onUpdate = () => { texels.image.data = null as never; };
  });
}

function packedAnchor(packed: PackedVoxelBlocks): WorldCenter {
  if (packed.count <= 0) return { x: 0, y: 0, z: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < packed.count; i += 1) {
    const x = packed.positions[i * 3];
    const y = packed.positions[i * 3 + 1];
    const z = packed.positions[i * 3 + 2];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxZ = Math.max(maxZ, z);
  }
  return { x: (minX + maxX + 1) / 2, y: minY, z: (minZ + maxZ + 1) / 2 };
}

export async function createVoxelWorldScene(
  delivery: VoxelWorldDelivery,
  palette: BlockDefinition[],
  atlasTexture: THREE.Texture,
  opts: VoxelWorldSceneOptions = {},
): Promise<VoxelWorldScene> {
  opts.signal?.throwIfAborted();
  const parsed = parseVoxelWorldManifest(delivery.manifest, {
    allowLocalBlobRefs: Boolean(delivery.resolvePart),
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const manifest = parsed.value;
  const bounds = boundsForWorld(manifest.bounds);
  const center = manifest.bounds ? worldCenterFromBounds(manifest.bounds) : { x: 0, y: 0, z: 0 };
  const group = new THREE.Group();
  group.name = "VoxelWorldScene";
  const controller = new AbortController();
  const signal = controller.signal;
  let disposed = false;
  let pool: ReturnType<typeof createWorldColumnPool> | null = null;
  let interiors: ReturnType<typeof createWorldInteriors> | null = null;
  let sections: WorldSections | null = null;
  const farMesh = createWorldFarMesh(center);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    controller.abort();
    pool?.dispose();
    sections?.dispose();
    interiors?.dispose();
    opts.signal?.removeEventListener("abort", dispose);
    disposeObject(group);
    group.clear();
  };
  opts.signal?.addEventListener("abort", dispose, { once: true });
  let processedBlocks = 0;
  const progress = () => opts.onProgress?.({
    processedBlocks,
    totalBlocks: manifest.exactBlockCount,
    stageLabel: "Building world",
  });

  try {
    progress();
    signal.throwIfAborted();
    const regions = [...manifest.regions ?? []];
    const regionKeys = new Set(regions.map((region) => region.key));
    const pages = manifest.regionPages ?? [];
    const loadedPages = new Array<VoxelWorldRegion[]>(pages.length);
    await forEachConcurrent(pages, PART_LOAD_CONCURRENCY, async (page, index) => {
      const bytes = await readVoxelWorldPartBytes(delivery, page.data, signal);
      signal.throwIfAborted();
      const parsedPage = parseVoxelWorldRegionPage(parseJsonBytes(bytes, "World region page"), {
        gridSize: manifest.gridSize,
        worldBounds: manifest.bounds,
        pageRef: page,
        allowLocalBlobRefs: Boolean(delivery.resolvePart),
      });
      if (!parsedPage.ok) throw new Error(parsedPage.error);
      loadedPages[index] = parsedPage.value.regions;
    });
    // region order determines batch layout, so pages merge in manifest order
    for (const pageRegions of loadedPages) {
      for (const region of pageRegions) {
        if (regionKeys.has(region.key)) throw new Error(`Duplicate world region key: ${region.key}`);
        regionKeys.add(region.key);
        regions.push(region);
      }
    }

    const uniformRegions = regions.filter((region): region is VoxelWorldUniformRegion => region.kind === "uniform");
    const uniformGroup = buildUniformGroup(uniformRegions, center, atlasTexture);
    if (uniformGroup) group.add(uniformGroup);
    processedBlocks = uniformRegions.reduce((sum, region) => sum + region.blockCount, 0);
    progress();

    const preparedMesh = manifest.mesh && await isWorldMeshVersionSupported(manifest.mesh.version) ? manifest.mesh : undefined;
    const batches = createWorldMeshBatches(regions, !preparedMesh);
    if (preparedMesh && delivery.resolvePart && regions.some((region) => region.kind === "mixed" && region.format === "boxes")) {
      pool = createWorldColumnPool(2, manifest.palette);
      interiors = createWorldInteriors({
        regions, center, atlasTexture, pool,
        readPart: (region) => readVoxelWorldPartBytes(delivery, region.data, signal),
      });
      group.add(interiors.group);
    }
    const placeBatch = (rendered: VoxelGroup, origin: VoxelPoint, anchor: WorldCenter) => {
      rendered.group.name = "VoxelWorldMeshBatch";
      rendered.group.position.set(
        origin.x + anchor.x - center.x,
        origin.y + anchor.y - center.y,
        origin.z + anchor.z - center.z,
      );
      return rendered;
    };
    if (preparedMesh) {
      if (preparedMesh.batches.length !== batches.length || preparedMesh.batches.some((ref, index) => {
        const batch = batches[index];
        return ref.blockCount !== batch.regions.reduce((sum, region) => sum + region.blockCount, 0) ||
          (["x", "y", "z"] as const).some((axis) => ref.bounds.origin[axis] !== batch.bounds.origin[axis] || ref.bounds.size[axis] !== batch.bounds.size[axis]);
      })) throw new Error("World mesh batches do not match source regions");
      group.add(farMesh.group);
      sections = createWorldSections(preparedMesh.batches.map(({ bounds: area, blockCount, data, detail = [] }) => ({
        box: boundsBox(area, center),
        scales: [1, ...detail.map((level) => level.scale)],
        async load(scale) {
          const bytes = await readVoxelWorldPartBytes(delivery, detail.find((level) => level.scale === scale)?.data ?? data, signal);
          signal.throwIfAborted();
          const payload = pool ? await pool.run("mesh", { bytes }) : decodeWorldMeshPayload(bytes);
          signal.throwIfAborted();
          const anchor = payload.worldQuads!.anchor;
          // simplified meshes count larger cells from the corner of their section
          const origin = scale === 1 ? area.origin : worldBatchCorner(area.origin);
          if (payload.filteredBlockCount > blockCount || (["x", "y", "z"] as const).some((axis, index) =>
            origin[axis] + (payload.bounds.min[index] + anchor[index] + 1) * scale <= area.origin[axis] ||
            origin[axis] + (payload.bounds.max[index] + anchor[index] - 1) * scale >= area.origin[axis] + area.size[axis],
          )) throw new Error("World mesh payload is outside its source batch");
          return () => {
            if (scale > 1) return farMesh.add(payload, origin, scale, boundsBox(area, center));
            const rendered = createVoxelGroupFromMeshPayload(payload, atlasTexture);
            if (interiors) {
              interiors.prepareBatch(rendered.group, area, anchor);
              releaseTexels(rendered.group);
            }
            return placeBatch(rendered, origin, { x: anchor[0], y: anchor[1], z: anchor[2] });
          };
        },
      })), group, opts.renderer);
      await sections.loadBase((index) => {
        processedBlocks += preparedMesh.batches[index]!.blockCount;
        progress();
      });
    } else for (const batch of batches) {
      signal.throwIfAborted();
      const sourceRegions = [...batch.regions, ...batch.neighbors.filter((region) => region.kind === "mixed")];
      const parts = new Map<string, PackedVoxelBlocks>();
      await forEachConcurrent(sourceRegions, PART_LOAD_CONCURRENCY, async (region) => {
        const bytes = await readVoxelWorldPartBytes(delivery, region.data, signal);
        signal.throwIfAborted();
        parts.set(region.key, decodeWorldRegionPart(region, bytes));
      });
      signal.throwIfAborted();
      const { packed, halo } = packWorldMeshBatch(batch, parts);
      parts.clear();
      const anchor = packedAnchor(packed);
      const rendered = await createVoxelGroupAsync({ version: "1.0", blocks: [], packed }, palette, atlasTexture, {
        signal,
        worldRegion: { size: batch.bounds.size, halo },
      });
      if (signal.aborted) {
        rendered.dispose();
        signal.throwIfAborted();
      }
      group.add(placeBatch(rendered, batch.bounds.origin, anchor).group);
      processedBlocks += packed.count;
      progress();
    }
    signal.throwIfAborted();
    opts.onProgress?.(null);
    signal.throwIfAborted();
    const position = new THREE.Vector3();
    let updated = performance.now();
    return {
      update({ camera, distance, pixelHeight }) {
        if (disposed) return false;
        group.updateWorldMatrix(true, false);
        camera.updateMatrixWorld();
        group.worldToLocal(position.setFromMatrixPosition(camera.matrixWorld));
        const now = performance.now();
        // a slow frame must not turn a fade into a jump
        const step = Math.min(now - updated, 50) / FADE_MS;
        updated = now;
        const blockPixels = pixelHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
        const sectionsChanged = sections?.update({ position, distance, blockPixels, step }) ?? false;
        const changed = (interiors?.update(position, step) ?? false) || sectionsChanged;
        if (opts.renderer) farMesh.prepare(opts.renderer, camera);
        return changed;
      },
      isSettled: () => (sections?.isSettled() ?? true) && (interiors?.isSettled() ?? true),
      group,
      bounds,
      stats: { blockCount: manifest.exactBlockCount },
      getResidentStats: () => ({
        residentRegions: disposed ? 0 : regions.length,
        uniformRegions: disposed ? 0 : uniformRegions.length,
        mixedRegions: disposed ? 0 : regions.length - uniformRegions.length,
        residentRegionPages: disposed ? 0 : pages.length,
        meshBatches: disposed ? 0 : group.children.filter((child) => child.name === "VoxelWorldMeshBatch").length,
      }),
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function isVoxelWorldScene(group: VoxelGroup | null): group is VoxelWorldScene {
  return typeof (group as VoxelWorldScene | null)?.getResidentStats === "function";
}

export async function createVoxelScene(
  build: RenderableVoxelBuild,
  palette: BlockDefinition[],
  atlasTexture: THREE.Texture,
  opts: Omit<CreateVoxelGroupAsyncOpts, "onProgress"> & VoxelWorldSceneOptions = {},
): Promise<VoxelGroup> {
  if (!build.world) return createVoxelGroupAsync(build, palette, atlasTexture, opts);
  const world = { strategy: "worker", cacheStatus: "disabled" } as const;
  opts.onStage?.({ stage: "mesh_started", ...world });
  const scene = await createVoxelWorldScene(build.world, palette, atlasTexture, opts);
  const { blockCount } = scene.stats;
  opts.onStage?.({ stage: "mesh_payload_complete", ...world, blockCount });
  opts.onStage?.({ stage: "three_group_complete", ...world, blockCount });
  return scene;
}
