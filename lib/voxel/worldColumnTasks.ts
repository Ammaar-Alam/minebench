import { getPalette } from "@/lib/blocks/palettes";
import type { TaskName, WorldColumnPart, WorldColumnRequest, WorldColumnTasks } from "@/lib/voxel/worldColumnMessages";
import { buildWorldColumn, buildWorldInterior } from "@/lib/voxel/worldColumns";
import { parseBoxRange } from "@/lib/voxel/worldColumnSource";
import { buildWorldDetail, WORLD_DETAIL_SCALES } from "@/lib/voxel/worldDetail";
import { decodeWorldMeshPayload, encodeWorldMeshPayload } from "@/lib/voxel/worldMesh";
import { shareWorldSurfaceTiles } from "@/lib/voxel/worldSurfaceTiles";
import { gzipVoxelWorldPart } from "@/lib/voxel/world";

export async function runWorldColumnTask(request: WorldColumnRequest): Promise<WorldColumnTasks[TaskName]["output"]> {
  if (request.task === "mesh") {
    const payload = decodeWorldMeshPayload(request.input.bytes);
    const quads = payload.worldQuads!;
    quads.surfaces = quads.surfaces?.map(shareWorldSurfaceTiles);
    if (quads.transparentDepth) quads.transparentDepth.surfaces = quads.transparentDepth.surfaces.map(shareWorldSurfaceTiles);
    return payload;
  }
  const palette = getPalette(request.palette);
  if (request.task === "parse") {
    const { source, start, end, gridSize } = request.input;
    return parseBoxRange(source, { start, end }, { gridSize, palette });
  }
  const paletteIds = palette.map((block) => block.id);
  if (request.task === "interior") return buildWorldInterior(request.input.bytes, paletteIds);
  const { column, rows, root } = request.input;
  const { regions, batches } = buildWorldColumn(column, rows, root, paletteIds);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const add = (bytes: Uint8Array): WorldColumnPart => {
    chunks.push(bytes as Uint8Array<ArrayBuffer>);
    size += bytes.byteLength;
    return { offset: size - bytes.byteLength, byteSize: bytes.byteLength };
  };
  const parts = {
    regions: regions.map(({ bytes, ...region }) => ({ ...region, part: add(bytes) })),
    batches: (await Promise.all(batches.map(async ({ bounds, blockCount, payload }) => ({
      bounds,
      blockCount,
      levels: await Promise.all([payload, ...buildWorldDetail(payload, bounds.origin)].map((level) => gzipVoxelWorldPart(encodeWorldMeshPayload(level)))),
    })))).map(({ levels: [full, ...levels], ...batch }) => ({
      ...batch,
      part: add(full!),
      detail: levels.map((bytes, index) => ({ scale: WORLD_DETAIL_SCALES[index]!, part: add(bytes) })),
    })),
  };
  return { bytes: new Blob(chunks), ...parts };
}
