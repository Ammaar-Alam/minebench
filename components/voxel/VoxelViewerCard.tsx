"use client";

import { useEffect, useMemo, useState, ReactNode, RefObject } from "react";
import { VoxelLoadingHud } from "@/components/voxel/VoxelLoadingHud";
import { VoxelViewer, type VoxelViewerHandle } from "@/components/voxel/VoxelViewer";
import { useBuildStatus } from "@/components/voxel/useBuildStatus";
import { VoxelBuildExportButton } from "@/components/voxel/VoxelBuildExportButton";
import { VoxelEmptyState } from "@/components/voxel/VoxelEmptyState";
import {
  VoxelExplorerLaunchButton,
  useVoxelExplorerActive,
} from "@/components/voxel/VoxelExplorerLauncher";
import type { VoxelExplorerBuild } from "@/components/voxel/explorer/builds";
import type { LocalGridSize } from "@/lib/ai/limits";
import { formatBuildSetup } from "@/lib/arena/buildSetup";
import { formatBuildDuration, formatBuildJsonSize } from "@/lib/buildMetrics";
import type { VoxelViewerBuildMetrics } from "@/lib/voxel/mesh";
import type { VoxelMeshPayload } from "@/lib/voxel/meshTypes";
import {
  toObjectBackedVoxelBuild,
  voxelBuildBlockCount,
  type RenderableVoxelBuild,
} from "@/lib/voxel/packedBlocks";

export function VoxelViewerCard({
  title,
  subtitle,
  voxelBuild: build,
  sourceBuild,
  expectedBlockCount,
  meshCacheKey,
  getPremeshedPayloadPromise,
  onPremeshedPayloadConsumed,
  gridSize = 256,
  autoRotate = true,
  animateIn,
  onBuildReadyChange,
  onBuildMetrics,
  isLoading,
  loadingMode = "overlay",
  loadingProgress,
  attempt,
  retryReason,
  elapsedMs,
  metrics,
  error,
  loadingMessage,
  jsonText,
  debugRawText,
  palette = "simple",
  viewerSize = "default",
  enableBuildJsonToggle = false,
  enableBuildExport = false,
  exportLabel,
  exportPrompt,
  explorer,
  actions,
  jsonBytes,
  viewerRef,
  embedded = false,
}: {
  title: string;
  subtitle?: ReactNode;
  voxelBuild: RenderableVoxelBuild | null;
  // the shapes the model wrote, for the JSON view
  sourceBuild?: RenderableVoxelBuild;
  expectedBlockCount?: number;
  meshCacheKey?: string | null;
  getPremeshedPayloadPromise?: () => Promise<VoxelMeshPayload> | null;
  onPremeshedPayloadConsumed?: (promise: Promise<VoxelMeshPayload>) => void;
  gridSize?: LocalGridSize;
  autoRotate?: boolean;
  animateIn?: boolean;
  onBuildReadyChange?: (ready: boolean) => void;
  onBuildMetrics?: (metrics: VoxelViewerBuildMetrics) => void;
  isLoading?: boolean;
  loadingMode?: "overlay" | "silent";
  loadingProgress?: { receivedBlocks: number; totalBlocks: number | null };
  attempt?: number;
  retryReason?: string;
  elapsedMs?: number;
  metrics?: { blockCount: number; warnings: string[]; generationTimeMs?: number; attempts?: number };
  error?: string;
  loadingMessage?: string;
  jsonText?: string;
  debugRawText?: string;
  palette?: "simple" | "advanced";
  viewerSize?: "default" | "arena";
  enableBuildJsonToggle?: boolean;
  enableBuildExport?: boolean;
  exportLabel?: string;
  exportPrompt?: string;
  explorer?: Omit<VoxelExplorerBuild, "blockCount" | "palette" | "voxelBuild"> & {
    onContinue?: () => void;
    onExit?: () => void;
  };
  actions?: ReactNode;
  jsonBytes?: number | null;
  viewerRef?: RefObject<VoxelViewerHandle | null>;
  embedded?: boolean;
}) {
  // let initial data requests start before warming empty WebGL viewers
  const [viewerMounted, setViewerMounted] = useState(Boolean(build));
  useEffect(() => setViewerMounted(true), []);

  const warnings = metrics?.warnings ?? [];
  const blockCount = metrics?.blockCount ?? voxelBuildBlockCount(build);
  const explorerActive = useVoxelExplorerActive();
  const explorerBuild = explorer && build
    ? { ...explorer, blockCount, palette, voxelBuild: build }
    : null;
  const isThinking = Boolean(isLoading && attempt && attempt > 0 && !debugRawText);
  const [preferredView, setPreferredView] = useState<"build" | "json">("build");
  const [showRawBuildJson, setShowRawBuildJson] = useState(false);
  const modelOutputText = useMemo(() => {
    const explicitText =
      (typeof jsonText === "string" ? jsonText : undefined) ??
      (typeof debugRawText === "string" ? debugRawText : undefined);
    const trimmed = explicitText?.trim();
    if (trimmed) return explicitText ?? "";
    return "";
  }, [jsonText, debugRawText]);

  const buildJsonText = useMemo(() => {
    const source = sourceBuild ?? build;
    if (!enableBuildJsonToggle || !source) return "";
    try {
      if (source.world) {
        if (!source.boxes?.length && !source.lines?.length && !source.blocks.length) return "";
        const { version, boxes, lines, blocks } = source;
        return JSON.stringify({ version, boxes, lines, blocks }, null, 2);
      }
      return JSON.stringify(toObjectBackedVoxelBuild(source), null, 2);
    } catch {
      return "";
    }
  }, [enableBuildJsonToggle, sourceBuild, build]);

  const hasModelOutputJson = modelOutputText.trim().length > 0;
  const hasRawBuildJson = buildJsonText.trim().length > 0;
  const hasJsonView = hasModelOutputJson || hasRawBuildJson;
  const showViewToggle = enableBuildJsonToggle;
  const activeView: "build" | "json" = showViewToggle ? preferredView : "build";
  const showBuildView = activeView === "build";
  const showJsonView = activeView === "json";
  const visibleJsonText = showRawBuildJson
    ? buildJsonText || modelOutputText
    : modelOutputText || buildJsonText;

  const timing = formatBuildDuration(metrics?.generationTimeMs);
  const jsonSize = formatBuildJsonSize(jsonBytes);

  const elapsed = useMemo(() => {
    const ms = elapsedMs;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes <= 0) return `${seconds}s`;
    return `${minutes}:${seconds.toString().padStart(2, "0")}`;
  }, [elapsedMs]);

  const viewerHeightClass =
    viewerSize === "arena"
      ? "relative h-[48svh] min-h-[260px] max-h-[440px] w-full sm:h-[48vh] sm:min-h-[280px] sm:max-h-[450px] md:h-[52vh] md:min-h-[320px] md:max-h-[420px] lg:h-[56vh] lg:max-h-[480px] xl:h-[60vh] xl:max-h-[520px]"
      : "relative h-[300px] w-full sm:h-[360px] md:h-[420px] lg:h-[480px] xl:h-[520px]";
  const loadingLabel =
    retryReason || (attempt && attempt > 1)
      ? "Trying again…"
      : loadingMessage?.trim() ||
    (attempt === 0
      ? "Queued…"
      : isThinking
        ? "Thinking…"
        : debugRawText
          ? "Streaming…"
          : "Generating…");
  const showLoadingOverlay = loadingMode !== "silent";
  const status = useBuildStatus(
    build,
    palette,
    isLoading ? { label: loadingLabel, progress: loadingProgress } : null,
  );
  const combinedError = error ?? status.error ?? undefined;
  const verboseError = Boolean(combinedError && (combinedError.length > 180 || combinedError.includes("\n")));
  const errorSummary = verboseError ? "The build data couldn’t be read." : combinedError;
  const errorDetails = retryReason ?? (verboseError ? combinedError : undefined);
  const showLoadingHud = Boolean(
    (isLoading || (status.placing && !combinedError)) && showBuildView && showLoadingOverlay,
  );

  return (
    <div className={embedded ? "overflow-hidden bg-card/25" : "mb-panel"}>
      <div className="mb-panel-inner">
        <div className="border-b border-border/70 bg-bg/10 px-4 py-3 sm:px-5 sm:py-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
                <div className="min-w-0 truncate font-display text-lg font-semibold tracking-tight text-fg sm:text-xl">
                  {title}
                </div>
                {subtitle ? (
                  <div className="min-w-0 truncate text-xs text-muted sm:text-sm">{subtitle}</div>
                ) : null}
              </div>
              {build ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-y-1 font-mono text-[11px] tabular-nums text-muted sm:text-xs [&>span+span]:before:mx-2 [&>span+span]:before:text-border [&>span+span]:before:content-['·']">
                  <span className="whitespace-nowrap">{blockCount.toLocaleString()} blocks</span>
                  <span className="whitespace-nowrap">{formatBuildSetup({ gridSize, palette })}</span>
                  {jsonSize ? <span className="whitespace-nowrap">{jsonSize} JSON</span> : null}
                  {timing ? <span className="whitespace-nowrap">{timing}</span> : null}
                  {metrics?.attempts ? (
                    <span className="whitespace-nowrap">
                      {metrics.attempts} attempt{metrics.attempts === 1 ? "" : "s"}
                    </span>
                  ) : null}
                  {warnings.length ? (
                    <span className="whitespace-nowrap">
                      {warnings.length} warning{warnings.length === 1 ? "" : "s"}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
              {showViewToggle ? (
                <div
                  role="group"
                  aria-label="Viewer mode"
                  data-stretch="true"
                  className="mb-choice-group w-[182px] shrink-0 sm:w-[210px]"
                >
                  <button
                    type="button"
                    aria-pressed={activeView === "build"}
                    onClick={() => setPreferredView("build")}
                    className="mb-choice-option mb-choice-option-stretch"
                  >
                    Build
                  </button>
                  <button
                    type="button"
                    aria-pressed={activeView === "json"}
                    onClick={() => setPreferredView("json")}
                    className="mb-choice-option mb-choice-option-stretch"
                  >
                    JSON
                  </button>
                </div>
              ) : null}
              {enableBuildExport || explorerBuild || actions ? (
                <div className="flex items-center gap-1.5">
                  {explorerBuild ? (
                    <VoxelExplorerLaunchButton
                      build={explorerBuild}
                      onContinue={explorer?.onContinue}
                      onExit={explorer?.onExit}
                    />
                  ) : null}
                  {enableBuildExport ? (
                    <VoxelBuildExportButton
                      build={build}
                      palette={palette}
                      fileLabel={exportLabel ?? title}
                      promptText={exportPrompt}
                    />
                  ) : null}
                  {actions}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className={viewerHeightClass}>
          {showBuildView && !explorerActive && viewerMounted ? (
            <VoxelViewer
              ref={viewerRef}
              voxelBuild={build}
              palette={palette}
              expectedBlockCount={expectedBlockCount}
              meshCacheKey={meshCacheKey}
              getPremeshedPayloadPromise={getPremeshedPayloadPromise}
              onPremeshedPayloadConsumed={onPremeshedPayloadConsumed}
              autoRotate={autoRotate}
              // During progressive hydration, avoid restarting reveal animation on each chunk update.
              animateIn={Boolean(animateIn && !isLoading)}
              onBuildReadyChange={onBuildReadyChange}
              onBuildMetrics={onBuildMetrics}
              {...status.viewerProps}
            />
          ) : null}

          {showJsonView ? (
            <div className="absolute inset-0 overflow-hidden bg-bg/30">
              <div className="absolute right-5 top-3 z-20 flex items-center gap-2 rounded-full border border-border/70 bg-bg/65 px-2.5 py-1 text-[11px] text-muted backdrop-blur-sm">
                <label className="inline-flex cursor-pointer select-none items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={showRawBuildJson}
                    onChange={(e) => setShowRawBuildJson(e.target.checked)}
                    disabled={!hasRawBuildJson}
                    className="h-3.5 w-3.5 rounded border-border bg-bg text-accent disabled:cursor-not-allowed disabled:opacity-45"
                  />
                  <span className={hasRawBuildJson ? "text-fg/90" : "text-muted/70"}>Raw JSON</span>
                </label>
              </div>
              <div className="absolute inset-0 overflow-auto px-3 py-3 sm:px-4 sm:py-4">
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-fg/90">
                  {visibleJsonText}
                </pre>
              </div>
            </div>
          ) : null}

          {showLoadingHud ? (
            <VoxelLoadingHud
              label={status.label}
              progress={status.progress}
              elapsed={elapsed}
              attempt={attempt}
              retryReason={retryReason}
            />
          ) : null}

          {build?.world && status.progress && status.drawn && showBuildView && !explorerActive && !combinedError && !showLoadingHud ? (
            <div role="status" className="pointer-events-none absolute bottom-3 left-3 rounded-md bg-bg/75 px-3 py-2 text-xs text-muted backdrop-blur-sm">
              {status.label}
            </div>
          ) : null}

          {isLoading && showJsonView && showLoadingOverlay ? (
            <div className="pointer-events-none absolute left-3 top-3 flex flex-col gap-1 rounded-md border border-border/70 bg-bg/60 px-3 py-2 text-xs text-muted backdrop-blur-sm">
              <div>{loadingLabel}</div>
              {elapsed ? <div className="font-mono">{elapsed}</div> : null}
              {visibleJsonText ? (
                <div className="font-mono">{visibleJsonText.length.toLocaleString()} chars</div>
              ) : null}
              {attempt && attempt > 1 ? <div className="font-mono">retry {attempt}</div> : null}
            </div>
          ) : null}

          {combinedError && showBuildView ? (
            <div className="absolute inset-0 flex items-center justify-center bg-bg/75 px-4 text-center backdrop-blur-[2px]">
              <div className="flex w-full max-w-[94%] flex-col items-center gap-2.5 sm:max-w-sm">
                <div
                  aria-hidden="true"
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-danger/15 text-danger ring-1 ring-danger/30"
                >
                  <svg
                    className="h-4 w-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 8v4" />
                    <path d="M12 16h.01" />
                    <circle cx="12" cy="12" r="9" />
                  </svg>
                </div>
                <div className="text-sm font-medium text-fg">Couldn&apos;t render this build</div>
                <div className="max-w-full break-words text-xs leading-relaxed text-muted">
                  {errorSummary}
                </div>
                {errorDetails ? (
                  <details className="w-full max-w-sm text-left text-xs text-muted">
                    <summary className="mx-auto flex min-h-8 w-fit cursor-pointer list-none items-center gap-1.5 rounded px-2 text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [&::-webkit-details-marker]:hidden">
                      <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 8h.01" /></svg>
                      Details
                    </summary>
                    <pre className="mt-2 max-h-48 overflow-y-auto overscroll-contain whitespace-pre-wrap rounded-md border border-border/70 bg-bg/45 p-3 font-mono text-[11px] leading-relaxed text-muted [overflow-wrap:anywhere]">
                      {errorDetails}
                    </pre>
                  </details>
                ) : null}
                {hasJsonView && showViewToggle ? (
                  <div className="text-[11px] text-muted/75">
                    Switch to JSON to inspect the raw output.
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {combinedError && showJsonView ? (
            <div className="absolute left-3 right-3 top-14 flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[11px] leading-relaxed text-danger backdrop-blur-sm">
              <svg
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
                <circle cx="12" cy="12" r="9" />
              </svg>
              <span className="min-w-0 break-words">{errorSummary}</span>
            </div>
          ) : null}

          {showBuildView && !build && !combinedError ? (
            <VoxelEmptyState />
          ) : null}

          {showJsonView && !hasJsonView && !isLoading ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-bg/20 text-sm text-muted">
              <div
                aria-hidden="true"
                className="flex h-9 w-9 items-center justify-center rounded-lg border border-dashed border-border/70 text-muted/60"
              >
                <svg
                  className="h-4 w-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M10 13V9a2 2 0 0 0-2-2H6" />
                  <path d="M6 17h2a2 2 0 0 0 2-2v-2" />
                  <path d="M14 13V9a2 2 0 0 1 2-2h2" />
                  <path d="M18 17h-2a2 2 0 0 1-2-2v-2" />
                </svg>
              </div>
              <span className="text-xs text-muted/80">No JSON yet</span>
            </div>
          ) : null}
        </div>

        {warnings.length ? (
          <details className="border-t border-border bg-bg/10 px-3 py-2.5 text-xs text-muted sm:px-4 sm:py-3">
            <summary className="cursor-pointer select-none font-semibold text-fg">
              Warnings ({warnings.length})
            </summary>
            <ul className="mt-2 list-disc space-y-1 pl-4">
              {warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </div>
  );
}
