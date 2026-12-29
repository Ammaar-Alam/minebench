// lamp light loses one level for every block it travels
export const BLOCK_LIGHT_MAX_LEVEL = 15;

const TINT = [1, 0.62, 0.32] as const;
const FALLOFF = 1.6;
const STRENGTH = 1.2;

// lamps in large worlds stand out less against daylight
export const WORLD_LAMP_POWER = { day: 0.3, night: 1 };

// what a lit face gives off for each part of its color, level goes from 0 to 1
export const BLOCK_LIGHT_GLSL = `const vec3 blockLightTint = vec3(${TINT.map((value) => (value * 3 / (TINT[0] + TINT[1] + TINT[2])).toFixed(3)).join(", ")});
vec3 blockLight(float level) {
  return vec3(${TINT.map((value) => value.toFixed(2)).join(", ")}) * (pow(level, ${FALLOFF.toFixed(1)}) * ${STRENGTH.toFixed(1)});
}`;

export function blockLight(level: number): readonly [red: number, green: number, blue: number] {
  const strength = (level / BLOCK_LIGHT_MAX_LEVEL) ** FALLOFF * STRENGTH;
  return [TINT[0] * strength, TINT[1] * strength, TINT[2] * strength];
}
