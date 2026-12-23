"use client";

import { useCallback, useEffect, useState } from "react";
import {
  formatVoxelLoadingMessage,
  type VoxelLoadingProgress,
} from "@/components/voxel/VoxelLoadingHud";
import type { VoxelViewerBuildProgress } from "@/components/voxel/VoxelViewer";
import {
  voxelBuildBlockCount,
  voxelBuildBlocksRef,
  type RenderableVoxelBuild,
} from "@/lib/voxel/packedBlocks";

// what to show around a viewer while its build downloads and then draws
export function useBuildStatus(
  build: RenderableVoxelBuild | null,
  palette: string,
  download: { label: string; progress?: VoxelLoadingProgress | null } | null,
) {
  const [drawn, setDrawn] = useState(false);
  const [placement, setPlacement] = useState<VoxelViewerBuildProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const blocksRef = build ? voxelBuildBlocksRef(build) : null;
  const isWorld = Boolean(build?.world);

  useEffect(() => {
    setDrawn(false);
    setPlacement(null);
    setError(null);
  }, [blocksRef, palette]);

  const onFirstRenderReadyChange = useCallback((ready: boolean) => {
    setDrawn(ready);
    if (!ready) return;
    // worlds keep loading detail after the first frame
    if (!isWorld) setPlacement(null);
    setError(null);
  }, [isWorld]);
  const onBuildErrorChange = useCallback((message: string | null) => {
    setError(message);
    if (!message) return;
    setPlacement(null);
    setDrawn(false);
  }, []);

  const placing = Boolean(build && !drawn && !error);
  const placementProgress = placement && {
    receivedBlocks: placement.processedBlocks,
    totalBlocks: placement.totalBlocks,
  };
  return {
    drawn,
    error,
    placing,
    label: download
      ? download.label
      : formatVoxelLoadingMessage(placement?.stageLabel ?? "Placing blocks", placementProgress),
    progress: download
      ? download.progress ?? null
      : placementProgress ??
        (placing ? { receivedBlocks: 0, totalBlocks: voxelBuildBlockCount(build) } : null),
    viewerProps: {
      onFirstRenderReadyChange,
      onBuildProgressChange: setPlacement,
      onBuildErrorChange,
    },
  };
}
