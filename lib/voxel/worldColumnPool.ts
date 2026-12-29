import type { VoxelWorldPalette } from "@/lib/voxel/world";
import {
  collectBuffers,
  SourceFormatError,
  type TaskName,
  type WorldColumnRequest,
  type WorldColumnResponse,
  type WorldColumnTasks,
} from "@/lib/voxel/worldColumnMessages";

export type WorldColumnPool = {
  size: number;
  // buffers in the input move to the worker and are empty afterwards
  run<Name extends TaskName>(task: Name, input: WorldColumnTasks[Name]["input"]): Promise<WorldColumnTasks[Name]["output"]>;
  dispose(): void;
};

export function createWorldColumnPool(size: number, palette: VoxelWorldPalette): WorldColumnPool {
  if (typeof Worker === "undefined") {
    return {
      size: 1,
      run: async (task, input) => {
        const { runWorldColumnTask } = await import("@/lib/voxel/worldColumnTasks");
        return await runWorldColumnTask({ task, palette, input } as WorldColumnRequest) as never;
      },
      dispose() {},
    };
  }
  type Job = { request: WorldColumnRequest; resolve: (output: never) => void; reject: (error: Error) => void };
  const queue: Job[] = [];
  const active = new Map<Worker, Job>();
  const idle: Worker[] = [];
  let created = 0;
  let disposed = false;

  const next = () => {
    while (queue.length > 0 && !disposed) {
      let worker = idle.pop();
      if (!worker) {
        if (created >= size) return;
        worker = start();
      }
      const job = queue.shift()!;
      active.set(worker, job);
      worker.postMessage(job.request, Array.from(collectBuffers(job.request.input)));
    }
  };
  const start = () => {
    const worker = new Worker(new URL("./worldColumn.worker.ts", import.meta.url), { type: "module" });
    created += 1;
    const finish = (settle: (job: Job) => void) => {
      const job = active.get(worker);
      active.delete(worker);
      if (job) settle(job);
      next();
    };
    worker.onmessage = ({ data }: MessageEvent<WorldColumnResponse>) => {
      idle.push(worker);
      finish((job) => {
        if ("output" in data) job.resolve(data.output as never);
        else job.reject(data.unsupported ? new SourceFormatError(data.error) : new Error(data.error));
      });
    };
    // a crashed worker is replaced by the next job
    worker.onerror = (event) => {
      event.preventDefault();
      worker.terminate();
      created -= 1;
      finish((job) => job.reject(new Error(event.message || "World worker failed")));
    };
    return worker;
  };

  return {
    size,
    run: (task, input) => new Promise((resolve, reject) => {
      if (disposed) return reject(new DOMException("Aborted", "AbortError"));
      queue.push({ request: { task, palette, input } as WorldColumnRequest, resolve, reject });
      next();
    }),
    dispose() {
      disposed = true;
      for (const worker of [...idle, ...active.keys()]) worker.terminate();
      for (const job of [...active.values(), ...queue]) job.reject(new DOMException("Aborted", "AbortError"));
      active.clear();
      queue.length = 0;
      idle.length = 0;
    },
  };
}
