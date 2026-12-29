import * as THREE from "three";
import { Lensflare, LensflareElement } from "three/examples/jsm/objects/Lensflare.js";
import { BloomPass } from "three/examples/jsm/postprocessing/BloomPass.js";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";
import { enableExplorerShadows } from "@/components/voxel/explorer/shadows";
import {
  enableExplorerFog,
  enableExplorerSkyGradient,
  getExplorerMeteorOpacity,
  getExplorerWorldFogDistance,
  isExplorerSunRayVisible,
  renderExplorerBloomOverlay,
  setExplorerWorldFog,
} from "@/components/voxel/explorer/sky";
import { WORLD_LAMP_POWER } from "@/lib/voxel/blockLight";
import type { VoxelGroup } from "@/lib/voxel/meshTypes";
import { renderWorldQuadDepth } from "@/lib/voxel/worldQuadGeometry";
import type { VoxelWorldManifest } from "@/lib/voxel/world";
import { isVoxelWorldScene } from "@/lib/voxel/worldScene";

const BLOOM_RENDER_SCALE = 0.25;
const EMISSIVE_LAYER = 1;
const SUN_RAY_LAYER = 2;
const DAYLIGHT_COLOR = 0xaed4ef;
const SUN_DIRECTION = new THREE.Vector3(-0.46, 0.72, -0.52).normalize();
const MOON_DIRECTION = new THREE.Vector3(0.48, 0.6, -0.64).normalize();
const DAY_SUN_COLOR = new THREE.Color(0xffe2b3);
const NIGHT_MOONLIGHT_COLOR = new THREE.Color(0xa9c8ff);
const DAY_HEMISPHERE_COLOR = new THREE.Color(0xeaf6ff);
const NIGHT_HEMISPHERE_COLOR = new THREE.Color(0x547bb3);
const DAY_GROUND_COLOR = new THREE.Color(0x4d5548);
const NIGHT_GROUND_COLOR = new THREE.Color(0x111b31);
const DAY_AMBIENT_COLOR = new THREE.Color(0xf4f8ff);
const NIGHT_AMBIENT_COLOR = new THREE.Color(0x263c68);
const DAY_FOG_COLOR = new THREE.Color(DAYLIGHT_COLOR);
const NIGHT_FOG_COLOR = new THREE.Color(0x0b1830);
const SUN_FLARE_COLOR = new THREE.Color(0xffdf9f);
const STAR_LAYER_COUNT = 3;
const STARS_PER_LAYER = 560;
const WORLD_SHADOW_UPDATE_DISTANCE = 256;
const FULL_SCREEN_VERTEX_SHADER = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

function createSunHaloTexture(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const context = canvas.getContext("2d");
  if (context) {
    const gradient = context.createRadialGradient(128, 128, 0, 128, 128, 128);
    gradient.addColorStop(0, "rgba(255, 254, 240, 1)");
    gradient.addColorStop(0.16, "rgba(255, 251, 222, 1)");
    gradient.addColorStop(0.2, "rgba(255, 225, 155, 0.95)");
    gradient.addColorStop(0.34, "rgba(255, 196, 99, 0.3)");
    gradient.addColorStop(0.68, "rgba(255, 174, 76, 0.06)");
    gradient.addColorStop(1, "rgba(255, 165, 64, 0)");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 256, 256);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function createSkyGradientTexture(
  stops: ReadonlyArray<readonly [number, string]>,
): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 256;
  const context = canvas.getContext("2d");
  if (context) {
    const gradient = context.createLinearGradient(0, 0, 0, 256);
    for (const [offset, color] of stops) gradient.addColorStop(offset, color);
    context.fillStyle = gradient;
    context.fillRect(0, 0, 4, 256);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  return texture;
}

function createMoonTexture(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const context = canvas.getContext("2d");
  if (context) {
    const halo = context.createRadialGradient(256, 256, 118, 256, 256, 256);
    halo.addColorStop(0, "rgba(226,238,255,0.38)");
    halo.addColorStop(0.5, "rgba(154,188,236,0.1)");
    halo.addColorStop(1, "rgba(120,164,224,0)");
    context.fillStyle = halo;
    context.fillRect(0, 0, 512, 512);

    const disc = context.createRadialGradient(214, 204, 24, 256, 256, 132);
    disc.addColorStop(0, "#fffdf0");
    disc.addColorStop(0.68, "#e8eef0");
    disc.addColorStop(1, "#aebed0");
    context.fillStyle = disc;
    context.beginPath();
    context.arc(256, 256, 132, 0, Math.PI * 2);
    context.fill();

    context.save();
    context.beginPath();
    context.arc(256, 256, 130, 0, Math.PI * 2);
    context.clip();
    context.fillStyle = "rgba(83,104,128,0.17)";
    for (const [x, y, radius] of [
      [205, 204, 25], [306, 225, 18], [276, 302, 29], [191, 284, 14], [330, 278, 11],
    ] as const) {
      context.beginPath();
      context.ellipse(x, y, radius, radius * 0.76, -0.25, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  return texture;
}

function createMeteorTexture(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 32;
  const context = canvas.getContext("2d");
  if (context) {
    const streak = context.createLinearGradient(0, 0, 256, 0);
    streak.addColorStop(0, "rgba(119,171,255,0)");
    streak.addColorStop(0.72, "rgba(169,207,255,0.38)");
    streak.addColorStop(0.94, "rgba(240,247,255,0.96)");
    streak.addColorStop(1, "rgba(255,255,255,0)");
    context.fillStyle = streak;
    context.fillRect(0, 10, 256, 12);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  return texture;
}

function deterministicUnit(index: number, salt: number): number {
  const value = Math.sin(index * 12.9898 + salt * 78.233) * 43_758.5453;
  return value - Math.floor(value);
}

type ExplorerMeteor = {
  sprite: THREE.Sprite;
  material: THREE.SpriteMaterial;
  start: THREE.Vector3;
  end: THREE.Vector3;
  delay: number;
  duration: number;
};

function createSkyObjects() {
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.MeshBasicMaterial({
      map: createSkyGradientTexture([
        [0, "#4f97cb"],
        [0.55, "#78add3"],
        [1, "#bfdbea"],
      ]),
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    }),
  );
  sky.scale.setScalar(800);
  enableExplorerSkyGradient(sky.material);
  sky.frustumCulled = false;
  sky.renderOrder = -100;

  const nightSky = new THREE.Mesh(
    sky.geometry,
    new THREE.MeshBasicMaterial({
      map: createSkyGradientTexture([
        [0, "#020513"],
        [0.52, "#07132d"],
        [1, "#172c53"],
      ]),
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      transparent: true,
      opacity: 0,
    }),
  );
  nightSky.scale.copy(sky.scale);
  enableExplorerSkyGradient(nightSky.material);
  nightSky.frustumCulled = false;
  nightSky.renderOrder = -99;
  nightSky.visible = false;

  const starMaterials: THREE.PointsMaterial[] = [];
  const stars = new THREE.Group();
  const starColors = [
    new THREE.Color(0xffffff),
    new THREE.Color(0xbfd7ff),
    new THREE.Color(0xffe2bf),
  ];
  for (let layer = 0; layer < STAR_LAYER_COUNT; layer += 1) {
    const positions = new Float32Array(STARS_PER_LAYER * 3);
    const colors = new Float32Array(STARS_PER_LAYER * 3);
    for (let star = 0; star < STARS_PER_LAYER; star += 1) {
      const index = layer * STARS_PER_LAYER + star;
      const y = THREE.MathUtils.lerp(-0.18, 1, deterministicUnit(index, 1));
      const radius = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = deterministicUnit(index, 2) * Math.PI * 2;
      const offset = star * 3;
      positions[offset] = Math.cos(theta) * radius;
      positions[offset + 1] = y;
      positions[offset + 2] = Math.sin(theta) * radius;
      starColors[Math.floor(deterministicUnit(index, 3) * starColors.length)]
        .toArray(colors, offset);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    const material = new THREE.PointsMaterial({
      size: 0.85 + layer * 0.42,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      blending: THREE.AdditiveBlending,
    });
    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = -80;
    stars.add(points);
    starMaterials.push(material);
  }

  const moonTexture = createMoonTexture();
  const moonMaterial = new THREE.SpriteMaterial({
    map: moonTexture,
    color: 0xe4efff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const moon = new THREE.Sprite(moonMaterial);
  moon.renderOrder = -60;

  const meteorTexture = createMeteorTexture();
  const meteorGroup = new THREE.Group();
  const meteorConfigs = [
    [[-0.72, 0.65, -0.24], [-0.2, 0.32, -0.68], 0, -0.55],
    [[0.02, 0.9, -0.36], [0.48, 0.54, -0.7], 0.42, -0.48],
    [[0.56, 0.72, -0.18], [0.82, 0.38, -0.42], 0.86, -0.62],
  ] as const;
  const meteors: ExplorerMeteor[] = meteorConfigs.map(([start, end, delay, rotation]) => {
    const material = new THREE.SpriteMaterial({
      map: meteorTexture,
      color: 0xcfe4ff,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      rotation,
      blending: THREE.AdditiveBlending,
    });
    const sprite = new THREE.Sprite(material);
    sprite.scale.set(0.18, 0.012, 1);
    sprite.visible = false;
    sprite.renderOrder = -50;
    meteorGroup.add(sprite);
    return {
      sprite,
      material,
      start: new THREE.Vector3(...start).normalize(),
      end: new THREE.Vector3(...end).normalize(),
      delay,
      duration: 1.15,
    };
  });

  const atmosphereRoot = new THREE.Group();
  atmosphereRoot.add(sky, nightSky, stars, moon, meteorGroup);

  const hemisphere = new THREE.HemisphereLight();
  const ambient = new THREE.AmbientLight();
  const sun = new THREE.DirectionalLight();
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.00015;
  sun.shadow.normalBias = 0.025;
  sun.shadow.autoUpdate = false;

  const sunFlare = new Lensflare();
  const sunFlareElement = new LensflareElement(
    createSunHaloTexture(),
    440,
    0,
    SUN_FLARE_COLOR.clone(),
  );
  sunFlare.addElement(sunFlareElement);
  atmosphereRoot.add(sunFlare);

  return {
    root: atmosphereRoot,
    sky,
    nightSky,
    stars,
    starMaterials,
    moon,
    moonMaterial,
    moonTexture,
    meteorGroup,
    meteors,
    meteorTexture,
    hemisphere,
    ambient,
    sun,
    sunFlare,
    sunFlareElement,
  };
}

export function createExplorerAtmosphere(
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  renderer: THREE.WebGLRenderer,
  world?: VoxelWorldManifest,
) {
  const atmosphere = createSkyObjects();
  const { sun } = atmosphere;
  const background = new THREE.Color();
  const sceneFog = new THREE.Fog(DAYLIGHT_COLOR);
  // a frame draws the scene several times, render updates it once
  scene.matrixWorldAutoUpdate = false;
  scene.background = background;
  scene.fog = sceneFog;
  scene.add(atmosphere.root, atmosphere.hemisphere, atmosphere.ambient, sun, sun.target);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const worldSize = world?.bounds?.size;
  // far parts are drawn as larger blocks
  const simplified = world?.mesh?.batches.some((batch) => batch.detail) ?? false;
  const worldFogDistance = worldSize && getExplorerWorldFogDistance(worldSize);
  const worldCameraFar = worldSize
    && Math.max(2_048, Math.hypot(worldSize.x, worldSize.y, worldSize.z) * 1.25) * 3;
  const fogUniforms = {
    explorerDaySky: { value: atmosphere.sky.material.map! },
    explorerNightSky: { value: atmosphere.nightSky.material.map! },
    explorerNightBlend: { value: 0 },
    // replaces the value world materials start with
    worldLampPower: { value: WORLD_LAMP_POWER.day },
  };
  const bloomTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthBuffer: true,
  });
  bloomTarget.texture.name = "Explorer.postEffects";
  bloomTarget.texture.generateMipmaps = false;
  const bloomPass = new BloomPass(1, 13, 2);
  const sunRayTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const glowMaterial = new THREE.ShaderMaterial({
    uniforms: {
      bloom: { value: bloomTarget.texture },
      rays: { value: sunRayTarget.texture },
      bloomOpacity: { value: 0 },
      rayOpacity: { value: 0 },
    },
    vertexShader: FULL_SCREEN_VERTEX_SHADER,
    fragmentShader: `
      uniform sampler2D bloom;
      uniform sampler2D rays;
      uniform float bloomOpacity;
      uniform float rayOpacity;
      varying vec2 vUv;

      void main() {
        vec4 glow = bloomOpacity * texture2D(bloom, vUv);
        gl_FragColor = vec4(glow.rgb * glow.a + texture2D(rays, vUv).rgb * rayOpacity, 1.0);
      }
    `,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const glowOverlay = new FullScreenQuad(glowMaterial);
  const bloomDepthMaterial = new THREE.MeshBasicMaterial({ colorWrite: false });
  const worldBloomFog = new THREE.Fog(0x000000);
  const sunRaySpriteMaterial = new THREE.SpriteMaterial({
    map: atmosphere.sunFlareElement.texture,
    color: 0xffffff,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const sunRaySprite = new THREE.Sprite(sunRaySpriteMaterial);
  sunRaySprite.layers.set(SUN_RAY_LAYER);
  scene.add(sunRaySprite);
  const sunRayMaterial = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: bloomTarget.texture },
      lightPosition: { value: new THREE.Vector2(0.5, 0.5) },
      rayColor: { value: new THREE.Color(0xffd2a3) },
    },
    vertexShader: FULL_SCREEN_VERTEX_SHADER,
    fragmentShader: `
      uniform sampler2D tDiffuse;
      uniform vec2 lightPosition;
      uniform vec3 rayColor;
      varying vec2 vUv;

      void main() {
        vec2 sampleUv = vUv;
        vec2 stepUv = (vUv - lightPosition) * 0.88 / 24.0;
        float illumination = 1.0;
        float rays = 0.0;
        for (int i = 0; i < 24; i++) {
          sampleUv -= stepUv;
          vec3 sampleColor = texture2D(tDiffuse, sampleUv).rgb;
          rays += max(max(sampleColor.r, sampleColor.g), sampleColor.b) * illumination * 0.1;
          illumination *= 0.94;
        }
        gl_FragColor = vec4(rayColor * rays * 0.28, 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const sunRayOverlay = new FullScreenQuad(sunRayMaterial);

  let voxelGroup: VoxelGroup | null = null;
  let fogActive = true;
  // one shadow map is too coarse for simplified worlds, so it follows the camera this far
  // and parts behind the fog are hidden, other worlds draw every part into one map
  let reach: number | undefined;
  let nightTarget = false;
  let nightBlend = 0;
  let moonLightActive = false;
  let atmosphereTime = 0;
  let nightElapsed = 0;
  let nextShowerAt = 10;
  let showerStartedAt = -1;
  let showerCount = 0;
  let sunVisibility = 1;
  let hasGlow = false;
  let shadowStale = true;
  const shadowCenter = new THREE.Vector3(Number.POSITIVE_INFINITY, 0, 0);
  const worldQuadMeshes: THREE.Mesh[] = [];
  const preparedMaterials = new WeakSet<THREE.Material>();

  const setCameraFar = (far: number) => {
    camera.far = far;
    camera.updateProjectionMatrix();
    atmosphere.sky.scale.setScalar(camera.far * 0.96);
    atmosphere.nightSky.scale.copy(atmosphere.sky.scale);
    atmosphere.stars.scale.setScalar(camera.far * 0.88);
    atmosphere.meteorGroup.scale.setScalar(camera.far * 0.84);
  };
  const setFog = (enabled: boolean) => {
    fogActive = enabled;
    // fog decides which parts are hidden
    shadowStale = true;
    scene.fog = enabled ? sceneFog : null;
    if (!worldFogDistance || !worldCameraFar) return;
    if (enabled) setExplorerWorldFog(camera, sceneFog, worldBloomFog, worldFogDistance);
    // glow fades out before distant parts lose the detail that carries it
    if (simplified) Object.assign(worldBloomFog, { near: 256, far: 640 });
    setCameraFar(enabled ? camera.far : worldCameraFar);
  };
  const setNight = (enabled: boolean) => {
    nightTarget = enabled;
    if (!enabled) return;
    nightElapsed = 0;
    nextShowerAt = 10;
    showerStartedAt = -1;
    showerCount = 0;
  };
  const aimLight = (center: THREE.Vector3, radius: number, direction: THREE.Vector3) => {
    const lightDistance = Math.max(80, radius * 2.2);
    const shadowRadius = radius * 1.1;
    // whole texel steps keep edges still while the map follows the camera
    const texel = (2 * shadowRadius) / sun.shadow.mapSize.x;
    const right = new THREE.Vector3(0, 1, 0).cross(direction).normalize();
    for (const axis of [right, new THREE.Vector3().crossVectors(direction, right)]) {
      const offset = center.dot(axis);
      center.addScaledVector(axis, Math.round(offset / texel) * texel - offset);
    }
    sun.target.position.copy(center);
    sun.position.copy(center).addScaledVector(direction, lightDistance);
    const shadowCamera = sun.shadow.camera;
    shadowCamera.left = -shadowRadius;
    shadowCamera.right = shadowRadius;
    shadowCamera.top = shadowRadius;
    shadowCamera.bottom = -shadowRadius;
    shadowCamera.near = 0.1;
    shadowCamera.far = lightDistance + radius * 2;
    shadowCamera.updateProjectionMatrix();
    sun.target.updateMatrixWorld();
    sun.shadow.needsUpdate = true;
  };
  const updateShadow = () => {
    if (!voxelGroup) return;
    const { bounds } = voxelGroup;
    const moved = reach && shadowCenter.distanceToSquared(camera.position) > WORLD_SHADOW_UPDATE_DISTANCE ** 2;
    const settled = !isVoxelWorldScene(voxelGroup) || voxelGroup.isSettled();
    // without a map the graphics card refuses to draw anything that receives shadows
    if (sun.shadow.map && !moved && !(shadowStale && settled)) return;
    shadowStale = false;
    shadowCenter.copy(camera.position);
    aimLight(
      reach ? camera.position.clone().setY(bounds.center.y) : bounds.center.clone(),
      reach ?? Math.max(8, bounds.radius),
      moonLightActive ? MOON_DIRECTION : SUN_DIRECTION,
    );
  };
  const prepareVoxelMeshes = (group: THREE.Object3D) => {
    hasGlow = false;
    worldQuadMeshes.length = 0;
    group.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      if (child.customDepthMaterial) worldQuadMeshes.push(child);
      const materials = Array.isArray(child.material) ? child.material : [child.material];
      for (const material of materials) {
        if (preparedMaterials.has(material)) continue;
        preparedMaterials.add(material);
        enableExplorerFog(material, fogUniforms);
        if (material instanceof THREE.MeshLambertMaterial) enableExplorerShadows(material);
      }
      child.castShadow = materials.every((material) => !material.transparent);
      child.receiveShadow = true;
      if (!materials.some((material) => material instanceof THREE.MeshBasicMaterial)) return;
      hasGlow = true;
      child.layers.enable(EMISSIVE_LAYER);
    });
  };
  const updateWorldMeshes = () => {
    if (!isVoxelWorldScene(voxelGroup)) return;
    const distance = fogActive && reach ? reach : Number.POSITIVE_INFINITY;
    if (voxelGroup.update({ camera, distance, pixelHeight: renderer.domElement.height })) prepareVoxelMeshes(voxelGroup.group);
    if (!voxelGroup.isSettled()) shadowStale = true;
  };
  const setBuild = (next: VoxelGroup) => {
    voxelGroup = next;
    reach = simplified && worldFogDistance! < next.bounds.radius ? worldFogDistance : undefined;
    prepareVoxelMeshes(next.group);
    if (!worldSize) {
      const size = next.bounds.box.getSize(new THREE.Vector3());
      const span = Math.max(size.x, size.z);
      sceneFog.near = THREE.MathUtils.clamp(span * 0.35, 48, 96);
      sceneFog.far = THREE.MathUtils.clamp(span * 1.5, 160, 512);
      setCameraFar(Math.max(1_000, sceneFog.far * 3));
    }
    setFog(fogActive);
  };
  const resize = (width: number, height: number) => {
    const bloomWidth = Math.max(1, Math.round(width * BLOOM_RENDER_SCALE));
    const bloomHeight = Math.max(1, Math.round(height * BLOOM_RENDER_SCALE));
    bloomTarget.setSize(bloomWidth, bloomHeight);
    bloomPass.setSize(bloomWidth, bloomHeight);
    sunRayTarget.setSize(bloomWidth, bloomHeight);
  };

  const bloomClearColor = new THREE.Color();
  const sunRayScreenPosition = new THREE.Vector3();
  // runs before the frame, leaving the screen and coming back costs more than the effects
  const renderGlow = (seconds: number): boolean => {
    sunRayScreenPosition.copy(sunRaySprite.position).project(camera);
    const hasSunRays = sunVisibility > 0.01 && isExplorerSunRayVisible(
      sunRayScreenPosition.x,
      sunRayScreenPosition.y,
      sunRayScreenPosition.z,
    );
    glowMaterial.uniforms.rayOpacity.value = Number(hasSunRays);
    glowMaterial.uniforms.bloomOpacity.value = hasGlow ? 0.62 : 0;
    if (!hasSunRays && !hasGlow) return false;

    const fog = scene.fog;
    const overrideMaterial = scene.overrideMaterial;
    const atmosphereVisible = atmosphere.root.visible;
    const layerMask = camera.layers.mask;
    const far = camera.far;
    renderer.getClearColor(bloomClearColor);
    const clearAlpha = renderer.getClearAlpha();
    try {
      scene.background = null;
      scene.fog = simplified || (fogActive && worldSize) ? worldBloomFog : null;
      atmosphere.root.visible = false;
      renderer.setClearColor(0x000000, 0);
      renderer.setRenderTarget(bloomTarget);
      camera.layers.set(0);
      if (simplified && !hasSunRays) {
        // nothing behind the last glow can hide one
        camera.far = worldBloomFog.far;
        camera.updateProjectionMatrix();
      }
      scene.overrideMaterial = bloomDepthMaterial;
      renderWorldQuadDepth(worldQuadMeshes, () => renderer.render(scene, camera));
      scene.overrideMaterial = null;

      if (hasSunRays) {
        camera.layers.set(SUN_RAY_LAYER);
        renderExplorerBloomOverlay(renderer, () => renderer.render(scene, camera));
        renderer.setRenderTarget(sunRayTarget);
        sunRayMaterial.uniforms.lightPosition.value.set(
          sunRayScreenPosition.x * 0.5 + 0.5,
          sunRayScreenPosition.y * 0.5 + 0.5,
        );
        sunRayOverlay.render(renderer);
      }

      if (hasGlow) {
        renderer.setRenderTarget(bloomTarget);
        renderer.clear(true, false, false);
        camera.layers.set(EMISSIVE_LAYER);
        renderExplorerBloomOverlay(renderer, () => renderer.render(scene, camera));
      }
    } finally {
      camera.layers.mask = layerMask;
      camera.far = far;
      camera.updateProjectionMatrix();
      scene.background = background;
      scene.fog = fog;
      scene.overrideMaterial = overrideMaterial;
      atmosphere.root.visible = atmosphereVisible;
      renderer.setClearColor(bloomClearColor, clearAlpha);
      renderer.setRenderTarget(null);
    }
    if (hasGlow) bloomPass.render(renderer, bloomTarget, bloomTarget, seconds, false);
    renderer.setRenderTarget(null);
    return true;
  };
  const update = (seconds: number, reducedMotion: boolean) => {
    nightBlend = reducedMotion
      ? Number(nightTarget)
      : THREE.MathUtils.damp(nightBlend, Number(nightTarget), 2.4, seconds);
    if (Math.abs(nightBlend - Number(nightTarget)) < 0.001) {
      nightBlend = Number(nightTarget);
    }

    const dayLight = 1 - THREE.MathUtils.smoothstep(nightBlend, 0, 0.54);
    const moonLight = THREE.MathUtils.smoothstep(nightBlend, 0.46, 1);
    sunVisibility = 1 - THREE.MathUtils.smoothstep(nightBlend, 0, 0.72);
    atmosphere.sky.visible = nightBlend < 0.999;
    atmosphere.nightSky.visible = nightBlend > 0.001;
    atmosphere.nightSky.material.opacity = nightBlend;
    fogUniforms.explorerNightBlend.value = nightBlend;
    fogUniforms.worldLampPower.value = THREE.MathUtils.lerp(WORLD_LAMP_POWER.day, WORLD_LAMP_POWER.night, nightBlend);
    atmosphere.hemisphere.color.lerpColors(
      DAY_HEMISPHERE_COLOR,
      NIGHT_HEMISPHERE_COLOR,
      nightBlend,
    );
    atmosphere.hemisphere.groundColor.lerpColors(
      DAY_GROUND_COLOR,
      NIGHT_GROUND_COLOR,
      nightBlend,
    );
    atmosphere.hemisphere.intensity = THREE.MathUtils.lerp(0.98, 0.42, nightBlend);
    atmosphere.ambient.color.lerpColors(DAY_AMBIENT_COLOR, NIGHT_AMBIENT_COLOR, nightBlend);
    atmosphere.ambient.intensity = THREE.MathUtils.lerp(0.14, 0.11, nightBlend);
    atmosphere.sun.color.lerpColors(DAY_SUN_COLOR, NIGHT_MOONLIGHT_COLOR, moonLight);
    atmosphere.sun.intensity = 3.5 * dayLight + 0.42 * moonLight;
    background.lerpColors(DAY_FOG_COLOR, NIGHT_FOG_COLOR, nightBlend);
    sceneFog.color.lerpColors(DAY_FOG_COLOR, NIGHT_FOG_COLOR, nightBlend);
    renderer.toneMappingExposure = THREE.MathUtils.lerp(1.1, 1.04, nightBlend);

    atmosphere.moonMaterial.opacity =
      THREE.MathUtils.smoothstep(nightBlend, 0.22, 0.86) * 0.96;
    atmosphere.sunFlareElement.color
      .copy(SUN_FLARE_COLOR)
      .multiplyScalar(sunVisibility);
    atmosphere.sunFlare.visible = sunVisibility > 0.01;
    sunRaySpriteMaterial.opacity = sunVisibility;

    if (!reducedMotion) {
      atmosphereTime += seconds;
      atmosphere.stars.rotation.y += seconds * 0.00045;
    }
    for (let layer = 0; layer < atmosphere.starMaterials.length; layer += 1) {
      const twinkle = 0.65 + Math.sin(atmosphereTime * (0.72 + layer * 0.17) + layer * 2.1) * 0.13;
      atmosphere.starMaterials[layer].opacity = nightBlend * twinkle;
    }

    const shouldUseMoonLight = nightBlend >= 0.5;
    if (shouldUseMoonLight !== moonLightActive && voxelGroup) {
      moonLightActive = shouldUseMoonLight;
      shadowStale = true;
    }

    if (reducedMotion || !nightTarget || nightBlend < 0.9) {
      atmosphere.meteorGroup.visible = false;
      for (const meteor of atmosphere.meteors) meteor.sprite.visible = false;
      return;
    }
    nightElapsed += seconds;
    if (showerStartedAt < 0 && nightElapsed >= nextShowerAt) {
      showerStartedAt = nightElapsed;
    }
    let meteorVisible = false;
    if (showerStartedAt >= 0) {
      const showerAge = nightElapsed - showerStartedAt;
      for (const meteor of atmosphere.meteors) {
        const opacity = getExplorerMeteorOpacity(
          showerAge,
          meteor.delay,
          meteor.duration,
        );
        const progress = THREE.MathUtils.clamp(
          (showerAge - meteor.delay) / meteor.duration,
          0,
          1,
        );
        meteor.sprite.position.lerpVectors(meteor.start, meteor.end, progress).normalize();
        meteor.material.opacity = opacity * 0.88 * nightBlend;
        meteor.sprite.visible = opacity > 0;
        meteorVisible ||= meteor.sprite.visible;
      }
      const lastMeteor = atmosphere.meteors[atmosphere.meteors.length - 1];
      if (showerAge > lastMeteor.delay + lastMeteor.duration) {
        showerStartedAt = -1;
        showerCount += 1;
        nextShowerAt = nightElapsed + 38 + (showerCount % 3) * 9;
      }
    }
    atmosphere.meteorGroup.visible = meteorVisible;
  };
  const render = (seconds: number) => {
    const sunDistance = camera.far * 0.9;
    atmosphere.root.position.copy(camera.position);
    atmosphere.sunFlare.position.copy(SUN_DIRECTION).multiplyScalar(sunDistance);
    atmosphere.moon.position.copy(MOON_DIRECTION).multiplyScalar(sunDistance);
    sunRaySprite.position.copy(camera.position).addScaledVector(SUN_DIRECTION, sunDistance);
    const viewHeight = 2 * sunDistance * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    sunRaySprite.scale.set(viewHeight * 0.18, viewHeight * 0.18, 1);
    atmosphere.moon.scale.set(viewHeight * 0.075, viewHeight * 0.075, 1);
    updateWorldMeshes();
    updateShadow();
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    const glowing = renderGlow(seconds);
    // meshes hold their depth materials until here
    renderer.shadowMap.needsUpdate = sun.shadow.needsUpdate;
    renderer.render(scene, camera);
    if (glowing) renderExplorerBloomOverlay(renderer, () => glowOverlay.render(renderer));
  };
  const dispose = () => {
    atmosphere.sunFlare.dispose();
    sunRaySpriteMaterial.dispose();
    sunRayMaterial.dispose();
    sunRayOverlay.dispose();
    bloomDepthMaterial.dispose();
    glowMaterial.dispose();
    glowOverlay.dispose();
    sunRayTarget.dispose();
    bloomPass.dispose();
    bloomTarget.dispose();
    atmosphere.sky.material.map?.dispose();
    atmosphere.nightSky.material.map?.dispose();
    atmosphere.sky.geometry.dispose();
    atmosphere.sky.material.dispose();
    atmosphere.nightSky.material.dispose();
    atmosphere.stars.traverse((child) => {
      if (child instanceof THREE.Points) child.geometry.dispose();
    });
    for (const material of atmosphere.starMaterials) material.dispose();
    atmosphere.moonTexture.dispose();
    atmosphere.moonMaterial.dispose();
    atmosphere.meteorTexture.dispose();
    for (const meteor of atmosphere.meteors) meteor.material.dispose();
  };

  return { setBuild, setFog, setNight, resize, update, render, dispose };
}
