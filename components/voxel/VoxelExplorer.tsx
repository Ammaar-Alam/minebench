"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { createExplorerAtmosphere } from "@/components/voxel/explorer/atmosphere";
import {
  ExplorerBuildMenu,
  useExplorerBuild,
  type ExplorerBuildOption,
  type LoadedExplorerBuild,
  type VoxelExplorerBuild,
} from "@/components/voxel/explorer/builds";
import { createExplorerCollisionWorld } from "@/components/voxel/explorer/collision";
import {
  applyExplorerBlockLighting,
  createExplorerBlockLightGrid,
} from "@/components/voxel/explorer/lighting";
import { createExplorerPlayer } from "@/components/voxel/explorer/player";
import { createExplorerSharpness } from "@/components/voxel/explorer/sharpness";
import { getPalette } from "@/lib/blocks/palettes";
import { createPublicMeshCacheKey } from "@/lib/voxel/meshPayloadCache";
import type { VoxelGroup } from "@/lib/voxel/meshTypes";
import { voxelBuildBlockCount } from "@/lib/voxel/packedBlocks";
import { createViewerRenderer, disposeViewerRenderer, loadAtlasTexture } from "@/lib/voxel/viewerRenderer";
import { createVoxelScene, isVoxelWorldScene } from "@/lib/voxel/worldScene";

const MAX_FRAME_SECONDS = 0.05;
const displayRatio = () => Math.min(window.devicePixelRatio || 1, 2);
const EXPLORER_KEY_CLASS = "mb-kbd inline-flex h-5 min-w-5 items-center justify-center rounded border-current bg-transparent px-1 py-0 text-[10px] leading-none text-inherit";
const EXPLORER_HINT_CLASS = "flex h-11 flex-col items-center justify-center gap-1";


function ExplorerScene({
  build,
  buildId,
  pinnedBuild,
  onSelectBuild,
  onExit,
}: {
  build: LoadedExplorerBuild;
  buildId: string;
  pinnedBuild?: ExplorerBuildOption;
  onSelectBuild: (buildId: string) => void;
  onExit: () => void;
}) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const atmosphereRef = useRef<ReturnType<typeof createExplorerAtmosphere> | null>(null);
  const playerRef = useRef<ReturnType<typeof createExplorerPlayer> | null>(null);
  const browseButtonRef = useRef<HTMLButtonElement | null>(null);
  const [ready, setReady] = useState(false);
  const [locked, setLocked] = useState(false);
  const [entered, setEntered] = useState(false);
  const [noclip, setNoclip] = useState(true);
  const [fogEnabled, setFogEnabled] = useState(true);
  const [night, setNight] = useState(false);
  const [fps, setFps] = useState(0);
  const [loading, setLoading] = useState("Building");
  const [error, setError] = useState<string | null>(null);
  const [buildMenuOpen, setBuildMenuOpen] = useState(false);
  const meshCacheKey = useMemo(
    () =>
      createPublicMeshCacheKey({
        checksum: build.checksum,
        variant: "full",
        palette: build.palette,
        blockCount: voxelBuildBlockCount(build.voxelBuild),
      }),
    [build],
  );

  const toggleFog = useCallback(() => setFogEnabled((enabled) => !enabled), []);
  const toggleNight = useCallback(() => setNight((enabled) => !enabled), []);
  const closeBuildMenu = useCallback(() => {
    setBuildMenuOpen(false);
    window.requestAnimationFrame(() => browseButtonRef.current?.focus());
  }, []);
  const selectBuild = useCallback((nextBuildId: string) => {
    setBuildMenuOpen(false);
    onSelectBuild(nextBuildId);
  }, [onSelectBuild]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const abortController = new AbortController();
    let disposed = false;
    let voxelGroup: VoxelGroup | null = null;

    setReady(false);
    setLocked(false);
    setEntered(false);
    setNoclip(true);
    setFogEnabled(true);
    setNight(false);
    setFps(0);
    setLoading("Building");
    setError(null);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 1_000);
    let renderer: THREE.WebGLRenderer;
    try {
      // walking needs a near plane at the eye, far buildings would flicker without reversed depth
      renderer = createViewerRenderer({ antialias: true, reversedDepthBuffer: true });
    } catch (rendererError) {
      setError(rendererError instanceof Error ? rendererError.message : "Couldn't open the explorer");
      return;
    }
    mount.appendChild(renderer.domElement);
    const atmosphere = createExplorerAtmosphere(
      scene,
      camera,
      renderer,
      build.voxelBuild.world?.manifest,
    );
    atmosphereRef.current = atmosphere;
    const player = createExplorerPlayer(camera, renderer.domElement, abortController.signal, {
      lock() {
        setLocked(true);
        setEntered(true);
        setError(null);
      },
      unlock: () => setLocked(false),
      noclip: setNoclip,
      toggleFog,
      toggleNight,
      streamError(streamError) {
        console.warn("Voxel world stream failed", streamError);
        setError(streamError instanceof Error ? streamError.message : "World failed to load");
      },
    });
    playerRef.current = player;

    const sharpnessFor = createExplorerSharpness();
    let sharpness = 1;
    const resize = () => {
      const width = mount.clientWidth;
      const height = mount.clientHeight;
      if (width <= 0 || height <= 0) return;
      const ratio = displayRatio();
      // the window can move to a display with fewer pixels
      const pixelRatio = Math.max(ratio * sharpness, Math.min(ratio, 1));
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(width, height, true);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      atmosphere.resize(width * pixelRatio, height * pixelRatio);
    };
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(mount);
    resize();

    const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let animationFrame = 0;
    let lastFrameAt = performance.now();
    let fpsWindowAt = lastFrameAt;
    let fpsFrames = 0;
    let placed = false;
    const render = (now: number) => {
      const seconds = Math.min(MAX_FRAME_SECONDS, Math.max(0, (now - lastFrameAt) / 1_000));
      lastFrameAt = now;
      fpsFrames += 1;
      if (now - fpsWindowAt >= 750) {
        const measured = Math.round((fpsFrames * 1_000) / (now - fpsWindowAt));
        setFps(measured);
        fpsFrames = 0;
        fpsWindowAt = now;
        const next = placed ? sharpnessFor(measured, displayRatio()) : sharpness;
        if (next !== sharpness) {
          sharpness = next;
          resize();
        }
      }
      const reducedMotion = reducedMotionQuery.matches;
      player.update(seconds);
      atmosphere.update(seconds, reducedMotion);
      player.withViewBob(seconds, reducedMotion, () => atmosphere.render(seconds));
      animationFrame = window.requestAnimationFrame(render);
    };
    animationFrame = window.requestAnimationFrame(render);

    void (async () => {
      const groupPromise = loadAtlasTexture().then((atlas) =>
        createVoxelScene(build.voxelBuild, getPalette(build.palette), atlas, {
          signal: abortController.signal,
          renderer,
          cacheKey: meshCacheKey,
          onProgress(progress) {
            if (!disposed) setLoading(progress ? progress.stageLabel ?? "Building" : "");
          },
        }),
      );
      try {
        const [collisionWorld, nextVoxelGroup, blockLightGrid] = await Promise.all([
          createExplorerCollisionWorld(build.voxelBuild, {
            signal: abortController.signal,
            onProgress() {
              if (!disposed) setLoading("Preparing collision");
            },
          }),
          groupPromise,
          build.voxelBuild.world
            ? null
            : createExplorerBlockLightGrid(build.voxelBuild, {
                signal: abortController.signal,
                onProgress(stage) {
                  if (!disposed) setLoading(stage);
                },
              }),
        ]);
        if (disposed) {
          nextVoxelGroup.dispose();
          return;
        }

        voxelGroup = nextVoxelGroup;
        if (blockLightGrid) {
          await applyExplorerBlockLighting(
            voxelGroup.group,
            voxelGroup.bounds.box,
            blockLightGrid,
            {
              signal: abortController.signal,
              onProgress(stage) {
                if (!disposed) setLoading(stage);
              },
            },
          );
        }
        atmosphere.setBuild(voxelGroup);
        scene.add(voxelGroup.group);
        await player.spawn(collisionWorld);
        // the first update from where the player stands is what starts loading
        if (isVoxelWorldScene(voxelGroup)) do {
          setLoading("Loading world");
          await new Promise((resolve) => window.setTimeout(resolve, 50));
        } while (!disposed && !voxelGroup.isSettled());
        if (disposed) return;
        placed = true;
        setLoading("");
        setReady(true);
      } catch (loadError) {
        // the group can still finish after another step fails
        if (!voxelGroup) void groupPromise.then((group) => group.dispose(), () => {});
        if (disposed) return;
        abortController.abort();
        if (voxelGroup) {
          scene.remove(voxelGroup.group);
          voxelGroup.dispose();
          voxelGroup = null;
        }
        console.warn("Voxel explorer setup failed", loadError);
        setError(loadError instanceof Error ? loadError.message : "Explorer failed to start");
      }
    })();

    return () => {
      disposed = true;
      abortController.abort();
      atmosphereRef.current = null;
      playerRef.current = null;
      resizeObserver.disconnect();
      window.cancelAnimationFrame(animationFrame);
      player.dispose();
      voxelGroup?.dispose();
      atmosphere.dispose();
      disposeViewerRenderer(renderer);
      renderer.domElement.remove();
    };
  }, [build, meshCacheKey, toggleFog, toggleNight]);

  useEffect(() => atmosphereRef.current?.setFog(fogEnabled), [fogEnabled]);
  useEffect(() => atmosphereRef.current?.setNight(night), [night]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[oklch(0.86_0.055_235)] text-slate-950">
      <div ref={mountRef} className="absolute inset-0" />

      {ready && locked ? (
        <div aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2">
          <span className="absolute left-1/2 top-0 h-4 w-px -translate-x-1/2 bg-white/85 shadow-[0_0_1px_rgba(0,0,0,0.9)]" />
          <span className="absolute left-0 top-1/2 h-px w-4 -translate-y-1/2 bg-white/85 shadow-[0_0_1px_rgba(0,0,0,0.9)]" />
        </div>
      ) : null}

      {ready ? (
        <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2 rounded bg-slate-950/55 px-2.5 py-1.5 text-[11px] font-semibold text-white backdrop-blur-sm">
          <span>{noclip ? "Noclip" : "Walking"}</span>
          <span className="text-white/45">·</span>
          <span className="tabular-nums text-white/75">{fps} FPS</span>
          {loading ? <span role="status" className="text-white/75">{loading}</span> : null}
        </div>
      ) : null}

      {!locked ? (
        <div className="absolute inset-0 bg-slate-950/20">
          {buildMenuOpen ? (
            <ExplorerBuildMenu
              currentBuildId={buildId}
              pinnedBuild={pinnedBuild}
              onClose={closeBuildMenu}
              onSelect={selectBuild}
            />
          ) : (
            <div className="flex h-full items-center justify-center">
              <div className="flex flex-col items-center gap-3 rounded-md bg-slate-950/70 px-6 py-5 text-white backdrop-blur-sm">
                {error ? <p className="max-w-sm text-center text-sm text-white/85">{error}</p> : null}
                {ready || !error ? (
                  <button
                    type="button"
                    disabled={!ready}
                    onClick={() => playerRef.current?.enter()}
                    className="rounded bg-white/90 px-5 py-2 text-sm font-semibold text-slate-950 transition-colors hover:bg-white disabled:cursor-wait disabled:bg-white/20 disabled:text-white/65"
                  >
                    {ready ? (entered ? "Resume" : "Enter") : loading}
                  </button>
                ) : null}
                <button
                  ref={browseButtonRef}
                  type="button"
                  onClick={() => setBuildMenuOpen(true)}
                  className="text-xs font-medium text-white/65 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/65"
                >
                  Builds
                </button>
                <button
                  type="button"
                  onClick={onExit}
                  className="text-xs font-medium text-white/65 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/65"
                >
                  Exit
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {ready && !buildMenuOpen ? (
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex justify-center">
          <div className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-2 rounded-md bg-slate-950/70 p-1 text-sm font-medium text-white/80 backdrop-blur-sm sm:text-xs">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-pressed={fogEnabled}
                onClick={toggleFog}
                className={`inline-flex h-11 items-center gap-1.5 rounded px-3 font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/65 sm:px-2.5 motion-reduce:transition-none ${fogEnabled ? "bg-white/90 text-slate-950" : "hover:bg-white/10 hover:text-white"}`}
              >
                <kbd aria-hidden="true" className={EXPLORER_KEY_CLASS}>
                  G
                </kbd>
                Fog
              </button>
              <button
                type="button"
                aria-label="Night mode"
                aria-pressed={night}
                onClick={toggleNight}
                className={`inline-flex h-11 items-center gap-1.5 rounded px-3 font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/65 sm:px-2.5 motion-reduce:transition-none ${night ? "bg-white/90 text-slate-950" : "hover:bg-white/10 hover:text-white"}`}
              >
                <kbd aria-hidden="true" className={EXPLORER_KEY_CLASS}>
                  T
                </kbd>
                {night ? "Night" : "Day"}
              </button>
            </div>
            <div role="group" aria-label="Movement controls" className="flex max-w-full flex-wrap justify-center gap-x-4 gap-y-2 px-2 text-white/65">
              <span className={EXPLORER_HINT_CLASS}>
                <kbd className={EXPLORER_KEY_CLASS}>WASD</kbd>
                <span>Move</span>
              </span>
              <span className={EXPLORER_HINT_CLASS}>
                <kbd className={EXPLORER_KEY_CLASS}>Shift</kbd>
                <span>Run</span>
              </span>
              <span className={EXPLORER_HINT_CLASS}>
                <kbd className={EXPLORER_KEY_CLASS}>F</kbd>
                <span>Flight</span>
              </span>
              {noclip ? (
                <span className={EXPLORER_HINT_CLASS}>
                  <span className="inline-flex h-5 items-center text-[10px]">Scroll</span>
                  <span>Speed</span>
                </span>
              ) : null}
              <span className="flex items-center gap-1">
                <span className={EXPLORER_HINT_CLASS}>
                  <kbd className={EXPLORER_KEY_CLASS}>Space</kbd>
                  <span>{noclip ? "Up" : "Jump / swim"}</span>
                </span>
                {noclip ? (
                  <span className={EXPLORER_HINT_CLASS}>
                    <kbd className={EXPLORER_KEY_CLASS}>Ctrl</kbd>
                    <span>Down</span>
                  </span>
                ) : null}
              </span>
              <span className={EXPLORER_HINT_CLASS}>
                <kbd className={EXPLORER_KEY_CLASS}>Esc</kbd>
                <span>Menu</span>
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ExplorerPage({
  buildId,
  initialBuild,
  onSelectBuild,
  onExit,
}: {
  buildId: string;
  initialBuild?: VoxelExplorerBuild;
  onSelectBuild: (buildId: string) => void;
  onExit: () => void;
}) {
  const { build, error } = useExplorerBuild(buildId, initialBuild);

  return (
    <div className="fixed inset-0 z-[100] bg-[oklch(0.86_0.055_235)]">
      {build ? (
        <ExplorerScene
          build={build}
          buildId={buildId}
          pinnedBuild={initialBuild}
          onSelectBuild={onSelectBuild}
          onExit={onExit}
        />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-4 text-sm font-semibold text-slate-800">
          <p>{error ?? "Loading"}</p>
          {error ? (
            <div className="flex gap-2">
              {initialBuild && initialBuild.id !== buildId ? (
                <button
                  type="button"
                  className="rounded bg-slate-900 px-4 py-2 text-xs text-white"
                  onClick={() => onSelectBuild(initialBuild.id)}
                >
                  Current build
                </button>
              ) : null}
              <button
                type="button"
                className="rounded border border-slate-400 px-4 py-2 text-xs"
                onClick={onExit}
              >
                Exit
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function VoxelExplorer({ buildId }: { buildId: string }) {
  const router = useRouter();
  const selectBuild = useCallback(
    (nextBuildId: string) => router.push(`/sandbox/explore/${encodeURIComponent(nextBuildId)}`),
    [router],
  );
  const exit = useCallback(() => router.push("/sandbox"), [router]);
  return <ExplorerPage buildId={buildId} onSelectBuild={selectBuild} onExit={exit} />;
}

export function VoxelExplorerOverlay({
  initialBuild,
  onExit,
}: {
  initialBuild: VoxelExplorerBuild;
  onExit: () => void;
}) {
  const [buildId, setBuildId] = useState(initialBuild.id);
  return (
    <ExplorerPage
      buildId={buildId}
      initialBuild={initialBuild}
      onSelectBuild={setBuildId}
      onExit={onExit}
    />
  );
}
