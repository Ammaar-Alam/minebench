import { ADVANCED_PALETTE, BlockDefinition, SIMPLE_PALETTE } from "@/lib/blocks/palettes";

export const WATER_BLOCK_ID = "water";

const defs = new Map<string, BlockDefinition>();
const tintedLeaves = new Set([
  "oak_leaves", "spruce_leaves", "birch_leaves", "jungle_leaves",
  "acacia_leaves", "dark_oak_leaves", "mangrove_leaves",
]);

for (const def of [...SIMPLE_PALETTE, ...ADVANCED_PALETTE]) {
  if (!defs.has(def.id)) defs.set(def.id, def);
}

export function getRenderKind(id: string): BlockDefinition["render"] {
  return defs.get(id)?.render;
}

export function hasLeafTint(id: string): boolean {
  return tintedLeaves.has(id);
}

// stored mesh facts hold one corner shading byte for each visible face of these blocks
export function hasCornerShading(id: string): boolean {
  return id !== WATER_BLOCK_ID && getRenderKind(id) !== "emissive";
}

// players move through liquids instead of standing on them
export function isLiquidBlock(id: string): boolean {
  return id === WATER_BLOCK_ID || id === "lava";
}
