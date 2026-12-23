export const VOXEL_VIEWER_WEBGL_ERROR = "Turn on graphics acceleration to view builds";

export function isVoxelViewerWebGLUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.message === VOXEL_VIEWER_WEBGL_ERROR;
}
