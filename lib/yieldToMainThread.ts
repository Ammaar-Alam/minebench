export async function yieldToMainThread(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const schedulerApi = (globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  }).scheduler;
  if (typeof schedulerApi?.yield === "function") await schedulerApi.yield();
  else await new Promise<void>((resolve) => setTimeout(resolve, 0));
  signal?.throwIfAborted();
}
