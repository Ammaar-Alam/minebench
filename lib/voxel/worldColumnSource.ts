import type { BlockDefinition } from "@/lib/blocks/palettes";
import { BLOCK_LIGHT_MAX_LEVEL } from "@/lib/voxel/blockLight";
import { grow } from "@/lib/voxel/meshBuckets";
import { normalizeBlockType } from "@/lib/voxel/validate";
import { VOXEL_WORLD_BATCH_SIZE as COLUMN_SIZE, VOXEL_WORLD_MAX_GRID_SIZE } from "@/lib/voxel/worldLayout";
import { SourceFormatError, type BoxRangeResult, type ColumnBounds } from "@/lib/voxel/worldColumnMessages";

// splits large files into 512 x 512 columns that can be evaluated on their own
// each keeps the boxes around it so light and faces match across borders
const COLUMN_SHIFT = Math.log2(COLUMN_SIZE);
export const COLUMNS_PER_AXIS = VOXEL_WORLD_MAX_GRID_SIZE / COLUMN_SIZE;
// how far open sky reaches under roofs, decks and doorways
// farther than any lamp so a room can spread its lamps without knowing the sky
export const LIGHT_REACH = BLOCK_LIGHT_MAX_LEVEL + 5;
export const PAD = LIGHT_REACH + 2;
export const PADDED = COLUMN_SIZE + PAD * 2;
export const ROW_WORDS = 3;

const SOURCE_HEADER = '{"version":"1.0","boxes":[';
const SOURCE_FOOTER = '],"lines":[],"blocks":[]}';
// longest canonical box, so a range can finish the box it started
const RANGE_OVERLAP = 512;

// reads back the rows below, x and z count from the column padding, material from 1
export function forEachBox(
  rows: Uint32Array,
  visit: (x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, material: number, row: number) => void,
): void {
  for (let row = 0; row < rows.length; row += ROW_WORDS) {
    const a = rows[row]!, b = rows[row + 1]!, c = rows[row + 2]!;
    visit(a & 1023, b >>> 10, (a >>> 10) & 1023, a >>> 20, c & 0x7fff, b & 1023, c >>> 15, row);
  }
}

function unsupported(): never {
  throw new SourceFormatError("Source is not in the compact box format");
}

const firstColumn = (low: number) => Math.max(0, (low - PAD) >> COLUMN_SHIFT);
const lastColumn = (high: number) => Math.min(COLUMNS_PER_AXIS - 1, (high + PAD) >> COLUMN_SHIFT);

function matches(bytes: Uint8Array, offset: number, text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

export async function parseBoxRange(
  source: Blob,
  range: { start: number; end: number },
  opts: { gridSize: number; palette: BlockDefinition[] },
): Promise<BoxRangeResult> {
  const bytes = new Uint8Array(await source.slice(range.start, Math.min(source.size, range.end + RANGE_OVERLAP)).arrayBuffer());
  const owned = Math.min(bytes.length, range.end - range.start);
  const isLast = range.end >= source.size;
  const digest = crypto.subtle.digest("SHA-256", bytes.subarray(0, owned));

  const allowed = new Set(opts.palette.map((block) => block.id));
  const paletteIndex = new Map(opts.palette.map((block, index) => [block.id, index + 1]));
  const types: Array<{ start: number; end: number; hash: number; raw: string; material: number }> = [];
  const typesByHash = new Map<number, number[]>();
  const unknown = new Map<string, number>();
  const gridMax = opts.gridSize - 1;
  const counts = new Uint32Array(COLUMNS_PER_AXIS ** 2);
  let boxes = new Int32Array(7 * 65_536);
  let count = 0;
  let droppedNegative = 0;
  let droppedOutOfBounds = 0;
  let bounds: ColumnBounds | null = null;
  let position = 0;

  const integer = (): number => {
    let byte = bytes[position]!;
    const negative = byte === 45;
    if (negative) byte = bytes[++position]!;
    const start = position;
    let value = 0;
    while (byte >= 48 && byte <= 57) {
      value = value * 10 + byte - 48;
      byte = bytes[++position]!;
    }
    const digits = position - start;
    if (digits === 0 || digits > 9 || (digits > 1 && bytes[start] === 48)) unsupported();
    return negative ? -value : value;
  };
  // ,"x1": with the axis and digit left to the caller
  const field = (axis: number, digit: number) => {
    if (
      bytes[position] !== 44 || bytes[position + 1] !== 34 || bytes[position + 2] !== axis ||
      bytes[position + 3] !== digit || bytes[position + 4] !== 34 || bytes[position + 5] !== 58
    ) unsupported();
    position += 6;
    return integer();
  };
  const typeAt = () => {
    const start = position;
    let hash = 0;
    let byte = bytes[position]!;
    while (byte !== 34) {
      if (!(byte >= 32 && byte < 127) || byte === 92) unsupported();
      hash = (Math.imul(hash, 31) + byte) | 0;
      byte = bytes[++position]!;
    }
    const end = position;
    if (end === start) unsupported();
    let candidates = typesByHash.get(hash);
    if (!candidates) typesByHash.set(hash, candidates = []);
    search: for (const id of candidates) {
      const type = types[id]!;
      if (type.end - type.start !== end - start) continue;
      for (let index = 0; index < end - start; index += 1) {
        if (bytes[type.start + index] !== bytes[start + index]) continue search;
      }
      return type;
    }
    const raw = new TextDecoder().decode(bytes.subarray(start, end));
    const normalized = normalizeBlockType(raw, allowed);
    const type = { start, end, hash, raw, material: normalized ? paletteIndex.get(normalized)! : 0 };
    candidates.push(types.length);
    types.push(type);
    return type;
  };

  if (range.start === 0) {
    if (!matches(bytes, 0, SOURCE_HEADER)) unsupported();
    position = SOURCE_HEADER.length;
  } else {
    // boxes hold no nested braces so the next one is a box start
    while (position < owned && bytes[position] !== 123) position += 1;
  }
  let finished = position >= owned && !isLast;
  let first = range.start === 0;
  while (!finished) {
    if (bytes[position] === 93 || (!first && position >= owned && !isLast)) break;
    if (bytes[position] !== 123 || !matches(bytes, position + 1, '"x1":')) {
      // the last range can start after every box
      if (range.start > 0 && isLast && bytes[position] !== 123) break;
      unsupported();
    }
    position += 6;
    first = false;
    const ax = integer();
    const ay = field(121, 49);
    const az = field(122, 49);
    const bx = field(120, 50);
    const by = field(121, 50);
    const bz = field(122, 50);
    if (!matches(bytes, position, ',"type":"')) unsupported();
    position += 9;
    const type = typeAt();
    if (bytes[position + 1] !== 125) unsupported();
    position += 2;

    let x1 = Math.min(ax, bx), y1 = Math.min(ay, by), z1 = Math.min(az, bz);
    let x2 = Math.max(ax, bx), y2 = Math.max(ay, by), z2 = Math.max(az, bz);
    if (type.material === 0) {
      const key = type.raw.trim() ? type.raw.trim().toLowerCase() : "(empty)";
      unknown.set(key, (unknown.get(key) ?? 0) + (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1));
    } else {
      if (x1 < 0 || y1 < 0 || z1 < 0 || x2 > gridMax || y2 > gridMax || z2 > gridMax) {
        const span = (low: number, high: number, max: number) => Math.max(0, Math.min(high, max) - Math.max(low, 0) + 1);
        const total = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
        const positive = span(x1, x2, Infinity) * span(y1, y2, Infinity) * span(z1, z2, Infinity);
        const inside = span(x1, x2, gridMax) * span(y1, y2, gridMax) * span(z1, z2, gridMax);
        droppedNegative += total - positive;
        droppedOutOfBounds += positive - inside;
        x1 = Math.max(x1, 0); y1 = Math.max(y1, 0); z1 = Math.max(z1, 0);
        x2 = Math.min(x2, gridMax); y2 = Math.min(y2, gridMax); z2 = Math.min(z2, gridMax);
      }
      if (x1 <= x2 && y1 <= y2 && z1 <= z2) {
        if (!bounds) bounds = { x1, y1, z1, x2, y2, z2 };
        else {
          if (x1 < bounds.x1) bounds.x1 = x1;
          if (y1 < bounds.y1) bounds.y1 = y1;
          if (z1 < bounds.z1) bounds.z1 = z1;
          if (x2 > bounds.x2) bounds.x2 = x2;
          if (y2 > bounds.y2) bounds.y2 = y2;
          if (z2 > bounds.z2) bounds.z2 = z2;
        }
        const offset = count * 7;
        boxes = grow(boxes, offset + 7, offset);
        boxes[offset] = x1; boxes[offset + 1] = y1; boxes[offset + 2] = z1;
        boxes[offset + 3] = x2; boxes[offset + 4] = y2; boxes[offset + 5] = z2;
        boxes[offset + 6] = type.material;
        count += 1;
        for (let cz = firstColumn(z1); cz <= lastColumn(z2); cz += 1) for (let cx = firstColumn(x1); cx <= lastColumn(x2); cx += 1) {
          counts[cz * COLUMNS_PER_AXIS + cx]! += 1;
        }
      }
    }

    if (bytes[position] === 44) {
      // a comma must be followed by another box
      if (bytes[position + 1] !== 123) unsupported();
      position += 1;
    } else if (bytes[position] !== 93) unsupported();
    finished = position >= owned && !isLast && bytes[position] !== 93;
  }
  if (isLast) {
    let end = bytes.length;
    while (end > 0 && (bytes[end - 1]! === 10 || bytes[end - 1]! === 13 || bytes[end - 1]! === 32)) end -= 1;
    const footer = end - SOURCE_FOOTER.length;
    if (footer >= 0 ? !matches(bytes, footer, SOURCE_FOOTER) || (bytes[position] === 93 && position !== footer)
      : !SOURCE_FOOTER.endsWith(new TextDecoder().decode(bytes.subarray(0, end)))) unsupported();
  } else if (bytes[position] === 93) {
    // the footer has to be the rest of the file
    if (!matches(bytes, position, SOURCE_FOOTER) || (await source.slice(range.start + position).text()).trimEnd() !== SOURCE_FOOTER) unsupported();
  }

  const rows = new Map<number, { rows: Uint32Array; length: number }>();
  for (let index = 0; index < count; index += 1) {
    const offset = index * 7;
    const x1 = boxes[offset]!, y1 = boxes[offset + 1]!, z1 = boxes[offset + 2]!;
    const x2 = boxes[offset + 3]!, y2 = boxes[offset + 4]!, z2 = boxes[offset + 5]!;
    for (let cz = firstColumn(z1); cz <= lastColumn(z2); cz += 1) for (let cx = firstColumn(x1); cx <= lastColumn(x2); cx += 1) {
      const column = cz * COLUMNS_PER_AXIS + cx;
      let entry = rows.get(column);
      if (!entry) rows.set(column, entry = { rows: new Uint32Array(counts[column]! * ROW_WORDS), length: 0 });
      const left = PAD - cx * COLUMN_SIZE;
      const front = PAD - cz * COLUMN_SIZE;
      entry.rows[entry.length] = Math.max(0, x1 + left) | (Math.max(0, z1 + front) << 10) | (Math.min(PADDED - 1, x2 + left) << 20);
      entry.rows[entry.length + 1] = Math.min(PADDED - 1, z2 + front) | (y1 << 10);
      entry.rows[entry.length + 2] = y2 | (boxes[offset + 6]! << 15);
      entry.length += ROW_WORDS;
    }
  }
  return {
    columns: Array.from(rows, ([column, entry]) => ({ column, rows: entry.rows })),
    bounds,
    droppedNegative,
    droppedOutOfBounds,
    droppedUnknown: Array.from(unknown),
    sha256: await digest,
  };
}
