import assert from "node:assert/strict";
import { getPalette } from "../../../lib/blocks/palettes";
import type { VoxelMeshPayload } from "../../../lib/voxel/meshTypes";
import { SourceFormatError } from "../../../lib/voxel/worldColumnMessages";
import { buildWorldColumn, buildWorldInterior } from "../../../lib/voxel/worldColumns";
import { parseBoxRange } from "../../../lib/voxel/worldColumnSource";
import { decodeWorldRegionPart } from "../../../lib/voxel/worldRegionParts";
import { evaluateVoxelWorldRegions } from "../../../lib/voxel/worldRegions";
import { packVoxelBlocks } from "../../../lib/voxel/packedBlocks";
import { buildWorldRegionGreedyMeshPayload } from "../../../lib/voxel/worldRegionMesh";
import { getRenderKind } from "../../../lib/blocks/registry";
import { isVoxelOccluder } from "../../../lib/voxel/renderVisibility";
import { WORLD_QUAD_LIGHT_SHIFT, WORLD_QUAD_SIDES } from "../../../lib/voxel/worldQuadData";
import { surfaceTexelLight } from "../../../lib/voxel/worldSurfaceTiles";

type Box = { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number; type: string };
type Point = { x: number; y: number; z: number };

const palette = getPalette("advanced");
const ids = palette.map((block) => block.id);
const box = (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, type: string): Box => ({ x1, y1, z1, x2, y2, z2, type });
const source = (boxes: Box[]) => JSON.stringify({ version: "1.0", boxes, lines: [], blocks: [] });

async function build(boxes: Box[], gridSize = 2048, rangeSize = 4096) {
  const blob = new Blob([source(boxes)]);
  const ranges = [];
  for (let start = 0; start < blob.size; start += rangeSize) {
    ranges.push(await parseBoxRange(blob, { start, end: Math.min(blob.size, start + rangeSize) }, { gridSize, palette }));
  }
  const root = ranges.flatMap((range) => range.bounds ? [range.bounds] : []).reduce((a, b) => ({
    x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1), z1: Math.min(a.z1, b.z1),
    x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2), z2: Math.max(a.z2, b.z2),
  }));
  const rows = new Map<number, Uint32Array[]>();
  for (const range of ranges) for (const entry of range.columns) rows.set(entry.column, [...rows.get(entry.column) ?? [], entry.rows]);
  return { ranges, columns: Array.from(rows, ([column, chunks]) => buildWorldColumn(column, chunks, root, ids)) };
}

function blockMap(columns: Awaited<ReturnType<typeof build>>["columns"]): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const { regions } of columns) for (const region of regions) {
    const packed = decodeWorldRegionPart({ format: "boxes", key: "part", blockCount: region.blockCount }, region.bytes);
    for (let index = 0; index < packed.count; index += 1) {
      const key = [region.bounds.origin.x + packed.positions[index * 3]!, region.bounds.origin.y + packed.positions[index * 3 + 1]!,
        region.bounds.origin.z + packed.positions[index * 3 + 2]!].join();
      assert.ok(!blocks.has(key));
      blocks.set(key, packed.typeNames[packed.typeIds[index]!]!);
    }
  }
  return blocks;
}

// the lamp light of every block face, so meshes with different merges stay comparable
function addFaces(faces: Map<string, number>, payload: VoxelMeshPayload | null, origin: Point) {
  const add = (words: Uint32Array | null | undefined, water: boolean, texels?: Uint32Array) => {
    if (!words) return;
    for (let offset = 0; offset < words.length; offset += 4) {
      const direction = (words[offset + 1]! >>> 20) & 7;
      const plane = words[offset]! & 1023;
      const u = (words[offset]! >>> 10) & 1023, v = (words[offset]! >>> 20) & 1023;
      const width = words[offset + 1]! & 1023, height = (words[offset + 1]! >>> 10) & 1023;
      let texel = words[offset + 2]! + height;
      for (let row = 0; row < height; row += 1) for (let column = 0; column < width; column += 1) {
        if (texels && !((texels[words[offset + 2]! + row]! >>> column) & 1)) continue;
        const a = u + column, b = v + row;
        const point = direction < 2 ? (water ? [plane, a, b] : [plane, b, a]) : direction < 4 ? [a, b, plane] : [a, plane, b];
        const key = `${direction}:${point[0]! + origin.x},${point[1]! + origin.y},${point[2]! + origin.z}`;
        assert.ok(!faces.has(key), `face ${key} is drawn once`);
        faces.set(key, texels ? surfaceTexelLight(texels[texel++]!) : words[offset + 3]! >>> WORLD_QUAD_LIGHT_SHIFT);
      }
    }
  };
  const quads = payload?.worldQuads;
  if (!quads) return;
  for (const name of ["opaque", "cutout", "transparent", "emissive"] as const) add(quads[name], false);
  add(quads.water, true);
  for (const page of quads.surfaces ?? []) add(page.quads, false, page.texels);
}

async function main() {
  {
    let seed = 7;
    const random = (max: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % max;
    const types = ["stone", "oak_leaves", "water", "glass", "minecraft:stone_bricks", "glowstone", "white_stained_glass", "grass"];
    const boxes = Array.from({ length: 900 }, () => {
      const x = 440 + random(140), y = random(90), z = 460 + random(100);
      return box(x, y, z, x + random(9), y + random(7), z + random(9), types[random(types.length)]!);
    });
    boxes.push(box(430, 0, 450, 590, 1, 570, "stone"), box(-4, 3, 500, 2, 3, 500, "stone"), box(500, 3, 500, 501, 3, 500, "nonsense"));
    const { columns, ranges } = await build(boxes);
    const actual = blockMap(columns);

    const evaluated = evaluateVoxelWorldRegions({ version: "1.0", boxes, lines: [], blocks: [] }, { gridSize: 2048, palette });
    assert.ok(evaluated.ok);
    const expected = new Map<string, string>();
    for (const region of evaluated.regions) {
      for (let y = 0; y < region.size.y; y += 1) for (let z = 0; z < region.size.z; z += 1) for (let x = 0; x < region.size.x; x += 1) {
        const type = region.kind === "uniform" ? region.type
          : ids[region.materialIndexes[x + (y + z * region.size.y) * region.size.x]! - 1];
        if (type) expected.set([region.origin.x + x, region.origin.y + y, region.origin.z + z].join(), type);
      }
    }
    assert.equal(actual.size, expected.size);
    for (const [key, type] of expected) assert.equal(actual.get(key), type, key);
    assert.equal(ranges.reduce((sum, range) => sum + range.droppedNegative, 0), 4);
    assert.deepEqual(ranges.flatMap((range) => range.droppedUnknown), [["nonsense", 2]]);

    const origin = { x: 400, y: 0, z: 400 };
    const list = Array.from(expected, ([key, type]) => {
      const [x, y, z] = key.split(",").map(Number) as [number, number, number];
      return { x: x - origin.x, y, z: z - origin.z, type };
    }).filter((block) => block.x >= 0);
    const allFaces = new Map<string, number>();
    addFaces(allFaces, buildWorldRegionGreedyMeshPayload(packVoxelBlocks(list), ids, { size: { x: 256, y: 128, z: 256 } }), origin);
    const splitFaces = new Map<string, number>();
    for (const column of columns) {
      for (const batch of column.batches) addFaces(splitFaces, batch.payload, batch.bounds.origin);
      for (const region of column.regions) addFaces(splitFaces, buildWorldInterior(region.bytes, ids).payload, region.bounds.origin);
    }
    for (const face of Array.from(splitFaces.keys())) if (Number(face.split(/[:,]/)[1]) < 400) splitFaces.delete(face);
    assert.equal(splitFaces.size, allFaces.size, "outside and inside faces add up to the full surface");
    for (const face of allFaces.keys()) assert.ok(splitFaces.has(face), face);

    // light found one block at a time over the whole world, none of it under open sky or right beside it
    const roofs = new Map<string, number>();
    for (const [key, type] of expected) {
      const [x, y, z] = key.split(",").map(Number) as [number, number, number];
      if (isVoxelOccluder(type) || (type !== "water" && getRenderKind(type) === "transparent")) roofs.set(`${x},${z}`, Math.max(y, roofs.get(`${x},${z}`) ?? 0));
    }
    const open = (x: number, y: number, z: number) => y > (roofs.get(`${x},${z}`) ?? -1) && !expected.has(`${x},${y},${z}`);
    const sheltered = (key: string) => {
      const [x, y, z] = key.split(",").map(Number) as [number, number, number];
      return y >= 0 && !open(x, y, z) && !open(x - 1, y, z) && !open(x + 1, y, z) && !open(x, y, z - 1) && !open(x, y, z + 1);
    };
    const levels = new Map<string, number>(Array.from(expected).flatMap(([key, type]) => getRenderKind(type) === "emissive" ? [[key, 15] as const] : []));
    const around = (key: string) => {
      const point = key.split(",").map(Number);
      return [0, 1, 2].flatMap((axis) => [-1, 1].map((step) => point.map((value, index) => index === axis ? value + step : value).join()));
    };
    for (const [key, level] of levels) if (level > 1) for (const next of around(key)) if (!expected.has(next) && !levels.has(next) && sheltered(next)) levels.set(next, level - 1);
    let lit = 0;
    for (const [face, light] of splitFaces) {
      const [side, ...point] = face.split(/[:,]/).map(Number) as [number, number, number, number];
      const { positive, axis } = WORLD_QUAD_SIDES[side]!;
      const block = point.map((value, index) => index === axis && positive ? value - 1 : value).join();
      const front = point.map((value, index) => index === axis && !positive ? value - 1 : value).join();
      const cell = getRenderKind(expected.get(block)!) === "transparent" && expected.get(block) !== "water" ? block : front;
      const type = expected.get(cell);
      if (!type) assert.equal(light, levels.get(cell) ?? 0, face);
      else {
        // rooms cannot see past a block on their border
        const brightest = isVoxelOccluder(type) ? 0 : Math.max(1, levels.get(cell) ?? 0, ...around(cell).map((next) => levels.get(next) ?? 0)) - 1;
        if (cell === front) assert.ok(light <= brightest, face);
        if (cell === front && point.every((value) => value % 64 > 1 && value % 64 < 62)) assert.equal(light, brightest, face);
      }
      lit += Number(light > 0);
    }
    assert.ok(lit > 1_000);
  }

  {
    // a sealed hall over a column border with one window
    const shell = [
      box(400, 0, 400, 640, 0, 560, "stone"), box(420, 1, 420, 420, 30, 520, "stone_bricks"), box(600, 1, 420, 600, 30, 520, "stone_bricks"),
      box(420, 1, 420, 600, 30, 420, "stone_bricks"), box(420, 1, 520, 600, 30, 520, "stone_bricks"),
      box(420, 30, 420, 600, 30, 520, "stone_bricks"), box(420, 10, 460, 420, 14, 470, "glass"),
    ];
    const { columns } = await build(shell);
    const outside = new Map<string, number>();
    const inside = new Map<string, number>();
    let openings = 0;
    for (const column of columns) {
      for (const batch of column.batches) addFaces(outside, batch.payload, batch.bounds.origin);
      for (const region of column.regions) {
        const interior = buildWorldInterior(region.bytes, ids);
        addFaces(inside, interior.payload, region.bounds.origin);
        openings += interior.openings.reduce((sum, rects) => sum + rects.length, 0);
      }
    }
    assert.ok(outside.has("4:500,31,470") && !outside.has("5:500,30,470"), "the ceiling only shows from inside");
    assert.ok(inside.has("5:500,30,470") && inside.has("4:500,1,470"), "ceiling and floor belong to the inside");
    assert.ok(outside.has("1:420,12,465") && inside.has("0:421,12,465"), "a window has an outer and an inner side");
    assert.ok(openings > 0, "the hall stays open across region borders");
  }

  {
    // only the first cells under a wide roof are lit, on both sides of a column border
    const { columns } = await build([
      box(300, 0, 300, 700, 0, 700, "stone"), box(400, 8, 400, 640, 8, 640, "stone"), box(415, 4, 512, 415, 4, 512, "glowstone"),
    ]);
    const outside = new Map<string, number>();
    const inside = new Map<string, number>();
    for (const column of columns) {
      for (const batch of column.batches) addFaces(outside, batch.payload, batch.bounds.origin);
      for (const region of column.regions) addFaces(inside, buildWorldInterior(region.bytes, ids).payload, region.bounds.origin);
    }
    for (const x of [390, 400, 419, 621, 640]) assert.ok(outside.has(`4:${x},1,512`), `${x} is lit`);
    for (const x of [420, 511, 512, 620]) assert.ok(!outside.has(`4:${x},1,512`), `${x} is dark`);
    // lamp light crosses from the lit cells into the dark ones
    for (let x = 416; x < 424; x += 1) assert.equal((x < 420 ? outside : inside).get(`4:${x},1,512`), 15 - 3 - (x - 415), `lamp at ${x}`);
  }

  {
    const far = 32_767;
    const { columns } = await build([box(0, 0, 0, 0, 0, 0, "stone"), box(far, 0, far, far, 1, far, "gold_block")], 32_768);
    const blocks = blockMap(columns);
    assert.deepEqual([blocks.size, blocks.get(`${far},1,${far}`)], [3, "gold_block"]);
  }

  for (const text of [
    '{"version":"1.0","boxes":[], "lines":[],"blocks":[]}',
    '{"version":"1.0","boxes":[{"x1":0,"y1":0,"z1":0,"x2":0,"y2":0,"z2":1,"type":"stone"},{"type":"stone","x1":1,"y1":0,"z1":0,"x2":1,"y2":0,"z2":1}],"lines":[],"blocks":[]}',
    '{"version":"1.0","boxes":[{"x1":0,"y1":0,"z1":0,"x2":0,"y2":0,"z2":1.5,"type":"stone"}],"lines":[],"blocks":[]}',
    '{"version":"1.0","boxes":[{"x1":0,"y1":0,"z1":0,"x2":0,"y2":0,"z2":1,"type":"stone"},],"lines":[],"blocks":[]}',
    '{"version":"1.0","boxes":[{"x1":0,"y1":0,"z1":0,"x2":0,"y2":0,"z2":1,"type":"stone"}],"lines":[],"blocks":[{"x":1,"y":1,"z":1,"type":"stone"}]}',
    '{"version":"1.0","boxes":[{"x1":0,"y1":0,"z1":0,"x2":0,"y2":0,"z2":1,"type":"st\\u006fne"}],"lines":[],"blocks":[]}',
    '{"version":"1.0","boxes":[{"x1":0,"y1":0,"z1":0,"x2":0,"y2":0,"z2":1,"type":"stone"}],"lines":[],"blocks":[]',
  ]) for (const size of [text.length, 40, Math.max(40, text.lastIndexOf("{"))]) {
    await assert.rejects(async () => {
      const blob = new Blob([text]);
      for (let start = 0; start < blob.size; start += size) {
        await parseBoxRange(blob, { start, end: Math.min(blob.size, start + size) }, { gridSize: 64, palette });
      }
    }, SourceFormatError, text);
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
