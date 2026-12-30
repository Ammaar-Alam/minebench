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
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ powerPreference: "high-performance", ...params });
  } catch {
    throw new Error(VOXEL_VIEWER_WEBGL_ERROR);
  }
  if (renderer.capabilities.reversedDepthBuffer) {
    // three r184 sorts by projected depth without noticing that it is reversed
    renderer.setOpaqueSort((a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder ||
      a.material.id - b.material.id || a.materialVariant - b.materialVariant || b.z - a.z || a.id - b.id);
    renderer.setTransparentSort((a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || a.z - b.z || a.id - b.id);
  }
  return renderer;
}

export function disposeViewerRenderer(renderer: THREE.WebGLRenderer) {
  // Aggressively release the WebGL context when cycling through many viewers (mobile browsers are strict).
  try {
    renderer.forceContextLoss();
  } catch {}
  renderer.dispose();
}
