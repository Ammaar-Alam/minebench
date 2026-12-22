"use client";

import { isGridSize } from "@/lib/ai/limits";
import Image from "next/image";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { VoxelEmptyState } from "@/components/voxel/VoxelEmptyState";
import type { VoxelViewerHandle } from "@/components/voxel/VoxelViewer";
import { readBuildVariantPayload } from "@/lib/arena/clientBuildResponse";
import { loadProviderKeysFromStorage } from "@/lib/ai/providerKeys";
import {
  loadModelRequestOverrideProfiles,
  providerRequestOverridesFromEntries,
} from "@/lib/ai/customProviderConfig";
import type { ProviderApiKeys } from "@/lib/ai/types";
import { publishGenerationToGallery } from "@/lib/gallery/client";
import { downloadSavedGenerationJson } from "@/lib/generations/download";
import type { SavedGenerationPayload } from "@/lib/generations/service";
import { isSavedGenerationRecovery } from "@/lib/generations/retry";
import { formatBuildSetup } from "@/lib/arena/buildSetup";
import { formatBuildDuration, formatBuildJsonSize } from "@/lib/buildMetrics";
import type { RenderableVoxelBuild } from "@/lib/voxel/packedBlocks";

const VoxelViewerCard = dynamic(
  () => import("@/components/voxel/VoxelViewerCard").then((module) => module.VoxelViewerCard),
  { ssr: false },
);

const SandboxGifExportButton = dynamic(
  () => import("@/components/sandbox/SandboxGifExportButton").then((module) => module.SandboxGifExportButton),
  {
    ssr: false,
    loading: () => <button type="button" disabled className="mb-btn mb-btn-ghost h-8 px-2 text-xs text-muted">GIF</button>,
  },
);

function viewerUrl(generation: SavedGenerationPayload): string | null {
  return generation.worldViewerUrl ?? generation.viewerUrl;
}

function statusLabel(generation: SavedGenerationPayload): string {
  if (generation.status === "succeeded") return "Ready";
  if (generation.stage === "retrying") return "Trying again";
  if (generation.status === "running") return "Generating";
  return generation.status.charAt(0).toUpperCase() + generation.status.slice(1);
}

function GenerationDownloadButton({
  generation,
  compact = false,
  onError,
}: {
  generation: SavedGenerationPayload;
  compact?: boolean;
  onError: (message: string | null) => void;
}) {
  const [pending, setPending] = useState(false);

  if (!generation.downloadUrl) return null;
  return (
    <button
      type="button"
      disabled={pending}
      aria-label="Download JSON"
      title="Download expanded JSON"
      className={compact
        ? "mb-btn mb-btn-ghost h-8 w-8 border border-border/70 bg-bg/55 p-0 text-muted hover:text-fg"
        : "relative inline-flex h-10 items-center px-2 text-sm font-semibold text-fg after:absolute after:inset-x-2 after:bottom-1 after:h-px after:origin-left after:scale-x-0 after:bg-fg after:transition-transform after:duration-200 after:ease-out hover:after:scale-x-100 disabled:opacity-50 disabled:hover:after:scale-x-0 motion-reduce:after:transition-none"}
      onClick={() => {
        setPending(true);
        onError(null);
        void downloadSavedGenerationJson({
          url: generation.downloadUrl!,
          fileName: `${generation.id}.json`,
          expandedBytes: generation.expandedBytes,
        })
          .catch(() => onError("JSON could not be downloaded."))
          .finally(() => setPending(false));
      }}
    >
      {compact ? (
        <svg aria-hidden="true" viewBox="0 0 24 24" className={`h-4 w-4 ${pending ? "animate-pulse motion-reduce:animate-none" : ""}`}>
          <path d="M12 4v10m0 0 4-4m-4 4-4-4M5 18h14" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
        </svg>
      ) : pending ? "Preparing…" : "Download JSON"}
    </button>
  );
}

function GenerationActions({
  generation,
  hasNickname,
  suspended,
  onUpdate,
  onRemove,
}: {
  generation: SavedGenerationPayload;
  hasNickname: boolean;
  suspended: boolean;
  onUpdate: (generation: SavedGenerationPayload) => void;
  onRemove: () => void;
}) {
  const router = useRouter();
  const [anonymous, setAnonymous] = useState(!hasNickname);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const canPublish = generation.status === "succeeded" && !suspended && !generation.imported;

  async function cancel() {
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/generations/${encodeURIComponent(generation.id)}/cancel`, { method: "POST" });
      if (!response.ok) throw new Error("Generation could not be stopped.");
      const detail = await fetch(`/api/generations/${encodeURIComponent(generation.id)}`, { cache: "no-store" });
      if (detail.ok) onUpdate(((await detail.json()) as { generation: SavedGenerationPayload }).generation);
    } catch {
      setMessage("Generation could not be stopped.");
    } finally {
      setPending(false);
    }
  }

  async function retry() {
    setPending(true);
    setMessage(null);
    try {
      const recoveryOnly = isSavedGenerationRecovery(generation.error?.code, generation.imported);
      const retryProvider = generation.model.transport === "openrouter"
        ? "openrouter"
        : generation.model.provider as keyof ProviderApiKeys;
      const providerKey = recoveryOnly ? undefined : loadProviderKeysFromStorage()[retryProvider]?.trim();
      const profileKey = generation.model.key
        ? `catalog:${generation.model.key}`
        : `openrouter:${generation.model.id}`;
      const profile = recoveryOnly ? undefined : loadModelRequestOverrideProfiles()[profileKey];
      const overrides = profile
        ? providerRequestOverridesFromEntries(profile.headers, profile.body)
        : {};
      const response = await fetch(
        `/api/generations/${encodeURIComponent(generation.id)}/retry`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...(providerKey ? { providerKey } : {}),
            customHeaders: overrides.headers,
            customBody: overrides.body,
          }),
        },
      );
      const body = (await response.json().catch(() => null)) as {
        generation?: SavedGenerationPayload;
        error?: { message?: string };
      } | null;
      if (!response.ok || !body?.generation) {
        throw new Error(body?.error?.message ?? "Generation could not be retried.");
      }
      onUpdate(body.generation);
    } catch (retryError) {
      setMessage(retryError instanceof Error ? retryError.message : "Generation could not be retried.");
    } finally {
      setPending(false);
    }
  }

  async function remove(acknowledgePublicExamples = false) {
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/generations/${encodeURIComponent(generation.id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acknowledgePublicExamples }),
      });
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: string; message?: string; details?: { publicExampleCount?: number } };
      } | null;
      if (response.status === 409 && body?.error?.code === "public_examples_require_confirmation" && !acknowledgePublicExamples) {
        const count = body.error.details?.publicExampleCount ?? 1;
        if (window.confirm(`Remove this generation and ${count} Gallery ${count === 1 ? "example" : "examples"}?`)) {
          setPending(false);
          await remove(true);
        }
        return;
      }
      if (!response.ok) throw new Error(body?.error?.message ?? "Generation could not be removed.");
      onRemove();
    } catch (removalError) {
      setMessage(removalError instanceof Error ? removalError.message : "Generation could not be removed.");
    } finally {
      setPending(false);
    }
  }

  async function submit() {
    setPending(true);
    setMessage(null);
    try {
      const candidateId = await publishGenerationToGallery(generation.id, anonymous);
      router.push(`/gallery/${candidateId}`);
    } catch (submissionError) {
      setMessage(submissionError instanceof Error ? submissionError.message : "Generation could not be submitted.");
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 border-t border-border/60 pt-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          {(generation.status === "queued" || generation.status === "running") ? <button type="button" disabled={pending} className="mb-btn h-10" onClick={() => void cancel()}>Stop</button> : null}
          {generation.status === "failed" && generation.error?.retryable ? <button type="button" disabled={pending} className="mb-btn mb-btn-primary h-10" onClick={() => void retry()}>Retry</button> : null}
          {canPublish ? <button type="button" disabled={pending || (!hasNickname && !anonymous)} className="mb-btn mb-btn-primary h-10" onClick={() => void submit()}>Add to Gallery</button> : null}
          <GenerationDownloadButton generation={generation} onError={setMessage} />
          <button type="button" disabled={pending} className="mb-btn h-10 text-muted hover:text-danger" onClick={() => void remove()}>Remove</button>
        </div>
        {canPublish ? <label className="flex min-h-10 shrink-0 items-center gap-2 text-xs text-muted"><input type="checkbox" checked={anonymous} onChange={(event) => setAnonymous(event.target.checked)} />Post anonymously</label> : null}
      </div>
      {message ? <p role="status" className="text-sm text-muted">{message}</p> : null}
    </div>
  );
}

export function SavedBuildDialog({
  generation,
  onClose,
  onExplorerExit,
}: {
  generation: SavedGenerationPayload;
  onClose: () => void;
  onExplorerExit: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewerRef = useRef<VoxelViewerHandle>(null);
  const [build, setBuild] = useState<RenderableVoxelBuild | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const url = viewerUrl(generation);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    if (!url) {
      setLoading(false);
      setError("Viewer unavailable");
      return;
    }
    const controller = new AbortController();
    setBuild(null);
    setLoading(true);
    setError(null);
    void fetch(url, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Viewer unavailable");
        return readBuildVariantPayload(response, {
          fallbackIdentity: {
            buildId: generation.id,
            variant: "full",
            checksum: generation.sha256,
          },
        });
      })
      .then((result) => setBuild(result.payload.voxelBuild))
      .catch((viewerError) => {
        if (viewerError instanceof Error && viewerError.name === "AbortError") return;
        setError("Viewer unavailable");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [generation.id, generation.sha256, url]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="saved-build-dialog-title"
      className="mb-dialog m-auto w-[calc(100%-2rem)] max-w-3xl overflow-hidden rounded-md border-0 bg-card p-0 text-fg ring-1 ring-border-xl backdrop:bg-bg/60 backdrop:backdrop-blur-sm"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onClose={onClose}
    >
      <div className="flex max-h-[min(86vh,1060px)] flex-col">
        <header className="flex items-start justify-between gap-2 border-b border-border/60 px-3 py-3 sm:gap-3 sm:px-4">
          <div className="min-w-0">
            <p className="mb-eyebrow">Saved build</p>
            <h2 id="saved-build-dialog-title" className="mt-1 truncate text-lg font-semibold tracking-tight sm:text-xl">{generation.prompt}</h2>
          </div>
          <button type="button" autoFocus className="mb-btn mb-btn-ghost h-9 shrink-0 px-3 text-xs" onClick={onClose}>Close <span className="ml-1 mb-kbd">Esc</span></button>
        </header>
        <div className="min-h-0 overflow-y-auto px-4 py-4">
          <VoxelViewerCard
            title={generation.model.label}
            voxelBuild={build}
            expectedBlockCount={generation.blockCount ?? undefined}
            gridSize={isGridSize(generation.gridSize) ? generation.gridSize : 256}
            palette={generation.palette === "advanced" ? "advanced" : "simple"}
            isLoading={loading}
            error={error ?? undefined}
            enableBuildExport={Boolean(build)}
            exportLabel={generation.model.label}
            exportPrompt={generation.prompt}
            explorer={build && !loading ? {
              id: `current:${generation.id}`,
              model: generation.model.label,
              prompt: generation.prompt,
              source: "current",
              checksum: null,
              onContinue: onClose,
              onExit: onExplorerExit,
            } : undefined}
            viewerRef={viewerRef}
            jsonBytes={generation.expandedBytes}
            metrics={generation.blockCount != null ? {
              blockCount: generation.blockCount,
              generationTimeMs: generation.generationTimeMs ?? undefined,
              warnings: generation.warnings,
            } : undefined}
            actions={build && !loading ? (
              <>
                <GenerationDownloadButton generation={generation} compact onError={setDownloadError} />
                <SandboxGifExportButton
                  targets={[{
                    viewerRef,
                    modelName: generation.model.label,
                    company: "MineBench",
                    blockCount: generation.blockCount ?? 0,
                    generationTimeMs: generation.generationTimeMs,
                    jsonBytes: generation.expandedBytes,
                  }]}
                  promptText={generation.prompt}
                  cancelKey={`${generation.id}:${generation.sha256 ?? ""}`}
                  label="GIF"
                  embedded
                />
              </>
            ) : undefined}
          />
          {downloadError ? <p role="status" className="mt-2 px-1 text-sm text-danger">{downloadError}</p> : null}
          {generation.retryReason ? (
            <details className="mt-3 w-full max-w-xl px-1 text-xs text-muted">
              <summary className="mb-disclosure-toggle">
                <span>Retry details</span>
                <svg aria-hidden="true" className="mb-disclosure-chevron h-3 w-3 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5L8 10.5L12 6.5" /></svg>
              </summary>
              <pre className="mt-2 max-h-48 overflow-y-auto overscroll-contain whitespace-pre-wrap rounded-md border border-border/70 bg-bg/45 p-3 font-mono text-[11px] leading-relaxed text-muted [overflow-wrap:anywhere]">
                {generation.retryReason}
              </pre>
            </details>
          ) : null}
          {generation.sha256 ? (
            <details className="mt-3 w-full max-w-xl px-1 text-xs text-muted">
              <summary className="mb-disclosure-toggle">
                <span>Build details</span>
                <svg aria-hidden="true" className="mb-disclosure-chevron h-3 w-3 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5L8 10.5L12 6.5" /></svg>
              </summary>
              <p className="mt-1 break-all font-mono">SHA-256 {generation.sha256}</p>
            </details>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

function mergeGenerations(
  current: SavedGenerationPayload[],
  next: SavedGenerationPayload[],
): SavedGenerationPayload[] {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of next) byId.set(item.id, item);
  return [...byId.values()];
}

export function GalleryYours({
  initialItems,
  initialCursor,
  hasNickname,
  suspended,
  targetGeneration,
  targetGenerationId,
}: {
  initialItems: SavedGenerationPayload[];
  initialCursor: string | null;
  hasNickname: boolean;
  suspended: boolean;
  targetGeneration?: SavedGenerationPayload | null;
  targetGenerationId?: string | null;
}) {
  const [items, setItems] = useState(() => mergeGenerations(
    initialItems,
    targetGeneration ? [targetGeneration] : [],
  ));
  // a cursor only continues the search that produced it
  const [cursor, setCursor] = useState(initialCursor ? { value: initialCursor, search: "" } : null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(targetGeneration && viewerUrl(targetGeneration) ? targetGeneration.id : null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  // the search the visible list answers, so stale or failed results never pass for the current query
  const [resultsFor, setResultsFor] = useState("");
  const [searchFailed, setSearchFailed] = useState(false);
  const [hasBuilds, setHasBuilds] = useState(items.length > 0);
  const scrolledTargetRef = useRef<string | null>(null);
  const searchRef = useRef("");
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const search = query.trim();

  useEffect(() => {
    const controller = new AbortController();
    searchRef.current = search;
    const timer = window.setTimeout(() => {
      setSearching(Boolean(search));
      setSearchFailed(false);
      void fetch(`/api/generations${search ? `?query=${encodeURIComponent(search)}` : ""}`, { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error("Saved generations unavailable");
          const page = (await response.json()) as { items: SavedGenerationPayload[]; nextCursor: string | null };
          setItems((current) => {
            if (search) return page.items;
            // a deep-linked build older than the first page survives searches through the route prop
            const target = targetGenerationId && !page.items.some((item) => item.id === targetGenerationId)
              ? current.find((item) => item.id === targetGenerationId) ?? (targetGeneration?.id === targetGenerationId ? targetGeneration : null)
              : null;
            return mergeGenerations(page.items, target ? [target] : []);
          });
          setCursor(page.nextCursor ? { value: page.nextCursor, search } : null);
          setResultsFor(search);
          if (!search) setHasBuilds(page.items.length > 0 || Boolean(targetGenerationId));
        })
        .catch(() => { if (!controller.signal.aborted) setSearchFailed(true); })
        .finally(() => { if (!controller.signal.aborted) setSearching(false); });
    }, search ? 220 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [search, targetGeneration, targetGenerationId]);

  useEffect(() => {
    if (!targetGenerationId || scrolledTargetRef.current === targetGenerationId) return;
    if (!items.some((item) => item.id === targetGenerationId)) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(targetGenerationId)?.scrollIntoView({ block: "start" });
      scrolledTargetRef.current = targetGenerationId;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [items, targetGenerationId]);

  useEffect(() => {
    if (!items.some((item) => item.status === "queued" || item.status === "running")) return;
    const timer = window.setInterval(() => {
      void Promise.all(items.filter((item) => item.status === "queued" || item.status === "running").map(async (item) => {
        const response = await fetch(`/api/generations/${encodeURIComponent(item.id)}`, { cache: "no-store" });
        return response.ok ? ((await response.json()) as { generation: SavedGenerationPayload }).generation : item;
      })).then((updates) => {
        const byId = new Map(updates.map((item) => [item.id, item]));
        setItems((current) => current.map((item) => byId.get(item.id) ?? item));
      }).catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [items]);

  async function loadMore() {
    if (!cursor || cursor.search !== search || loadingMore) return;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const response = await fetch(`/api/generations?cursor=${encodeURIComponent(cursor.value)}${search ? `&query=${encodeURIComponent(search)}` : ""}`, { cache: "no-store" });
      if (!response.ok) throw new Error("Saved generations unavailable");
      const page = (await response.json()) as { items: SavedGenerationPayload[]; nextCursor: string | null };
      if (searchRef.current !== search) return;
      setItems((current) => mergeGenerations(current, page.items));
      setCursor(page.nextCursor ? { value: page.nextCursor, search } : null);
    } catch {
      setLoadError("Saved generations unavailable");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section id="builds" className="scroll-mt-24" aria-labelledby="saved-builds-title">
      <header className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div><p className="mb-eyebrow">Builds</p><h2 id="saved-builds-title" className="mt-2 text-xl font-semibold tracking-tight text-fg">Saved builds</h2></div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {hasBuilds || search ? (
            <div role="search" className="relative h-11 w-full rounded-md bg-bg text-sm ring-1 ring-inset ring-border transition-shadow focus-within:ring-2 focus-within:ring-accent/50 sm:w-60 lg:w-72">
              <label htmlFor="saved-builds-search" className="sr-only">Search saved builds</label>
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted2"><circle cx="8.5" cy="8.5" r="5.25" /><path d="m12.4 12.4 4.1 4.1" /></svg>
              <input
                id="saved-builds-search"
                type="search"
                value={query}
                maxLength={800}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    event.preventDefault();
                    setQuery("");
                  }
                }}
                placeholder="Search builds"
                autoComplete="off"
                spellCheck={false}
                aria-controls="saved-builds-list"
                className="mb-leaderboard-search-input h-full w-full appearance-none bg-transparent pl-10 pr-11 text-sm text-fg outline-none placeholder:text-muted2"
              />
              {query ? (
                <button type="button" aria-label="Clear search" onClick={() => setQuery("")} className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-md text-muted2 transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/50">
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-3.5 w-3.5"><path d="m4 4 8 8M12 4l-8 8" /></svg>
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="flex gap-2"><Link href="/gallery" className="mb-btn h-11 flex-1 sm:flex-none">Explore</Link><Link href="/sandbox?mode=live" className="mb-btn mb-btn-primary h-11 flex-1 sm:flex-none">Generate</Link></div>
        </div>
      </header>
      {suspended ? <div className="mt-6 rounded-md border border-danger/40 bg-danger/5 px-4 py-3"><p className="font-semibold text-fg">Gallery access suspended</p><p className="mt-1 text-sm text-muted">Your private builds remain available.</p></div> : null}
      {targetGenerationId && !search && !items.some((item) => item.id === targetGenerationId) ? (
        <p role="status" className="mt-6 mb-feedback mb-feedback-error">
          Saved build unavailable.
        </p>
      ) : null}

      {searchFailed && resultsFor !== search ? <p role="status" className="mt-6 mb-feedback mb-feedback-error">Search unavailable.</p> : null}
      <div id="saved-builds-list" aria-busy={searching} className={`mt-6 grid gap-4 transition-opacity duration-200 motion-reduce:transition-none ${resultsFor !== search ? "opacity-60" : ""}`}>
        {items.map((generation, index) => (
          <article id={generation.id} key={generation.id} className={`group/card scroll-mt-24 overflow-hidden rounded-md border border-border/80 bg-card/10 transition-[border-color,background-color] hover:border-border hover:bg-card/20 motion-reduce:transition-none mb-card-enter ${index % 2 === 1 ? "mb-card-enter-delay" : ""}`}>
            <div className="grid md:grid-cols-[15rem_minmax(0,1fr)] lg:grid-cols-[18rem_minmax(0,1fr)]">
              <button type="button" disabled={!viewerUrl(generation)} aria-label={`View ${generation.prompt}`} className="group/open relative min-h-52 overflow-hidden border-b border-border/60 bg-bg/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/50 disabled:cursor-default md:min-h-full md:border-b-0 md:border-r" onClick={() => setSelectedId(generation.id)}>
                {generation.thumbnailUrl ? <Image src={generation.thumbnailUrl} alt="" fill unoptimized sizes="(min-width: 1024px) 18rem, (min-width: 768px) 15rem, 100vw" className={`object-contain p-3 motion-reduce:transition-none ${viewerUrl(generation) ? "transition-transform duration-300 ease-out group-hover/open:scale-[1.025]" : ""}`} /> : <VoxelEmptyState />}
              </button>
              <div className="flex min-w-0 flex-col p-5 sm:p-6">
                <button type="button" disabled={!viewerUrl(generation)} className="group/open w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-default" onClick={() => setSelectedId(generation.id)}>
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-muted">
                    <span className="flex min-w-0 items-center gap-3"><span className="flex shrink-0 items-center gap-2"><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${generation.status === "succeeded" ? "bg-accent" : generation.status === "failed" || generation.status === "canceled" ? "bg-danger" : "animate-pulse bg-muted motion-reduce:animate-none"}`} />{statusLabel(generation)}</span><span className="truncate font-medium text-fg/75">{generation.model.label}</span></span>
                    <time className="shrink-0" dateTime={generation.createdAt}>{new Date(generation.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</time>
                  </div>
                  <h3 className={`mt-3 text-balance font-display text-2xl font-semibold leading-tight tracking-tight text-fg motion-reduce:transition-none ${viewerUrl(generation) ? "transition-colors group-hover/open:text-accent" : ""}`}>{generation.prompt}</h3>
                  {generation.error && (generation.status === "failed" || generation.status === "canceled") ? <p className="mt-3 text-sm text-danger">{generation.error.message}</p> : null}
                  {generation.status === "succeeded" ? <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] tabular-nums text-muted sm:text-xs">{generation.blockCount != null ? <span>{generation.blockCount.toLocaleString()} blocks</span> : null}<span>{formatBuildSetup(generation)}</span>{formatBuildJsonSize(generation.expandedBytes) ? <span>{formatBuildJsonSize(generation.expandedBytes)} JSON</span> : null}{formatBuildDuration(generation.generationTimeMs) ? <span>{formatBuildDuration(generation.generationTimeMs)}</span> : null}</div> : null}
                </button>
                {generation.retryReason ? (
                  <details className="mt-3 w-full max-w-xl text-xs text-muted">
                    <summary className="mb-disclosure-toggle">
                      <span>Details</span>
                      <svg aria-hidden="true" className="mb-disclosure-chevron h-3 w-3 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5L8 10.5L12 6.5" /></svg>
                    </summary>
                    <pre className="mt-2 max-h-48 overflow-y-auto overscroll-contain whitespace-pre-wrap rounded-md border border-border/70 bg-bg/45 p-3 font-mono text-[11px] leading-relaxed text-muted [overflow-wrap:anywhere]">
                      {generation.retryReason}
                    </pre>
                  </details>
                ) : null}
                <div className="mt-auto pt-6"><GenerationActions generation={generation} hasNickname={hasNickname} suspended={suspended} onUpdate={(next) => setItems((current) => current.map((item) => item.id === next.id ? next : item))} onRemove={() => setItems((current) => current.filter((item) => item.id !== generation.id))} /></div>
              </div>
            </div>
          </article>
        ))}
        {items.length === 0 ? <div className="rounded-md border border-border/80 px-5 py-12 text-center"><p className="text-sm text-muted">{resultsFor ? `Nothing matches “${resultsFor}”.` : "No saved builds."}</p></div> : null}
      </div>
      {cursor?.search === search ? <div className="mt-12 flex justify-center"><button type="button" disabled={loadingMore} className="mb-collapse-toggle" onClick={() => void loadMore()}><span>{loadingMore ? "Loading…" : "More"}</span><svg aria-hidden="true" className="mb-disclosure-chevron h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6.5L8 10.5L12 6.5" /></svg></button></div> : null}
      {loadError ? <p role="status" className="mt-6 text-center text-sm text-danger">{loadError}</p> : null}
      {selected ? (
        <SavedBuildDialog
          generation={selected}
          onClose={() => setSelectedId(null)}
          onExplorerExit={() => setSelectedId(selected.id)}
        />
      ) : null}
    </section>
  );
}
