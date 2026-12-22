"use client";

import { useEffect, useMemo, useState } from "react";
import { fetchBuildVariant } from "@/lib/arena/clientBuildFetch";
import { readBuildVariantPayload } from "@/lib/arena/clientBuildResponse";
import { readClientErrorResponse } from "@/lib/clientErrorResponse";
import { parseExplorerBuildId } from "@/lib/voxel/explorerBuildId";
import type { RenderableVoxelBuild } from "@/lib/voxel/packedBlocks";

export type VoxelExplorerBuild = {
  id: string;
  model: string;
  prompt: string;
  blockCount: number;
  source: "benchmark" | "gallery" | "current";
  checksum: string | null;
  palette: "simple" | "advanced";
  voxelBuild: RenderableVoxelBuild;
};

export type LoadedExplorerBuild = Pick<VoxelExplorerBuild, "checksum" | "palette" | "voxelBuild">;
export type ExplorerBuildOption = Pick<
  VoxelExplorerBuild,
  "id" | "model" | "prompt" | "blockCount" | "source"
>;

async function fetchExplorerBuild(buildId: string, signal: AbortSignal): Promise<LoadedExplorerBuild> {
  const target = parseExplorerBuildId(buildId);
  if (target.source === "gallery") {
    const response = await fetch(
      `/api/gallery/examples/${encodeURIComponent(target.id)}/viewer?format=world`,
      { signal },
    );
    if (!response.ok) {
      throw new Error(await readClientErrorResponse(response, "Failed to load build"));
    }
    const payload = (
      await readBuildVariantPayload(response, {
        fallbackIdentity: { buildId, variant: "full", checksum: null },
      })
    ).payload;
    return { checksum: payload.checksum, palette: "advanced", voxelBuild: payload.voxelBuild };
  }

  const payload = await fetchBuildVariant(
    { buildId: target.id, variant: "full", checksum: null },
    { signal, blocksOnly: true },
  );
  // arena prompts may use either palette, and advanced covers both
  return { checksum: payload.checksum, palette: "advanced", voxelBuild: payload.voxelBuild };
}

async function fetchExplorerBuildCatalog(signal: AbortSignal): Promise<ExplorerBuildOption[]> {
  const response = await fetch("/api/sandbox/explorer-builds", { signal });
  const body = (await response.json()) as {
    builds?: ExplorerBuildOption[];
    error?: string;
  };
  if (!response.ok || !Array.isArray(body.builds)) {
    throw new Error(body.error ?? "Builds unavailable");
  }
  return body.builds;
}

export function useExplorerBuild(buildId: string, initialBuild?: VoxelExplorerBuild) {
  const openedBuild = buildId === initialBuild?.id ? initialBuild : null;
  const loadBlocks = openedBuild?.voxelBuild.loadBlocks;
  const [build, setBuild] = useState<LoadedExplorerBuild | null>(loadBlocks ? null : openedBuild);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    if (openedBuild && !loadBlocks) {
      setBuild(openedBuild);
      return;
    }
    const controller = new AbortController();
    setBuild(null);
    const load = openedBuild && loadBlocks
      ? loadBlocks(controller.signal).then((voxelBuild) => ({ ...openedBuild, voxelBuild }))
      : fetchExplorerBuild(buildId, controller.signal);
    void load.then(
      (loaded) => {
        if (!controller.signal.aborted) setBuild(loaded);
      },
      (loadError: unknown) => {
        if (controller.signal.aborted) return;
        setError(loadError instanceof Error ? loadError.message : "Failed to load build");
      },
    );
    return () => controller.abort();
  }, [buildId, openedBuild, loadBlocks]);
  return { build, error };
}

export function ExplorerBuildMenu({
  currentBuildId,
  pinnedBuild,
  onClose,
  onSelect,
}: {
  currentBuildId: string;
  pinnedBuild?: ExplorerBuildOption;
  onClose: () => void;
  onSelect: (buildId: string) => void;
}) {
  const [builds, setBuilds] = useState<ExplorerBuildOption[] | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (builds) return;
    const controller = new AbortController();
    setError(null);
    void fetchExplorerBuildCatalog(controller.signal).then(
      setBuilds,
      (loadError: unknown) => {
        if (loadError instanceof DOMException && loadError.name === "AbortError") return;
        setError(loadError instanceof Error ? loadError.message : "Builds unavailable");
      },
    );
    return () => controller.abort();
  }, [attempt, builds]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const availableBuilds = useMemo(() => {
    if (!pinnedBuild || builds?.some((build) => build.id === pinnedBuild.id)) return builds;
    return [pinnedBuild, ...(builds ?? [])];
  }, [builds, pinnedBuild]);

  const filteredBuilds = useMemo(() => {
    if (!availableBuilds) return [];
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return availableBuilds;
    return availableBuilds.filter((build) => {
      const searchable = `${build.source} ${build.model} ${build.prompt}`.toLowerCase();
      return tokens.every((token) => searchable.includes(token));
    });
  }, [availableBuilds, query]);

  return (
    <aside className="absolute inset-y-3 right-3 flex w-[min(28rem,calc(100%-1.5rem))] flex-col overflow-hidden rounded-md border border-white/10 bg-slate-950/90 text-white shadow-2xl backdrop-blur-md">
      <div className="flex items-center justify-between gap-4 border-b border-white/10 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold">Builds</h2>
          {availableBuilds ? (
            <p className="mt-0.5 text-[11px] text-white/50">
              {filteredBuilds.length === availableBuilds.length
                ? `${availableBuilds.length.toLocaleString()} available`
                : `${filteredBuilds.length.toLocaleString()} matches`}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="min-h-10 rounded px-3 text-xs font-medium text-white/65 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/65 motion-reduce:transition-none"
        >
          Close
        </button>
      </div>

      <div className="border-b border-white/10 p-3">
        <input
          autoFocus
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search builds…"
          aria-label="Search builds"
          className="h-10 w-full rounded border border-white/15 bg-white/[0.08] px-3 text-sm text-white outline-none placeholder:text-white/35 focus:border-white/40 focus:ring-2 focus:ring-white/15"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {!builds && !error ? (
          <p className="px-3 py-8 text-center text-xs text-white/50">Loading</p>
        ) : null}
        {error ? (
          <div className="flex flex-col items-center gap-3 px-3 py-8 text-center">
            <p className="text-xs text-white/60">{error}</p>
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
              className="min-h-10 rounded bg-white/10 px-4 text-xs font-semibold text-white hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/65"
            >
              Retry
            </button>
          </div>
        ) : null}
        {availableBuilds && filteredBuilds.length === 0 ? (
          <p className="px-3 py-8 text-center text-xs text-white/50">No matches</p>
        ) : null}
        {filteredBuilds.map((build) => {
          const current = build.id === currentBuildId;
          return (
            <button
              key={build.id}
              type="button"
              aria-current={current ? "page" : undefined}
              onClick={() => current ? onClose() : onSelect(build.id)}
              className={`mb-1 block w-full rounded px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/65 motion-reduce:transition-none ${
                current ? "bg-white/15" : "hover:bg-white/[0.08]"
              }`}
            >
              <span className="flex items-center justify-between gap-3 text-[11px] font-semibold text-white/80">
                <span className="truncate">{build.model}</span>
                <span className="shrink-0 tabular-nums text-white/40">
                  {build.source === "gallery"
                    ? "Gallery · "
                    : build.source === "current"
                      ? "Current · "
                      : ""}
                  {build.blockCount.toLocaleString()} blocks
                </span>
              </span>
              <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-white/55">
                {build.prompt}
              </span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}
