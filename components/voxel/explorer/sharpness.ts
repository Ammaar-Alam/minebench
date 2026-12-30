const SLOW_FPS = 50;
const READINGS = 3;
const STEP = 0.8;

// slow graphics cards draw fewer pixels, the share only goes down while that helps
// so the picture settles instead of switching back and forth
export function createExplorerSharpness() {
  let share = 1;
  // readings in a row, slow ones count up and smooth ones down
  let streak = 0;
  let fpsBefore = 0;
  let settled = false;
  return (fps: number, pixelRatio: number): number => {
    if (settled) return share;
    streak = fps < SLOW_FPS ? Math.max(streak, 0) + 1 : Math.min(streak, 0) - 1;
    // the last step helped, so a later slowdown is a new one
    if (streak === -READINGS) fpsBefore = 0;
    if (streak < READINGS) return share;
    streak = 0;
    if (fps < fpsBefore * 1.1) {
      // something other than pixels is the limit
      settled = true;
      share /= STEP;
    } else {
      const lower = share * STEP * pixelRatio >= 1;
      fpsBefore = lower ? fps : 0;
      if (lower) share *= STEP;
    }
    return share;
  };
}
