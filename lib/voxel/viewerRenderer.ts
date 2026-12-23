import * as THREE from "three";
import { VOXEL_VIEWER_WEBGL_ERROR } from "@/lib/voxel/errors";

let atlasPromise: Promise<THREE.Texture> | null = null;

export function loadAtlasTexture(): Promise<THREE.Texture> {
  atlasPromise ??= new THREE.TextureLoader().loadAsync("/textures/atlas.png").catch((error) => {
    // let the next build try again
    atlasPromise = null;
    throw error;
  });
  return atlasPromise;
}

export function createViewerRenderer(params: THREE.WebGLRendererParameters): THREE.WebGLRenderer {
  try {
    return new THREE.WebGLRenderer({ powerPreference: "high-performance", ...params });
  } catch {
    throw new Error(VOXEL_VIEWER_WEBGL_ERROR);
  }
}

export function disposeViewerRenderer(renderer: THREE.WebGLRenderer) {
  // Aggressively release the WebGL context when cycling through many viewers (mobile browsers are strict).
  try {
    renderer.forceContextLoss();
  } catch {}
  renderer.dispose();
}
