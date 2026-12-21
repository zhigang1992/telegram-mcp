import { describe, expect, test } from 'bun:test';
import { clampRingSeconds } from '../src/tools/call-tools.js';

describe('call-tools clampRingSeconds ', () => {
  test('normal values pass through', () => {
    expect(clampRingSeconds(15)).toBe(15);
    expect(clampRingSeconds('30')).toBe(30);
  });
  test('clamped to 1..60', () => {
    expect(clampRingSeconds(0)).toBe(1);
    expect(clampRingSeconds(-5)).toBe(1);
    expect(clampRingSeconds(600)).toBe(60);
    expect(clampRingSeconds(61)).toBe(60);
  });
  test('non-numeric or missing falls back to the 15s default', () => {
    expect(clampRingSeconds(undefined)).toBe(15);
    expect(clampRingSeconds('abc')).toBe(15);
    expect(clampRingSeconds(NaN)).toBe(15);
    expect(clampRingSeconds(Infinity)).toBe(15);
  });
});
