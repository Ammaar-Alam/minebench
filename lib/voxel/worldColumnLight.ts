import { BLOCK_LIGHT_MAX_LEVEL } from "@/lib/voxel/blockLight";
import { grow } from "@/lib/voxel/meshBuckets";
import { LIGHT_REACH } from "@/lib/voxel/worldColumnSource";
import type { CellGrid } from "@/lib/voxel/worldRegionParts";

// open air and solid ground can be skipped a word at a time
export function wordsOf({ cells, lit }: CellGrid): { words: Int32Array; perWord: number; litWord: number } {
  return {
    words: new Int32Array(cells.buffer, cells.byteOffset, cells.byteLength >> 2),
    perWord: 4 / cells.BYTES_PER_ELEMENT,
    litWord: lit === 0x80 ? 0x80808080 | 0 : 0x80008000 | 0,
  };
}

// marks everything under open sky
export function dropSkyLight(grid: CellGrid, height: number, blocksLight: Uint8Array): void {
  const { cells, lit, width } = grid;
  const layer = width * grid.depth;
  cells.fill(lit, (height - 1) * layer);
  // below the build counts as outside
  cells.fill(lit, 0, layer);
  // rows start on a word
  const { words, perWord, litWord } = wordsOf(grid);
  const wordLayer = layer / perWord;
  for (let word = (height - 1) * wordLayer - 1; word >= wordLayer; word -= 1) {
    const above = words[word + wordLayer]! & litWord;
    if (above === 0) continue;
    if (above === litWord && words[word] === 0) {
      words[word] = litWord;
      continue;
    }
    for (let index = word * perWord, end = index + perWord; index < end; index += 1) {
      if ((cells[index + layer]! & lit) !== 0 && !blocksLight[cells[index]!]) cells[index]! |= lit;
    }
  }
}

// carries it on under roofs and through doorways
export function spreadSkyLight(grid: CellGrid, height: number, blocksLight: Uint8Array): void {
  const { cells, lit, width } = grid;
  const layer = width * grid.depth;
  const mask = lit - 1;
  const { words, perWord, litWord } = wordsOf(grid);
  const wordLayer = layer / perWord;
  const sides = Int32Array.of(-1, 1, -width, width, -layer, layer);
  let frontier = new Int32Array(65_536);
  let spare = new Int32Array(65_536);
  let length = 0;
  const push = (index: number) => {
    frontier = grow(frontier, length + 1, length);
    frontier[length++] = index;
  };
  for (let y = 1; y < height - 1; y += 1) for (let z = 1; z < grid.depth - 1; z += 1) {
    const row = (y * grid.depth + z) * width;
    for (let word = row / perWord, last = word + width / perWord; word < last; word += 1) {
      if ((words[word]! & litWord) === litWord || ((
        words[word - 1]! | words[word]! | words[word + 1]! | words[word - width / perWord]! |
        words[word + width / perWord]! | words[word - wordLayer]!
      ) & litWord) === 0) continue;
      const end = Math.min(row + width - 1, (word + 1) * perWord);
      for (let index = Math.max(row + 1, word * perWord); index < end; index += 1) {
        const cell = cells[index]!;
        if (cell >= lit || blocksLight[cell]) continue;
        if (((cells[index - 1]! | cells[index + 1]! | cells[index - width]! | cells[index + width]! | cells[index - layer]!) & lit) !== 0) push(index);
      }
    }
  }
  const inside = new Uint8Array(layer);
  for (let z = 1; z < grid.depth - 1; z += 1) inside.fill(1, z * width + 1, (z + 1) * width - 1);
  for (let step = 1; step <= LIGHT_REACH && length > 0; step += 1) {
    const current = frontier;
    const end = length;
    frontier = spare;
    spare = current;
    length = 0;
    for (let item = 0; item < end; item += 1) cells[current[item]!]! |= lit;
    if (step === LIGHT_REACH) break;
    for (let item = 0; item < end; item += 1) {
      const index = current[item]!;
      if (!inside[index % layer]) continue;
      for (let side = 0; side < 6; side += 1) {
        const next = index + sides[side]!;
        const cell = cells[next]!;
        if (cell >= lit || blocksLight[cell]) continue;
        cells[next]! |= lit;
        push(next);
      }
    }
  }

  // glass stops light but its outer side still belongs to the outside
  for (let y = 1; y < height - 1; y += 1) for (let z = 1; z < grid.depth - 1; z += 1) {
    const row = (y * grid.depth + z) * width;
    for (let word = row / perWord, last = word + width / perWord; word < last; word += 1) {
      if ((words[word]! & ~litWord) === 0) continue;
      const end = Math.min(row + width - 1, (word + 1) * perWord);
      for (let index = Math.max(row + 1, word * perWord); index < end; index += 1) {
        const cell = cells[index]!;
        if (cell === 0 || cell >= lit || blocksLight[cell] !== 2) continue;
        for (let side = 0; side < 6; side += 1) {
          const neighbor = cells[index + sides[side]!]!;
          if ((neighbor & lit) !== 0 && !blocksLight[neighbor & mask]) {
            cells[index]! |= lit;
            break;
          }
        }
      }
    }
  }
}

// fills air around lamps, except cells marked as open sky or right beside those
// cells that already have a level start it, so the first level to reach a cell is the brightest
export function spreadLamps(grid: CellGrid, height: number, starts: readonly number[][]): void {
  const { cells, lit, width, depth } = grid;
  const layer = width * depth;
  let reached = starts[BLOCK_LIGHT_MAX_LEVEL] ?? [];
  for (let level = BLOCK_LIGHT_MAX_LEVEL - 1; level > 0; level -= 1) {
    const next = starts[level]?.slice() ?? [];
    const visit = (index: number) => {
      if (cells[index] !== 0 || cells[index - 1] === lit || cells[index + 1] === lit || cells[index - width] === lit || cells[index + width] === lit) return;
      cells[index]! |= level;
      next.push(index);
    };
    for (const index of next) cells[index]! |= level;
    for (const index of reached) {
      const inLayer = index % layer;
      const column = inLayer % width;
      if (column > 0) visit(index - 1);
      if (column < width - 1) visit(index + 1);
      if (inLayer >= width) visit(index - width);
      if (inLayer < layer - width) visit(index + width);
      if (index >= layer) visit(index - layer);
      if (index < (height - 1) * layer) visit(index + layer);
    }
    reached = next;
  }
}
