import {
  resolveAutonomyInstruction,
  normalizeAutonomyLevel,
  AUTONOMY_LEVEL_DEFAULT,
} from './autonomy';

const SHARED_CONSTRAINT = '不覆盖用户明确的输出约束；不授权额外工具/权限。';

describe('normalizeAutonomyLevel', () => {
  it.each([1, 2, 3, 4, 5])('keeps valid level %i', (level) => {
    expect(normalizeAutonomyLevel(level)).toBe(level);
  });

  it.each([
    ['zero', 0],
    ['above max', 6],
    ['negative', -2],
    ['non-integer', 2.5],
    ['NaN', NaN],
    ['Infinity', Infinity],
  ])('falls back to %s as default', (_name, level) => {
    expect(normalizeAutonomyLevel(level)).toBe(AUTONOMY_LEVEL_DEFAULT);
  });

  it.each([
    ['string', '4'],
    ['boolean', true],
    ['object', { level: 4 }],
    ['array', [4]],
    ['null', null],
    ['undefined', undefined],
  ])('treats non-number %s as default', (_name, level) => {
    expect(normalizeAutonomyLevel(level)).toBe(AUTONOMY_LEVEL_DEFAULT);
  });
});

describe('resolveAutonomyInstruction', () => {
  it('returns null for the default level 3', () => {
    expect(resolveAutonomyInstruction(3)).toBeNull();
  });

  it('returns null when the level is missing', () => {
    expect(resolveAutonomyInstruction(undefined)).toBeNull();
    expect(resolveAutonomyInstruction(null)).toBeNull();
  });

  it('returns the strict instruction for level 1', () => {
    const instruction = resolveAutonomyInstruction(1);
    expect(instruction).toContain(
      '严格：优先完成用户明确要求；避免主动增加新的任务和大段补充；必要澄清、纠错与约束提醒仍应保留。',
    );
    expect(instruction).toContain(SHARED_CONSTRAINT);
  });

  it('returns the measured instruction for level 2', () => {
    const instruction = resolveAutonomyInstruction(2);
    expect(instruction).toContain(
      '克制：完成主要任务，适量补充与结果直接有关的必要提醒，不广泛扩展范围。',
    );
    expect(instruction).toContain(SHARED_CONSTRAINT);
  });

  it('returns the proactive instruction for level 4', () => {
    const instruction = resolveAutonomyInstruction(4);
    expect(instruction).toContain(
      '主动：在完成用户明确目标后，适度指出相关问题、关键假设和有价值的替代方案；区分事实、假设与建议。',
    );
    expect(instruction).toContain(SHARED_CONSTRAINT);
  });

  it('returns the exploratory instruction for level 5', () => {
    const instruction = resolveAutonomyInstruction(5);
    expect(instruction).toContain(
      '充分探索：在原目标和已有权限内，更充分地比较方案、检查假设、识别缺口；只在已有工具可用且获准时使用工具；没有实际验证时不得声称已验证。',
    );
    expect(instruction).toContain(SHARED_CONSTRAINT);
  });

  it.each([[0], [6], [-1], [2.5], ['4'], [true], [{}], [NaN]])(
    'returns null for invalid value %p (treated as default)',
    (level) => {
      expect(resolveAutonomyInstruction(level)).toBeNull();
    },
  );
});
