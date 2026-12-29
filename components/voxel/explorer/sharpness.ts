const SLOW_FPS = 50;
const SLOW_READINGS = 3;
const STEP = 0.8;

// slow graphics cards draw fewer pixels, the share only goes down while that helps
// so the picture settles instead of switching back and forth
export function createExplorerSharpness() {
  let share = 1;
  let slow = 0;
  let fpsBefore = 0;
  let settled = false;
  return (fps: number, pixelRatio: number): number => {
    slow = settled || fps >= SLOW_FPS ? 0 : slow + 1;
    if (slow < SLOW_READINGS) return share;
    slow = 0;
    if (fps < fpsBefore * 1.1) {
      // something other than pixels is the limit
      settled = true;
      share /= STEP;
    } else if (share * STEP * pixelRatio >= 1) {
      fpsBefore = fps;
      share *= STEP;
    }
    return share;
  };
}
