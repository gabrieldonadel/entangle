import { AIR_MOUSE_DEADZONE, AIR_MOUSE_GAIN, gyroToDelta } from '@entangle/protocol';

describe('gyroToDelta', () => {
  it('integrates the rate over the sample interval', () => {
    // 1 rad/s for 10 ms is 0.01 rad, which is 6 px at the default gain.
    const { dx, dy } = gyroToDelta(-1, -1, 10);
    expect(dx).toBeCloseTo(0.01 * AIR_MOUSE_GAIN);
    expect(dy).toBeCloseTo(0.01 * AIR_MOUSE_GAIN);
  });

  it('moves the same distance for the same turn at any sample rate', () => {
    // A 60 Hz sensor and a 120 Hz sensor turning at the same speed must move
    // the cursor the same amount over the same time.
    const slow = gyroToDelta(0, 0.5, 16);
    const fast = gyroToDelta(0, 0.5, 8);
    expect(slow.dx).toBeCloseTo(fast.dx * 2);
  });

  it('scales with the gain', () => {
    const base = gyroToDelta(0.3, 0.4, 10, 100);
    const doubled = gyroToDelta(0.3, 0.4, 10, 200);
    expect(doubled.dx).toBeCloseTo(base.dx * 2);
    expect(doubled.dy).toBeCloseTo(base.dy * 2);
    expect(base.dx).toBeCloseTo(-0.4 * 0.01 * 100);
    expect(base.dy).toBeCloseTo(-0.3 * 0.01 * 100);
  });

  it('moves left on positive yaw and up on positive pitch', () => {
    const left = gyroToDelta(0, 1, 10);
    expect(left.dx).toBeLessThan(0);
    expect(left.dy).toBe(0);

    const up = gyroToDelta(1, 0, 10);
    expect(up.dy).toBeLessThan(0);
    expect(up.dx).toBe(0);

    const opposite = gyroToDelta(-1, -1, 10);
    expect(opposite.dx).toBeGreaterThan(0);
    expect(opposite.dy).toBeGreaterThan(0);
  });

  it('ignores sensor noise on each axis independently', () => {
    const below = AIR_MOUSE_DEADZONE / 2;
    // A still axis stays still while the other one moves.
    const yawOnly = gyroToDelta(below, 1, 10);
    expect(yawOnly.dy).toBe(0);
    expect(yawOnly.dx).not.toBe(0);

    const pitchOnly = gyroToDelta(1, -below, 10);
    expect(pitchOnly.dx).toBe(0);
    expect(pitchOnly.dy).not.toBe(0);

    expect(gyroToDelta(below, -below, 10)).toEqual({ dx: 0, dy: 0 });
  });

  it('passes a rate at the dead zone through', () => {
    expect(gyroToDelta(0, AIR_MOUSE_DEADZONE, 10).dx).not.toBe(0);
  });

  it('honours a custom dead zone', () => {
    expect(gyroToDelta(0, 0.1, 10, AIR_MOUSE_GAIN, 0.2).dx).toBe(0);
    expect(gyroToDelta(0, 0.3, 10, AIR_MOUSE_GAIN, 0.2).dx).not.toBe(0);
  });

  it('moves nothing over a bad or stalled interval', () => {
    // A long gap is a stalled frame, not a slow turn: integrating it would
    // throw the cursor across the screen.
    for (const dt of [0, -5, 101, 1000, NaN, Infinity, -Infinity]) {
      expect(gyroToDelta(1, 1, dt)).toEqual({ dx: 0, dy: 0 });
    }
    // The limit itself still counts.
    expect(gyroToDelta(1, 1, 100).dx).not.toBe(0);
  });

  it('treats a non-finite rate as no movement on that axis', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const yawBad = gyroToDelta(1, bad, 10);
      expect(yawBad.dx).toBe(0);
      expect(Number.isFinite(yawBad.dy)).toBe(true);

      const pitchBad = gyroToDelta(bad, 1, 10);
      expect(pitchBad.dy).toBe(0);
      expect(Number.isFinite(pitchBad.dx)).toBe(true);
    }
  });

  it('never reports a signed zero', () => {
    // -0 * anything stays -0, and Object.is tells them apart.
    const results = [
      gyroToDelta(0, 0, 10),
      gyroToDelta(-0, -0, 10),
      gyroToDelta(0.001, -0.001, 10),
      gyroToDelta(1, 1, 10, 0),
      gyroToDelta(-1, -1, 10, 0),
      gyroToDelta(1, 1, 0),
    ];
    for (const { dx, dy } of results) {
      expect(Object.is(dx, -0)).toBe(false);
      expect(Object.is(dy, -0)).toBe(false);
    }
  });
});
