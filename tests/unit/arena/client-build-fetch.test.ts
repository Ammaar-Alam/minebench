import assert from "node:assert/strict";
import { getPalette } from "../../../lib/blocks/palettes";
import { encodeBinaryArtifact } from "../../../lib/arena/binaryArtifact";
import { buildMeshPayload } from "../../../lib/voxel/mesh.worker";
import { encodeMeshArtifact } from "../../../lib/voxel/meshArtifact";
import { packVoxelBlocks, voxelBuildBlockCount } from "../../../lib/voxel/packedBlocks";

const CHECKSUM = "a".repeat(64);
const packed = packVoxelBlocks([
  { x: 1, y: 2, z: 3, type: "stone" },
  { x: 2, y: 2, z: 3, type: "stone" },
]);
const bodyFor = (variant: "preview" | "full") => () =>
  new Response(
    new Uint8Array(
      encodeBinaryArtifact(
        { buildId: "build", variant, checksum: CHECKSUM, serverValidated: true, version: "1.0" },
        packed,
        CHECKSUM,
      ),
    ),
  );
const blocksBody = bodyFor("full");
const meshBody = () =>
  new Response(
    new Uint8Array(
      encodeMeshArtifact(
        buildMeshPayload(packed, getPalette("simple").map((block) => block.id), undefined, true),
      ),
    ),
  );
const failure = (status: number, headers?: HeadersInit) =>
  new Response(JSON.stringify({ error: `status ${status}` }), { status, headers });

async function main() {
  process.env.NEXT_PUBLIC_ARENA_COMPACT_MESHES_ENABLED = "1";
  process.env.NEXT_PUBLIC_ARENA_SNAPSHOT_TIMEOUT_MS = "40";
  process.env.NEXT_PUBLIC_ARENA_STREAM_REQUEST_TIMEOUT_MS = "40";
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), { location: { origin: "https://example.com" } }),
  });
  Object.defineProperty(globalThis, "document", { configurable: true, value: new EventTarget() });
  const { fetchBuildVariant } = await import("../../../lib/arena/clientBuildFetch");
  const full = { buildId: "build", variant: "full" as const, checksum: CHECKSUM };

  let requests: string[] = [];
  const originalFetch = globalThis.fetch;
  const answer = (...answers: Array<(signal: AbortSignal) => Response | Promise<Response>>) => {
    requests = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      url.searchParams.delete("variant");
      url.searchParams.delete("checksum");
      requests.push(url.pathname.replace("/api/arena/builds/build", "") + url.search);
      const next = answers.shift();
      assert.ok(next, `Unexpected request ${requests.at(-1)}`);
      return next(init!.signal!);
    };
  };
  const stalled = (signal: AbortSignal) =>
    new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });

  try {
    answer(meshBody, blocksBody);
    const { voxelBuild } = await fetchBuildVariant(full);
    assert.ok(voxelBuild.mesh, "Full builds arrive ready to draw");
    const withBlocks = await voxelBuild.loadBlocks!();
    assert.equal(voxelBuildBlockCount(withBlocks), 2);
    assert.equal(withBlocks.loadBlocks, undefined);
    assert.deepEqual(requests, ["?format=mbq3", "?format=mbf1"]);

    answer(bodyFor("preview"));
    await fetchBuildVariant({ ...full, variant: "preview" });
    assert.deepEqual(requests, ["?format=v4"]);

    answer(() => failure(404), blocksBody);
    await fetchBuildVariant(full);
    assert.deepEqual(requests, ["?format=mbq3", "?format=mbq3&redirect=0"]);

    answer(() => failure(503), () => failure(503, { "Retry-After": "0" }), blocksBody);
    const startedAt = performance.now();
    await fetchBuildVariant(full);
    assert.deepEqual(requests, ["?format=mbq3", "/stream", "/stream?artifact=0"]);
    assert.ok(performance.now() - startedAt >= 240, "A busy stored stream must be given time");

    answer(stalled, stalled, stalled, stalled);
    await assert.rejects(fetchBuildVariant(full), { name: "Error", message: "Couldn't load build" });
    assert.equal(requests.length, 4);

    const controller = new AbortController();
    answer((signal) => {
      queueMicrotask(() => controller.abort());
      return stalled(signal);
    });
    await assert.rejects(fetchBuildVariant(full, { signal: controller.signal }), { name: "AbortError" });
    assert.equal(requests.length, 1, "Leaving the page must stop the remaining attempts");

    const trickled = async () => {
      const bytes = new Uint8Array(await meshBody().arrayBuffer());
      const step = Math.ceil(bytes.length / 6);
      let sent = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          controller.enqueue(bytes.slice(sent, (sent += step)));
          if (sent >= bytes.length) controller.close();
        },
      }));
    };
    answer(trickled);
    assert.ok((await fetchBuildVariant(full)).voxelBuild.mesh, "A slow download must be left to finish");

    const dropped = () => new Response(new ReadableStream({ pull: (controller) => controller.error(new TypeError("network error")) }));
    answer(dropped, blocksBody, meshBody);
    await fetchBuildVariant(full);
    await fetchBuildVariant(full);
    assert.deepEqual(
      requests,
      ["?format=mbq3", "/stream", "?format=mbq3"],
      "A dropped download must not count as a blocked storage host",
    );

    const blocked = () => {
      throw new TypeError("Failed to fetch");
    };
    answer(blocked, blocksBody, blocksBody);
    await fetchBuildVariant(full);
    await fetchBuildVariant(full);
    assert.deepEqual(
      requests,
      ["?format=mbq3", "?format=mbq3&redirect=0", "?format=mbq3&redirect=0"],
      "A blocked storage host must only be tried once",
    );
  } finally {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  }
  console.log("Client build fetch checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
