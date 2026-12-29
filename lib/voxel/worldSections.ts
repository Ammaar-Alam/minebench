import * as THREE from "three";
import type { VoxelGroup } from "@/lib/voxel/meshTypes";
import { forEachConcurrent } from "@/lib/voxel/world";

const LOAD_CONCURRENCY = 4;
// meshes are ready this far before they are needed and stay this far after
const LOAD_MARGIN = 128;
const DROP_MARGIN = 384;
// a simplified cell never covers more than this many screen pixels
const CELL_PIXELS = 2;
// time per frame for sending new meshes to the graphics card
const ATTACH_MS = 3;

type SectionView = {
  position: THREE.Vector3;
  // nothing beyond this is drawn
  distance: number;
  // height in pixels of a block one block away
  blockPixels: number;
  // share of a fade that passed since the last update
  step: number;
};

export type WorldSectionMesh = Pick<VoxelGroup, "group" | "dispose"> & {
  // how much of a simplified mesh is drawn, from 0 to 1
  setCover?(cover: number): void;
};

type WorldSection = {
  box: THREE.Box3;
  // block sizes this section can be drawn at, finest first
  scales: readonly number[];
  // resolves off the main thread work, the returned function creates the meshes
  load(scale: number): Promise<() => WorldSectionMesh>;
};

export type WorldSections = {
  // the coarsest mesh of every section, always kept so nothing is ever missing
  loadBase(onLoaded: (section: number) => void): Promise<void>;
  // true when meshes were added or removed
  update(view: SectionView): boolean;
  isSettled(): boolean;
  dispose(): void;
};

export function createWorldSections(
  sections: readonly WorldSection[],
  group: THREE.Group,
  renderer: THREE.WebGLRenderer | undefined,
): WorldSections {
  type Level = { mesh: WorldSectionMesh; cover: number } | "loading";
  const entries = sections.map((section) => ({ ...section, levels: new Map<number, Level>(), shown: undefined as number | undefined, near: true }));
  type Entry = (typeof entries)[number];
  const arrived: Array<{ entry: Entry; scale: number; create: () => WorldSectionMesh }> = [];
  const lastPosition = new THREE.Vector3(Infinity, 0, 0);
  const lastView = { distance: 0, blockPixels: 0 };
  let loading = 0;
  let unsettled = true;
  let changed = false;
  let fading = false;
  let disposed = false;

  const base = (entry: Entry) => entry.scales[entry.scales.length - 1]!;
  const scaleAt = (entry: Entry, away: number, blockPixels: number) =>
    entry.scales.findLast((scale) => scale * blockPixels <= away * CELL_PIXELS) ?? entry.scales[0]!;

  const attach = ({ entry, scale, create }: (typeof arrived)[number]) => {
    const rendered = create();
    rendered.group.visible = false;
    if (renderer) rendered.group.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      const { worldQuadTexture, worldSurfaceTexture } = child.geometry.userData as Record<string, THREE.DataTexture | undefined>;
      // glass is drawn twice from one texture
      for (const texture of [worldQuadTexture, worldSurfaceTexture]) if (texture?.image.data) renderer.initTexture(texture);
    });
    entry.levels.set(scale, { mesh: rendered, cover: 0 });
    group.add(rendered.group);
    changed = true;
  };

  // compiling a program again stalls the view, so each one outlives the last mesh using it
  const kept = new Set<THREE.WebGLProgram>();
  const drop = (mesh: WorldSectionMesh) => {
    for (const program of renderer?.info.programs ?? []) {
      if (kept.has(program)) continue;
      kept.add(program);
      program.usedTimes += 1;
    }
    group.remove(mesh.group);
    mesh.dispose();
  };

  // a coarser mesh covers the finer ones, so it fades in above them and out again
  const fade = (entry: Entry, step: number) => {
    let covers = false;
    for (const scale of entry.scales) {
      const level = entry.levels.get(scale);
      if (!level || level === "loading") continue;
      const before = level.cover;
      if (scale === entry.shown) level.cover = covers ? Math.min(1, before + step) : 1;
      else if (scale > entry.shown!) level.cover = Math.max(0, before - step);
      covers ||= level.cover > 0;
      if (level.cover !== before) level.mesh.setCover?.(level.cover);
      level.mesh.group.visible = level.cover > 0 && entry.near;
      if (level.cover > 0 && level.cover < 1) fading = true;
    }
    const shown = entry.levels.get(entry.shown!);
    if (!shown || shown === "loading" || shown.cover < 1) return;
    for (const [scale, level] of entry.levels) if (level !== "loading" && scale < entry.shown!) {
      level.cover = 0;
      level.mesh.group.visible = false;
    }
  };

  return {
    loadBase: (onLoaded) => forEachConcurrent(entries, LOAD_CONCURRENCY, async (entry, index) => {
      const create = await entry.load(base(entry));
      if (disposed) return;
      attach({ entry, scale: base(entry), create });
      entry.shown = base(entry);
      fade(entry, 1);
      onLoaded(index);
    }),
    update({ position, distance, blockPixels, step }) {
      const started = performance.now();
      while (arrived.length > 0 && performance.now() - started < ATTACH_MS) attach(arrived.shift()!);
      const moved = distance !== lastView.distance || blockPixels !== lastView.blockPixels || lastPosition.distanceToSquared(position) >= 64;
      if (!unsettled && !moved && !fading) return false;
      lastPosition.copy(position);
      Object.assign(lastView, { distance, blockPixels });

      fading = false;
      const wanted: Array<{ entry: Entry; scale: number; away: number }> = [];
      for (const entry of entries) {
        const away = entry.box.distanceToPoint(position);
        const reachable = away <= distance + DROP_MARGIN;
        const finest = reachable ? scaleAt(entry, away - DROP_MARGIN, blockPixels) : base(entry);
        const coarsest = scaleAt(entry, away + DROP_MARGIN, blockPixels);
        if (away <= distance + LOAD_MARGIN) for (const scale of new Set([away - LOAD_MARGIN, away + LOAD_MARGIN].map((edge) => scaleAt(entry, edge, blockPixels)))) {
          if (!entry.levels.has(scale)) wanted.push({ entry, scale, away });
        }

        // a finer mesh stays until it is a little too detailed, so the edge does not flicker
        const ideal = reachable ? Math.max(scaleAt(entry, away * 0.95, blockPixels), Math.min(entry.shown ?? Infinity, scaleAt(entry, away, blockPixels))) : base(entry);
        const loaded = entry.scales.filter((scale) => (entry.levels.get(scale) ?? "loading") !== "loading");
        const shown = loaded.findLast((scale) => scale <= ideal) ?? loaded[0];
        entry.shown = shown;
        entry.near = away <= distance;
        fade(entry, step);
        for (const [scale, level] of entry.levels) {
          if (level === "loading") continue;
          if (scale === base(entry) || level.cover > 0 || (scale >= finest && scale <= coarsest)) continue;
          drop(level.mesh);
          entry.levels.delete(scale);
          changed = true;
        }
      }
      wanted.sort((a, b) => a.away - b.away);
      for (const { entry, scale } of wanted.slice(0, Math.max(0, LOAD_CONCURRENCY - loading))) {
        entry.levels.set(scale, "loading");
        loading += 1;
        entry.load(scale).then((create) => {
          if (!disposed) arrived.push({ entry, scale, create });
        }, (error: unknown) => {
          // the section keeps the meshes it has
          entry.levels.delete(scale);
          entry.scales = entry.scales.filter((other) => other !== scale);
          if (!disposed) console.warn("World section failed", error);
        }).finally(() => { loading -= 1; });
      }
      unsettled = wanted.length > 0 || loading > 0 || arrived.length > 0;
      const result = changed;
      changed = false;
      return result;
    },
    isSettled: () => !unsettled && !fading,
    dispose() {
      disposed = true;
      arrived.length = 0;
    },
  };
}
