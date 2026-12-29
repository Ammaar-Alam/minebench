import { collectBuffers, SourceFormatError, type WorldColumnRequest, type WorldColumnResponse } from "@/lib/voxel/worldColumnMessages";
import { runWorldColumnTask } from "@/lib/voxel/worldColumnTasks";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorldColumnRequest>) => void) | null;
  postMessage(message: WorldColumnResponse, transfer?: Transferable[]): void;
};

scope.onmessage = async ({ data }) => {
  try {
    const output = await runWorldColumnTask(data);
    scope.postMessage({ output }, Array.from(collectBuffers(output)));
  } catch (error) {
    scope.postMessage({
      error: error instanceof Error ? error.message : "World worker failed",
      unsupported: error instanceof SourceFormatError,
    });
  }
};
