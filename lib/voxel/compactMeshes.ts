// off draws every page with the older mesh and skips stored mesh files
export const COMPACT_MESHES_ENABLED =
  (process.env.NEXT_PUBLIC_ARENA_COMPACT_MESHES_ENABLED ?? "").trim() === "1";
