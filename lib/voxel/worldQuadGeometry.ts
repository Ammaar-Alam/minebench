import * as THREE from "three";
import { ATLAS } from "@/lib/blocks/atlas";
import { ATLAS_SAMPLE_GLSL } from "@/lib/voxel/atlasSampling";
import { BLOCK_LIGHT_GLSL, BLOCK_LIGHT_MAX_LEVEL, WORLD_LAMP_POWER } from "@/lib/voxel/blockLight";
import type { VoxelGroup, WorldQuadPayload } from "@/lib/voxel/meshTypes";
import type { VoxelPoint } from "@/lib/voxel/types";
import { VOXEL_WORLD_BATCH_SIZE as SECTION_SIZE, VOXEL_WORLD_MIXED_LEAF_SIZE as LEAF } from "@/lib/voxel/worldLayout";
import { WORLD_SURFACE_PAGE_WIDTH } from "@/lib/voxel/worldSurfaceTiles";
import {
  WORLD_QUAD_BUCKET_NAMES,
  WORLD_QUAD_COLORS,
  WORLD_QUAD_LIGHT_SHIFT,
  WORLD_QUAD_SIDES,
  WORLD_ROOM_COLOR,
  WORLD_ROOM_LAMP_SHARE,
  worldQuadFace,
  worldQuadPlane,
  type WorldQuadBucketName,
} from "@/lib/voxel/worldQuadData";

export const QUADS_PER_INSTANCE = 64;
const QUAD_TEXTURE_WIDTH = 2048;
// per unit of view depth
const WORLD_QUAD_OVERLAP = "0.00001";
const COVER_STEPS = 127;
export const WORLD_QUAD_TEXTURE_CAPACITY = QUAD_TEXTURE_WIDTH ** 2;

export function createIntegerTexture(data: Uint32Array | null, width: number, height: number, format: "RGBA32UI" | "RG32UI" | "R32UI"): THREE.DataTexture {
  const channels = { RGBA32UI: THREE.RGBAIntegerFormat, RG32UI: THREE.RGIntegerFormat, R32UI: THREE.RedIntegerFormat };
  const texture = new THREE.DataTexture(data, width, height, channels[format], THREE.UnsignedIntType);
  texture.internalFormat = format;
  // without data only the memory is reserved
  texture.source.dataReady = data !== null;
  texture.needsUpdate = true;
  return texture;
}

// far meshes hold plain colors and list what each instance draws
// first quad, section, cell size and how much of it shows from 0 to 1
export function packWorldSection(corner: VoxelPoint, scale: number, cover: number): number {
  const [x, y, z] = [corner.x, corner.y, corner.z].map((value) => value / SECTION_SIZE) as [number, number, number];
  return (x | (y << 7) | (z << 14) | (scale << 21) | (Math.round(cover * COVER_STEPS) << 25)) >>> 0;
}

export function createWorldQuadGeometry(
  quads: Uint32Array | null,
  bounds: VoxelGroup["bounds"],
): THREE.InstancedBufferGeometry | null {
  if (!quads?.length) return null;
  if (quads.length % 4 !== 0) throw new Error("World quad data must contain four words per face");
  const count = quads.length / 4;
  if (count > WORLD_QUAD_TEXTURE_CAPACITY) throw new Error("World quad page exceeds texture capacity");
  const width = Math.min(QUAD_TEXTURE_WIDTH, Math.ceil(count / QUADS_PER_INSTANCE) * QUADS_PER_INSTANCE);
  const height = Math.ceil(count / width);
  const data = new Uint32Array(width * height * 4);
  data.set(quads);
  const geometry = createWorldQuadInstances(createIntegerTexture(data, width, height, "RGBA32UI"));
  geometry.instanceCount = Math.ceil(count / QUADS_PER_INSTANCE);
  geometry.userData.worldQuadCount = count;
  geometry.boundingBox = bounds.box.clone();
  geometry.boundingSphere = new THREE.Sphere(bounds.center.clone(), bounds.radius);
  return geometry;
}

// draws faces out of a texture, one instance for each QUADS_PER_INSTANCE of them
export function createWorldQuadInstances(texture: THREE.DataTexture): THREE.InstancedBufferGeometry {
  const vertices = QUADS_PER_INSTANCE * 4;
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute("position", new THREE.Uint8BufferAttribute(Uint8Array.from({ length: vertices }, (_, i) => i), 1));
  geometry.setAttribute("normal", new THREE.Int8BufferAttribute(Int8Array.from({ length: vertices * 3 }, (_, i) => i % 3 === 1 ? 1 : 0), 3));
  geometry.setAttribute("uv", new THREE.Uint8BufferAttribute(Uint8Array.from({ length: vertices * 2 }, (_, i) => [0, 0, 0, 1, 1, 1, 1, 0][i % 8]!), 2));
  geometry.setAttribute("color", new THREE.Uint8BufferAttribute(new Uint8Array(vertices * 3).fill(255), 3, true));
  geometry.setIndex(Array.from({ length: QUADS_PER_INSTANCE * 6 }, (_, i) => Math.floor(i / 6) * 4 + [0, 1, 2, 0, 2, 3][i % 6]!));
  geometry.userData.worldQuadTexture = texture;
  const disposeTexture = () => {
    texture.dispose();
    geometry.removeEventListener("dispose", disposeTexture);
  };
  geometry.addEventListener("dispose", disposeTexture);
  return geometry;
}

const faceNormal = (face: string) => `${face} < 2u
  ? vec3(${face} == 0u ? 1.0 : -1.0, 0.0, 0.0)
  : ${face} < 4u ? vec3(0.0, 0.0, ${face} == 2u ? -1.0 : 1.0)
  : vec3(0.0, ${face} == 4u ? 1.0 : -1.0, 0.0)`;

function quadDecoder(water: boolean): string {
  return `
uint worldQuadCorner = (uint(position.x) + ((worldQuad.w >> 10u) & 1u)) & 3u;
uint worldQuadFace = (worldQuad.y >> 20u) & 7u;
float worldQuadPlane = float(worldQuad.x & 1023u);
float worldQuadU = float((worldQuad.x >> 10u) & 1023u);
float worldQuadV = float((worldQuad.x >> 20u) & 1023u);
float worldQuadWidth = float(worldQuad.y & 1023u);
float worldQuadHeight = float((worldQuad.y >> 10u) & 1023u);
float worldQuadS = worldQuadCorner >= 2u ? 1.0 : 0.0;
float worldQuadT = worldQuadCorner == 1u || worldQuadCorner == 2u ? 1.0 : 0.0;
float worldQuadX = 0.0;
float worldQuadY = 0.0;
float worldQuadZ = 0.0;
if (worldQuadFace < 2u) {
  worldQuadX = worldQuadPlane;
  worldQuadY = ${water ? "worldQuadU + worldQuadT * worldQuadWidth" : "worldQuadV + worldQuadT * worldQuadHeight"};
  worldQuadZ = ${water ? "worldQuadV + (worldQuadFace == 0u ? worldQuadS : 1.0 - worldQuadS) * worldQuadHeight" : "worldQuadU + (worldQuadFace == 0u ? worldQuadS : 1.0 - worldQuadS) * worldQuadWidth"};
} else if (worldQuadFace < 4u) {
  worldQuadX = worldQuadU + (worldQuadFace == 2u ? worldQuadS : 1.0 - worldQuadS) * worldQuadWidth;
  worldQuadY = worldQuadV + worldQuadT * worldQuadHeight;
  worldQuadZ = worldQuadPlane;
} else {
  worldQuadX = worldQuadU + worldQuadT * worldQuadWidth;
  worldQuadY = worldQuadPlane;
  worldQuadZ = worldQuadV + (worldQuadFace == 4u ? 1.0 - worldQuadS : worldQuadS) * worldQuadHeight;
}
vec3 worldQuadPosition = vec3(worldQuadX, worldQuadY, worldQuadZ);
vec3 worldQuadNormal = ${faceNormal("worldQuadFace")};
vec2 worldQuadUv = ${water ? "worldQuadFace >= 2u && worldQuadFace < 4u" : "worldQuadFace < 4u"} ? vec2(worldQuadS * worldQuadWidth, worldQuadT * worldQuadHeight) : vec2(worldQuadS * worldQuadHeight, worldQuadT * worldQuadWidth);
int worldQuadColorIndex = int((worldQuad.w & 3u) * 4u + ((worldQuad.w >> (2u + worldQuadCorner * 2u)) & 3u));
`;
}

const surfaceVaryings = (solid: boolean) => `
uniform highp usampler2D worldSurfaceData;
uniform vec3 worldQuadColors[16];
flat varying uvec2 vWorldSurfaceQuad;
varying vec2 vWorldSurfaceUv;
uint worldSurfaceWord(uint offset) {
  return texelFetch(worldSurfaceData, ivec2(offset % ${WORLD_SURFACE_PAGE_WIDTH}u, offset / ${WORLD_SURFACE_PAGE_WIDTH}u), 0).r;
}
vec2 worldSurfaceSize() {
  return vec2(vWorldSurfaceQuad.x & 1023u, (vWorldSurfaceQuad.x >> 10u) & 1023u);
}
// where the word of a cell is, 0 for a hole
uint worldSurfaceOffset(vec2 uv) {
  uvec2 size = uvec2(worldSurfaceSize());
  uvec2 cell = uvec2(clamp(floor(uv), vec2(0.0), vec2(size) - 1.0));
${solid ? `  return vWorldSurfaceQuad.y + size.y + cell.y * size.x + cell.x;
` : `  uint header = worldSurfaceWord(vWorldSurfaceQuad.y + cell.y);
  uint bit = 1u << cell.x;
  if ((header & bit) == 0u) return 0u;
  uint rank = header & (bit - 1u);
  rank -= (rank >> 1u) & 0x5555u;
  rank = (rank & 0x3333u) + ((rank >> 2u) & 0x3333u);
  rank = (rank + (rank >> 4u)) & 0x0f0fu;
  rank = (rank + (rank >> 8u)) & 31u;
  return vWorldSurfaceQuad.y + size.y + (header >> 16u) + rank;
`}}`;

const SURFACE_SAMPLE_GLSL = `
const vec2 WORLD_SURFACE_TAPS[4] = vec2[4](vec2(-0.125, -0.375), vec2(0.375, -0.125), vec2(-0.375, 0.125), vec2(0.125, 0.375));
vec4 worldSurfaceSum = vec4(0.0);
float worldSurfaceTaps = 0.0;
// found per pixel, large worlds have more corners than pixels
vec2 worldSurfaceMapUv(vec2 uv) {
  uint face = (vWorldSurfaceQuad.x >> 20u) & 7u;
  vec2 size = worldSurfaceSize();
  return face < 4u
    ? vec2(face == 0u || face == 2u ? uv.x : size.x - uv.x, uv.y)
    : vec2(face == 4u ? size.y - uv.y : uv.y, uv.x);
}
void addWorldSurface(sampler2D atlas, vec2 uv, vec2 dx, vec2 dy) {
  uint offset = worldSurfaceOffset(uv);
  if (offset == 0u) return;
  uint word = worldSurfaceWord(offset);
  vec2 origin = vec2(word & 1020u, (word >> 10u) & 1020u) * worldQuadAtlasTexel;
  vec2 st = fract(worldSurfaceMapUv(uv));
  vec4 color = sampleAtlas(atlas, origin + st * worldQuadAtlasTexel * ${ATLAS.tileSize.toFixed(1)}, dx, dy);
  uint flags = (word >> 20u) & 2047u;
  int tint = int(flags & 3u) * 4;
  vec3 c0 = worldQuadColors[tint + int((flags >> 2u) & 3u)];
  vec3 c1 = worldQuadColors[tint + int((flags >> 4u) & 3u)];
  vec3 c2 = worldQuadColors[tint + int((flags >> 6u) & 3u)];
  vec3 c3 = worldQuadColors[tint + int((flags >> 8u) & 3u)];
  if ((flags & 1024u) == 0u) {
    color.rgb *= st.x <= st.y
      ? c0 * (1.0 - st.y) + c1 * (st.y - st.x) + c2 * st.x
      : c0 * (1.0 - st.x) + c2 * st.y + c3 * (st.x - st.y);
  } else {
    color.rgb *= st.x + st.y <= 1.0
      ? c0 * (1.0 - st.x - st.y) + c1 * st.y + c3 * st.x
      : c1 * (1.0 - st.x) + c2 * (st.x + st.y - 1.0) + c3 * (1.0 - st.y);
  }
  worldSurfaceSum += color;
  worldSurfaceTaps += 1.0;
  worldLamp += float((word & 3u) | ((word >> 8u) & 12u)) / ${BLOCK_LIGHT_MAX_LEVEL}.0;
}`;

// msaa only smooths triangle edges so blend blocks inside a pixel here
// a face draws wherever one of its blocks is in the pixel, or lit rooms shine through hole edges
const surfaceMapFragment = (solid: boolean) => `
vec2 worldSurfaceEnd = worldSurfaceSize();
mat2 worldSurfaceCellStep = mat2(dFdx(vWorldSurfaceUv), dFdy(vWorldSurfaceUv));
vec2 worldSurfaceAtlasUv = worldSurfaceMapUv(vWorldSurfaceUv) * worldQuadAtlasTexel * ${ATLAS.tileSize.toFixed(1)};
vec2 worldSurfaceDx = dFdx(worldSurfaceAtlasUv);
vec2 worldSurfaceDy = dFdy(worldSurfaceAtlasUv);
vec2 worldSurfaceReach = (abs(worldSurfaceCellStep[0]) + abs(worldSurfaceCellStep[1])) * 0.375;
vec2 worldSurfaceLast = worldSurfaceEnd - 1.0;
if (clamp(floor(vWorldSurfaceUv - worldSurfaceReach), vec2(0.0), worldSurfaceLast) != clamp(floor(vWorldSurfaceUv + worldSurfaceReach), vec2(0.0), worldSurfaceLast)) for (int tap = 0; tap < 4; tap++) {
  vec2 cellUv = vWorldSurfaceUv + worldSurfaceCellStep * WORLD_SURFACE_TAPS[tap];
  if (any(lessThan(cellUv, vec2(0.0))) || any(greaterThanEqual(cellUv, worldSurfaceEnd))) continue;
  addWorldSurface(map, cellUv, worldSurfaceDx, worldSurfaceDy);
}
if (worldSurfaceTaps == 0.0) addWorldSurface(map, clamp(vWorldSurfaceUv, vec2(0.0001), worldSurfaceEnd - 0.0001), worldSurfaceDx, worldSurfaceDy);
${solid ? "" : "if (worldSurfaceTaps == 0.0) discard;"}
diffuseColor *= worldSurfaceSum / worldSurfaceTaps;
worldLamp /= worldSurfaceTaps;
`;

const SURFACE_COLOR_GLSL = `
vec2 worldSurfaceReach = sign(fract(vWorldSurfaceUv) - 0.5) * fwidth(vWorldSurfaceUv) * 0.5;
uint worldSurfaceCell = worldSurfaceOffset(vWorldSurfaceUv);
if (worldSurfaceCell == 0u) worldSurfaceCell = worldSurfaceOffset(vWorldSurfaceUv + worldSurfaceReach);
if (worldSurfaceCell == 0u) discard;
uint worldSurfaceColor = worldSurfaceWord(worldSurfaceCell);
worldSurfaceGlow = float((worldSurfaceColor >> 24u) & 127u) / 127.0;
diffuseColor.rgb = sRGBTransferEOTF(vec4(uvec4(worldSurfaceColor >> 16u, worldSurfaceColor >> 8u, worldSurfaceColor, 255u) & 255u) / 255.0).rgb;
`;

const COVER_GLSL = `if (vWorldCover < 1.0 && fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= vWorldCover) discard;
`;

// a page without holes finds its cells without reading the rows
function isSolidSurface(quads: Uint32Array, count: number, texels: Uint32Array): boolean {
  for (let offset = 0; offset < count * 4; offset += 4) {
    const width = quads[offset + 1]! & 1023;
    const lastRow = ((quads[offset + 1]! >>> 10) & 1023) - 1;
    if (texels[quads[offset + 2]! + lastRow] !== ((lastRow * width) << 16 | (2 ** width - 1)) >>> 0) return false;
  }
  return true;
}

function patchQuadMaterial(material: THREE.Material, anchor: readonly [number, number, number], water: boolean, data: THREE.DataTexture, surface?: THREE.DataTexture, ranges?: Int32Array | null, solid = false, sealed = false, list?: { value: THREE.DataTexture }): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.worldQuadAnchor = { value: new THREE.Vector3().fromArray(anchor) };
    shader.uniforms.worldQuadColors = { value: WORLD_QUAD_COLORS };
    shader.uniforms.worldQuadAtlasTexel = { value: new THREE.Vector2(1 / ATLAS.atlasWidth, 1 / ATLAS.atlasHeight) };
    shader.uniforms.worldQuadData = { value: data };
    shader.uniforms.worldQuadDataWidth = { value: data.image.width };
    if (surface) shader.uniforms.worldSurfaceData = { value: surface };
    if (ranges) shader.uniforms.worldQuadRanges = { value: ranges };
    if (list) shader.uniforms.worldQuadList = list;
    shader.uniforms.worldLampPower = { value: WORLD_LAMP_POWER.day };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", `#include <common>
uniform highp usampler2D worldQuadData;
uniform int worldQuadDataWidth;
${ranges ? "uniform ivec2 worldQuadRanges[6];" : ""}
${list ? "uniform highp usampler2D worldQuadList;" : ""}
uniform vec3 worldQuadAnchor;
uniform vec3 worldQuadColors[16];
uniform vec2 worldQuadAtlasTexel;
flat varying vec2 vWorldQuadAtlasOrigin;
${surface ? "flat varying uvec2 vWorldSurfaceQuad;\nvarying vec2 vWorldSurfaceUv;" : "flat varying float vWorldLamp;"}
${list ? "flat varying float vWorldCover;" : ""}`)
      .replace("#include <uv_vertex>", `${list ? `uvec2 worldQuadEntry = texelFetch(worldQuadList, ivec2(gl_InstanceID % ${list.value.image.width}, gl_InstanceID / ${list.value.image.width}), 0).xy;
vec3 worldQuadSection = vec3(uvec3(worldQuadEntry.y, worldQuadEntry.y >> 7u, worldQuadEntry.y >> 14u) & 127u) * ${SECTION_SIZE}.0;` : ""}
uint worldQuadIndex = ${list ? "worldQuadEntry.x" : `uint(gl_InstanceID) * ${QUADS_PER_INSTANCE}u`} + (uint(position.x) >> 2u);
${ranges ? `bool worldQuadDrawn = worldQuadIndex < uint(worldQuadRanges[5].y);
for (int range = 0; range < 6; range++) {
  if (worldQuadIndex < uint(worldQuadRanges[range].y)) {
    worldQuadIndex += uint(worldQuadRanges[range].x);
    break;
  }
}` : ""}
uvec4 worldQuad = ${ranges ? "worldQuadDrawn ? " : ""}texelFetch(worldQuadData, ivec2(worldQuadIndex % uint(worldQuadDataWidth), worldQuadIndex / uint(worldQuadDataWidth)), 0)${ranges ? " : uvec4(0u)" : ""};
${quadDecoder(water)}
#include <uv_vertex>
#ifdef USE_MAP
  vMapUv = (mapTransform * vec3(worldQuadUv, 1.0)).xy;
#endif
vWorldQuadAtlasOrigin = vec2(worldQuad.z & 65535u, worldQuad.z >> 16u) * worldQuadAtlasTexel;
${surface ? `vWorldSurfaceQuad = worldQuad.yz;
vWorldSurfaceUv = worldQuadFace < 4u
  ? vec2((worldQuadFace == 0u || worldQuadFace == 2u ? worldQuadS : 1.0 - worldQuadS) * worldQuadWidth, worldQuadT * worldQuadHeight)
  : vec2(worldQuadT * worldQuadWidth, (worldQuadFace == 4u ? 1.0 - worldQuadS : worldQuadS) * worldQuadHeight);` : `vWorldLamp = float((worldQuad.w >> ${WORLD_QUAD_LIGHT_SHIFT}u) & 15u) / ${BLOCK_LIGHT_MAX_LEVEL}.0;`}
${list ? `vWorldCover = float(worldQuadEntry.y >> 25u) / ${COVER_STEPS}.0;` : ""}`)
      .replace("#include <color_vertex>", `#include <color_vertex>
#if defined(USE_COLOR) || defined(USE_COLOR_ALPHA)
  vColor.rgb = worldQuadColors[worldQuadColorIndex];
#endif`)
      .replace("#include <beginnormal_vertex>", "#include <beginnormal_vertex>\nobjectNormal = worldQuadNormal;")
      .replace("#include <begin_vertex>", `#include <begin_vertex>
transformed = worldQuadPosition - worldQuadAnchor;
${list ? `// while it fades a section wins over the finer one it covers
transformed = worldQuadSection + float((worldQuadEntry.y >> 21u) & 15u) * (transformed + (vWorldCover < 1.0 ? worldQuadNormal * 0.01 : vec3(0.0)));` : ""}
${sealed ? `// overlap neighbours slightly to hide gaps
vec2 worldQuadHalf = vec2(worldQuadWidth, worldQuadHeight) * 0.5;
vec3 worldQuadCenter = worldQuadFace < 2u ? vec3(worldQuadPlane, worldQuadV + worldQuadHalf.y, worldQuadU + worldQuadHalf.x)
  : worldQuadFace < 4u ? vec3(worldQuadU + worldQuadHalf.x, worldQuadV + worldQuadHalf.y, worldQuadPlane)
  : vec3(worldQuadU + worldQuadHalf.x, worldQuadPlane, worldQuadV + worldQuadHalf.y);
transformed += sign(worldQuadPosition - worldQuadCenter) * abs((modelViewMatrix * vec4(transformed, 1.0)).z) * ${WORLD_QUAD_OVERLAP};` : ""}
#ifdef USE_ALPHAHASH
  vPosition = transformed;
#endif`);
    if (surface) {
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <normal_pars_fragment>", "uniform mat3 normalMatrix;\nvec3 vNormal;")
        .replace("#include <normal_fragment_begin>", `uint worldSurfaceSide = (vWorldSurfaceQuad.x >> 20u) & 7u;
vNormal = normalMatrix * (${faceNormal("worldSurfaceSide")});
#include <normal_fragment_begin>`);
    }
    if (!water) {
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", `#include <common>
${ATLAS_SAMPLE_GLSL}
uniform vec2 worldQuadAtlasTexel;
flat varying vec2 vWorldQuadAtlasOrigin;
${surface ? surfaceVaryings(solid) : "flat varying float vWorldLamp;"}
${list ? "flat varying float vWorldCover;" : ""}
uniform float worldLampPower;
${BLOCK_LIGHT_GLSL}
float worldLamp = 0.0;
${list ? "float worldSurfaceGlow = 0.0;" : surface ? SURFACE_SAMPLE_GLSL : ""}`)
        .replace("#include <map_fragment>", `${list ? COVER_GLSL + SURFACE_COLOR_GLSL : surface ? surfaceMapFragment(solid) : `#ifdef USE_MAP
  vec2 worldQuadTileSpan = worldQuadAtlasTexel * ${ATLAS.tileSize.toFixed(1)};
  vec2 worldQuadAtlasUv = vWorldQuadAtlasOrigin + fract(vMapUv) * worldQuadTileSpan;
  vec4 sampledDiffuseColor = sampleAtlas(map, worldQuadAtlasUv, dFdx(vMapUv) * worldQuadTileSpan, dFdy(vMapUv) * worldQuadTileSpan);
  diffuseColor *= sampledDiffuseColor;
#endif
worldLamp = vWorldLamp;`}`)
        .replace("#include <emissivemap_fragment>", list ? `// a full glow is a lamp, less of it is a lit window
float worldIsLamp = pow(worldSurfaceGlow, 4.0);
totalEmissiveRadiance += diffuseColor.rgb * mix(worldSurfaceGlow * blockLightTint * vec3(${WORLD_ROOM_LAMP_SHARE.join(", ")}) * worldLampPower, vec3(1.0), worldIsLamp);
diffuseColor.rgb *= 1.0 - worldIsLamp;` : "if (worldLamp > 0.0) totalEmissiveRadiance += diffuseColor.rgb * blockLight(worldLamp) * worldLampPower;");
    }
  };
  material.customProgramCacheKey = () => `voxel-world-quad-batch-${water ? "water" : "atlas"}${surface ? "-surface" : ""}${solid ? "-solid" : ""}${ranges ? "-ranges" : ""}${sealed ? "-sealed" : ""}${list ? "-list" : ""}`;
  material.needsUpdate = true;
}

// shadow maps hold the back faces, the ones seen from the far end of the light
export function shadowViewpoint(shadowCamera: THREE.Camera, target: THREE.Vector3): THREE.Vector3 {
  return shadowCamera.getWorldDirection(target).multiplyScalar(1e9);
}

// sorted surface planes let one draw skip faces pointing away from the camera
function configureSurfaceCulling(mesh: THREE.Mesh, anchor: readonly [number, number, number], data: THREE.DataTexture): Int32Array | null {
  const geometry = mesh.geometry as THREE.InstancedBufferGeometry;
  const count = geometry.userData.worldQuadCount as number;
  const words = data.image.data as Uint32Array;
  const faces: { face: number; start: number; count: number; plane: number }[] = [];
  for (let index = 0; index < count; index += 1) {
    const face = worldQuadFace(words[index * 4 + 1]!);
    const plane = worldQuadPlane(words[index * 4]!);
    let group = faces.at(-1);
    if (group?.face !== face) {
      if (faces.some((entry) => entry.face === face) || faces.length === 6) return null;
      group = { face, start: index, count: 0, plane };
      faces.push(group);
    }
    if (plane < group.plane) return null;
    group.count += 1;
    group.plane = plane;
  }
  const ranges = new Int32Array(12);
  const viewpoint = new THREE.Vector3();
  const inverse = new THREE.Matrix4();
  // keeps the faces that can be seen from a point, or all of them
  const choose = (from: THREE.Vector3 | null) => {
    if (!from) {
      for (let i = 0; i < 6; i += 1) {
        ranges[i * 2] = 0;
        ranges[i * 2 + 1] = count;
      }
      geometry.instanceCount = Math.ceil(count / QUADS_PER_INSTANCE);
    } else {
      from.applyMatrix4(inverse.copy(mesh.matrixWorld).invert());
      let visible = 0;
      for (let i = 0; i < 6; i += 1) {
        const group = faces[i];
        ranges[i * 2] = 0;
        if (group) {
          const { axis, positive } = WORLD_QUAD_SIDES[group.face]!;
          const position = from.getComponent(axis) + anchor[axis];
          let low = group.start, high = low + group.count;
          if (position < worldQuadPlane(words[low * 4]!)) high = low;
          else if (position > group.plane) low = high;
          while (low < high) {
            const mid = (low + high) >>> 1;
            const plane = worldQuadPlane(words[mid * 4]!);
            if (positive ? plane <= position : plane < position) low = mid + 1;
            else high = mid;
          }
          const start = positive ? group.start : low;
          const end = positive ? low : group.start + group.count;
          ranges[i * 2] = start - visible;
          visible += end - start;
        }
        ranges[i * 2 + 1] = visible;
      }
      geometry.instanceCount = Math.ceil(visible / QUADS_PER_INSTANCE);
    }
  };
  choose(null);
  const beforeRender = mesh.onBeforeRender;
  mesh.onBeforeRender = (...args) => {
    const [, , camera, , material] = args;
    choose(camera instanceof THREE.PerspectiveCamera && material.side === THREE.FrontSide ? viewpoint.setFromMatrixPosition(camera.matrixWorld) : null);
    beforeRender.apply(mesh, args);
  };
  const beforeShadow = mesh.onBeforeShadow;
  mesh.onBeforeShadow = (...args) => {
    const [, , , shadowCamera, , material] = args;
    choose(material.side === THREE.BackSide ? shadowViewpoint(shadowCamera, viewpoint) : null);
    beforeShadow.apply(mesh, args);
  };
  return ranges;
}

export function configureWorldQuadMesh(
  mesh: THREE.Mesh,
  anchor: readonly [number, number, number],
  water: boolean,
  surface?: THREE.DataTexture,
  list?: { value: THREE.DataTexture },
): void {
  const data = mesh.geometry.userData.worldQuadTexture as THREE.DataTexture;
  if (!(data instanceof THREE.DataTexture)) throw new Error("World quad geometry data is missing");
  const ranges = surface && !list ? configureSurfaceCulling(mesh, anchor, data) : null;
  const solid = surface !== undefined && !list &&
    isSolidSurface(data.image.data as Uint32Array, mesh.geometry.userData.worldQuadCount, surface.image.data as Uint32Array);
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  // blended quads would show the overlap
  const sealed = !water && !materials[0].transparent;
  for (const material of materials) {
    patchQuadMaterial(material, anchor, water, data, surface, ranges, solid, sealed, list);
    material.vertexColors = !surface;
    material.allowOverride = false;
  }
  const source = materials[0] as THREE.MeshLambertMaterial;
  const depth = new THREE.MeshDepthMaterial({ map: source.map, alphaMap: source.alphaMap, alphaTest: source.alphaTest, side: source.side });
  patchQuadMaterial(depth, anchor, water, data, surface, ranges, solid, sealed, list);
  mesh.customDepthMaterial = depth;
  const geometry = mesh.geometry;
  const disposeDepth = () => {
    depth.dispose();
    surface?.dispose();
    geometry.removeEventListener("dispose", disposeDepth);
  };
  geometry.addEventListener("dispose", disposeDepth);
}

// far windows are solid and show an average room in the light of their lamps
// close ones let the real room through as far as ready says it has faded in
// both draws agree on every pixel in between so nothing changes at once
export function configureWorldGlass(mesh: THREE.Mesh, rooms: {
  // one byte for each leaf of the section
  ready: Uint8Array<ArrayBuffer>;
  // from the mesh to the corner of its section
  offset: THREE.Vector3;
  // fully open and fully closed
  distances: readonly [number, number];
}): void {
  const material = mesh.material as THREE.Material;
  const seeThrough = mesh.userData.worldDepthRole === "source";
  const leaves = SECTION_SIZE / LEAF;
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    compile.call(material, shader, renderer);
    shader.uniforms.worldReadyRooms = { value: new Uint32Array(rooms.ready.buffer) };
    shader.uniforms.worldLeafOffset = { value: rooms.offset };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nuniform vec3 worldLeafOffset;\nvarying vec3 vWorldLeaf;")
      .replace("#include <begin_vertex>", `#include <begin_vertex>\nvWorldLeaf = (worldQuadPosition - worldQuadNormal * 0.5 + worldLeafOffset) / ${LEAF}.0;`);
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>\nuniform uvec4 worldReadyRooms[${leaves ** 3 / 16}];\nvarying vec3 vWorldLeaf;`)
      .replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>
ivec3 worldLeaf = clamp(ivec3(floor(vWorldLeaf)), 0, ${leaves - 1});
int worldRoom = (worldLeaf.y * ${leaves} + worldLeaf.z) * ${leaves} + worldLeaf.x;
float worldOpen = float((worldReadyRooms[worldRoom / 16][(worldRoom / 4) % 4] >> uint((worldRoom % 4) * 8)) & 255u) / 255.0
  * (1.0 - smoothstep(${rooms.distances.map((distance) => distance.toFixed(1)).join(", ")}, length(vViewPosition)));
if (worldOpen ${seeThrough ? "==" : ">"} 0.0) discard;`)
      .replace("#include <opaque_fragment>", `vec3 worldRoomLight = vec3(${WORLD_ROOM_COLOR.join(", ")}) * (irradiance * RECIPROCAL_PI + vec3(${WORLD_ROOM_LAMP_SHARE.join(", ")}) * blockLight(worldLamp) * worldLampPower);
float worldBehind = 1.0 - diffuseColor.a;
float worldSolid = 1.0 - worldBehind * worldOpen;
outgoingLight = (outgoingLight * diffuseColor.a + worldRoomLight * (worldBehind - worldBehind * worldOpen)) / max(worldSolid, 0.001);
diffuseColor.a = worldSolid;
#include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => `${key}:${seeThrough ? "open" : "closed"}-glass-v2`;
  if (seeThrough) return;
  material.transparent = false;
  material.depthWrite = true;
}

export function addWorldQuadMeshes(
  group: THREE.Group,
  worldQuads: WorldQuadPayload,
  materials: Record<WorldQuadBucketName, THREE.Material>,
  bounds: VoxelGroup["bounds"],
): void {
  const addQuads = (kind: WorldQuadBucketName, material: THREE.Material, words: Uint32Array | null, depthOnly: boolean) => {
    if (!words) return;
    const pageWords = WORLD_QUAD_TEXTURE_CAPACITY * 4;
    for (let offset = 0; offset < words.length; offset += pageWords) {
      const geometry = createWorldQuadGeometry(words.subarray(offset, offset + pageWords), bounds);
      const pageMaterial = offset === 0 ? material : material.clone();
      if (!geometry) continue;
      const mesh = new THREE.Mesh(geometry, pageMaterial);
      configureWorldQuadMesh(mesh, worldQuads.anchor, kind === "water");
      if (kind === "water") mesh.renderOrder = 1;
      if (depthOnly) {
        mesh.visible = false;
        mesh.userData.worldDepthRole = "replacement";
      } else if (kind === "transparent" && worldQuads.transparentDepth) {
        mesh.userData.worldDepthRole = "source";
      }
      group.add(mesh);
    }
  };
  for (const kind of WORLD_QUAD_BUCKET_NAMES) addQuads(kind, materials[kind], worldQuads[kind], false);
  if (worldQuads.transparentDepth) {
    addQuads("transparent", materials.transparent.clone(), worldQuads.transparentDepth.quads, true);
  }

  const surfaces = worldQuads.surfaces ?? [];
  for (const [pages, material, depthOnly] of [
    [surfaces.filter((page) => !page.cutout), materials.opaque, false],
    [surfaces.filter((page) => page.cutout), materials.cutout, false],
    [worldQuads.transparentDepth?.surfaces ?? [], materials.transparent, true],
  ] as const) for (const page of pages) {
    const geometry = createWorldQuadGeometry(page.quads, bounds);
    if (!geometry) continue;
    // keep texture residency from retaining the other decoded mesh buckets
    const texels = page.texels.byteLength === page.texels.buffer.byteLength ? page.texels : page.texels.slice();
    const texture = createIntegerTexture(texels, page.width, page.height, "R32UI");
    geometry.userData.worldSurfaceTexture = texture;
    const mesh = new THREE.Mesh(geometry, material.clone());
    configureWorldQuadMesh(mesh, worldQuads.anchor, false, texture);
    if (depthOnly) {
      mesh.visible = false;
      mesh.userData.worldDepthRole = "replacement";
    }
    group.add(mesh);
  }
}

export function renderWorldQuadDepth(meshes: readonly THREE.Mesh[], render: () => void): void {
  const states = meshes.flatMap((mesh) => {
    const depth = mesh.customDepthMaterial;
    return depth ? [{ mesh, depth, material: mesh.material, colorWrite: depth.colorWrite,
      depthWrite: depth.depthWrite, allowOverride: depth.allowOverride, side: depth.side, visible: mesh.visible }] : [];
  });
  try {
    for (const { mesh, depth, material } of states) {
      if (mesh.userData.worldDepthRole) mesh.visible = mesh.userData.worldDepthRole === "replacement";
      const source = Array.isArray(material) ? material[0] : material;
      depth.colorWrite = false;
      depth.depthWrite = true;
      depth.allowOverride = false;
      // shadow rendering can leave the custom depth material facing backwards
      depth.side = source?.side ?? THREE.FrontSide;
      mesh.material = depth;
    }
    render();
  } finally {
    for (const { mesh, depth, material, colorWrite, depthWrite, allowOverride, side, visible } of states) {
      mesh.material = material;
      mesh.visible = visible;
      Object.assign(depth, { colorWrite, depthWrite, allowOverride, side });
    }
  }
}
