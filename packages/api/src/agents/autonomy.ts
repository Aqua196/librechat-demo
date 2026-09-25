export const AUTONOMY_LEVEL_MIN = 1;
export const AUTONOMY_LEVEL_MAX = 5;
export const AUTONOMY_LEVEL_DEFAULT = 3;

const AUTONOMY_SHARED_CONSTRAINT =
  '不覆盖用户明确的输出约束；不授权额外工具/权限。';

const AUTONOMY_INSTRUCTIONS: Readonly<Record<number, string>> = {
  1: '严格：优先完成用户明确要求；避免主动增加新的任务和大段补充；必要澄清、纠错与约束提醒仍应保留。',
  2: '克制：完成主要任务，适量补充与结果直接有关的必要提醒，不广泛扩展范围。',
  4: '主动：在完成用户明确目标后，适度指出相关问题、关键假设和有价值的替代方案；区分事实、假设与建议。',
  5: '充分探索：在原目标和已有权限内，更充分地比较方案、检查假设、识别缺口；只在已有工具可用且获准时使用工具；没有实际验证时不得声称已验证。',
};

/** Normalizes any client-supplied autonomy value to a supported level; invalid input falls back to the model-default level (3). */
export function normalizeAutonomyLevel(level: unknown): number {
  if (typeof level !== 'number' || !Number.isInteger(level)) {
    return AUTONOMY_LEVEL_DEFAULT;
  }
  if (level < AUTONOMY_LEVEL_MIN || level > AUTONOMY_LEVEL_MAX) {
    return AUTONOMY_LEVEL_DEFAULT;
  }
  return level;
}

/** Maps a request's autonomy level to its instruction block; the default level (3) produces no instruction. */
export function resolveAutonomyInstruction(level: unknown): string | null {
  const normalized = normalizeAutonomyLevel(level);
  const instruction = AUTONOMY_INSTRUCTIONS[normalized];
  if (instruction == null) {
    return null;
  }
  return `自主发挥偏好：${instruction}\n${AUTONOMY_SHARED_CONSTRAINT}`;
}
