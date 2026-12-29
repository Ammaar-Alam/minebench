import assert from "node:assert/strict";
import { createExplorerSharpness } from "../../components/voxel/explorer/sharpness";

const run = (readings: number[], pixelRatio = 2) => {
  const sharpness = createExplorerSharpness();
  return readings.map((fps) => Number(sharpness(fps, pixelRatio).toFixed(3)));
};

assert.deepEqual(run([60, 60, 20, 60, 40, 40, 60]), Array(7).fill(1), "short dips change nothing");
assert.deepEqual(run([30, 30, 30, 45, 45, 45, 58, 58]), [1, 1, 0.8, 0.8, 0.8, 0.64, 0.64, 0.64], "steps down until it is smooth");
assert.deepEqual(run([30, 30, 30, 30, 30, 30, 30, 30, 30]), [1, 1, 0.8, 0.8, 0.8, 1, 1, 1, 1], "goes back when fewer pixels do not help");
assert.deepEqual(run([40, 40, 40, 60, 60, 60, 35, 35, 35]), [1, 1, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.64], "a denser place after a smooth stretch steps down again");
assert.equal(run([20, 30, 40, 48, 39, 30].flatMap((fps) => [fps, fps, fps])).at(-1), 0.512, "the lowest step stays when it helped");
assert.deepEqual(run([30, 30, 30, 60, 30, 30, 30]), [1, 1, 0.8, 0.8, 0.8, 0.8, 1], "one smooth moment proves nothing");
assert.deepEqual(run([30, 30, 30, 30], 1), [1, 1, 1, 1], "never drops below one pixel per point");
console.log("voxel explorer sharpness checks passed");
