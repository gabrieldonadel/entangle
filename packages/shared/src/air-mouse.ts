/**
 * Turns the phone's rotation into cursor travel, for the air mouse.
 *
 * This lives beside the protocol, not in the phone app, so the scaling can be
 * tested without a gyroscope, a device or a Mac.
 *
 * The rate is integrated over the time since the previous sample rather than
 * scaled per sample, so the cursor moves the same distance for the same turn
 * whatever rate the sensor happens to deliver. A long gap is a stalled frame,
 * not a slow turn: integrating it would throw the cursor across the screen, so
 * it moves nothing instead.
 *
 * Called from a UI-thread worklet, so it reads nothing but its arguments and
 * the two numeric constants below.
 */

/** Pixels of cursor travel per radian of rotation, before the user's sensitivity. */
export const AIR_MOUSE_GAIN = 600;
/** Rotation rates below this (rad/s) are treated as sensor noise. */
export const AIR_MOUSE_DEADZONE = 0.02;

export function gyroToDelta(
  rateX: number, // pitch rate, rad/s
  rateZ: number, // yaw rate, rad/s
  dtMs: number, // time since the previous sample, ms
  gain?: number,
  deadzone?: number,
): { dx: number; dy: number } {
  'worklet';
  // Not parameter defaults: the worklet plugin binds captured constants at the
  // top of the body, which parameter initialisers cannot see, so on the UI
  // thread `gain = AIR_MOUSE_GAIN` throws "AIR_MOUSE_GAIN is not defined".
  const k = gain === undefined ? AIR_MOUSE_GAIN : gain;
  const floor = deadzone === undefined ? AIR_MOUSE_DEADZONE : deadzone;

  // A gap over 100 ms is a stall, not a movement.
  if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 100) {
    return { dx: 0, dy: 0 };
  }
  const seconds = dtMs / 1000;
  const pitch = Number.isFinite(rateX) && Math.abs(rateX) >= floor ? rateX : 0;
  const yaw = Number.isFinite(rateZ) && Math.abs(rateZ) >= floor ? rateZ : 0;

  // Signs: positive yaw (turning left) moves the cursor left, positive pitch
  // (top of the phone up) moves it up. Flip them here if a device disagrees.
  const dx = -yaw * seconds * k;
  const dy = -pitch * seconds * k;

  // `+ 0` turns -0 into 0, so a still axis never reports a signed zero.
  return { dx: dx + 0, dy: dy + 0 };
}
