import { gyroToDelta, PROTOCOL_VERSION } from '@entangle/protocol';
import type { PointerMoveMessage } from '@entangle/protocol';
import { makeMutable, runOnJS } from 'react-native-reanimated';

/**
 * The pointer uplink, running on the UI thread.
 *
 * Measurements put the touch stream at ~60 Hz on a 120 Hz phone: gesture
 * callbacks were hopping to the JS thread before anything could accumulate
 * them, and half the samples were lost on the way. Accumulation runs in a
 * worklet instead, so every sample is counted; only the send hops to JS.
 *
 * The send cannot stay here: since SDK 58, `globalThis.expo.modules` on the UI
 * runtime hands back the module object built for the main runtime, and calling
 * `send` on it throws — which aborts a release build. Frames are cumulative,
 * so a send the hop delays or merges costs nothing.
 *
 * State lives in shared values because worklets get a copy of module scope,
 * not a reference to it. Scalars are cheap: reading and writing one from the
 * UI thread is a memory access, not a bridge crossing.
 */

/** Minimum gap between frames on the wire. */
const MIN_SEND_INTERVAL_MS = 4;

/**
 * `Date.now` rather than `performance.now`, because this has to give the same
 * answer on the UI thread and the JS thread — frames can leave from either,
 * and the Mac measures delay variation by differencing consecutive stamps.
 * One millisecond of resolution is coarse for that, but two clocks would be
 * wrong.
 */
function now(): number {
  'worklet';
  return Date.now();
}

// Hot state, written only from the UI thread.
const pendingDx = makeMutable(0);
const pendingDy = makeMutable(0);
const cumulativeX = makeMutable(0);
const cumulativeY = makeMutable(0);
const gestureId = makeMutable(0);
const gestureStarting = makeMutable(true);
const sequence = makeMutable(0);
const lastSentAt = makeMutable(0);

// Counters drained once a second by the diagnostics tick.
const touchCount = makeMutable(0);
const sendCount = makeMutable(0);

// Configuration mirrored from the JS side; it changes rarely.
const sensitivity = makeMutable(1.5);
const diagEnabled = makeMutable(false);
const airMouse = makeMutable(false);

// The air mouse's clutch. One flag per gesture that can hold the finger: when
// the hold-then-drag gesture wins, the pan is cancelled while the finger stays
// down, and the order of those two callbacks is not something to rely on.
const panHoldsFinger = makeMutable(false);
const dragHoldsFinger = makeMutable(false);

export function syncPointerConfig(config: {
  sensitivity?: number;
  diagEnabled?: boolean;
  airMouse?: boolean;
}): void {
  if (config.sensitivity != null) sensitivity.value = config.sensitivity;
  if (config.diagEnabled != null) diagEnabled.value = config.diagEnabled;
  if (config.airMouse != null) airMouse.value = config.airMouse;
}

/** Reads and clears the counters. Called once a second from the JS side. */
export function drainPointerCounters(): { touches: number; sends: number } {
  const touches = touchCount.value;
  const sends = sendCount.value;
  touchCount.value = 0;
  sendCount.value = 0;
  return { touches, sends };
}

/**
 * The gesture's totals, for a frame the JS side has to send itself.
 *
 * Used before a click or a scroll: those travel on the WebSocket, ordering
 * only holds within one transport, and a cumulative frame is idempotent — the
 * Mac applies the difference, which is zero if the datagram already arrived.
 */
export function takeSyncFrame(): {
  dx: number;
  dy: number;
  cx: number;
  cy: number;
  g: number;
  seq: number;
} | null {
  if (gestureId.value === 0) return null;
  sequence.value += 1;
  const frame = {
    dx: pendingDx.value,
    dy: pendingDy.value,
    cx: cumulativeX.value,
    cy: cumulativeY.value,
    g: gestureId.value,
    seq: sequence.value,
  };
  pendingDx.value = 0;
  pendingDy.value = 0;
  return frame;
}

/**
 * Arms a new gesture; the next movement restarts the running total.
 *
 * Marked as a worklet because the drag gesture arms from the UI thread while
 * the default handlers arm from JavaScript. A function without the directive
 * throws when a worklet calls it, which is exactly what shipped.
 */
export function startPointerGesture(): void {
  'worklet';
  gestureStarting.value = true;
}

/**
 * Registered by the gesture layer. Kept as a callback so this module depends
 * on nothing that depends back on it — the socket lives behind two modules
 * that already import each other.
 */
let streamSender: ((frame: PointerMoveMessage) => void) | null = null;

export function setStreamSender(sender: (frame: PointerMoveMessage) => void): void {
  streamSender = sender;
}

/** `sendPointerFrame` picks the wire: datagram once confirmed, else stream. */
function sendViaJs(
  dx: number,
  dy: number,
  cx: number,
  cy: number,
  g: number,
  seq: number,
  ts: number | null,
) {
  streamSender?.({
    v: PROTOCOL_VERSION,
    t: 'p.move',
    dx,
    dy,
    cx,
    cy,
    g,
    seq,
    ...(ts != null ? { ts } : null),
  });
}

export function flushPointer(): void {
  'worklet';
  if (pendingDx.value === 0 && pendingDy.value === 0) return;

  sequence.value += 1;
  const sentAt = now();
  lastSentAt.value = sentAt;
  sendCount.value += 1;

  const dx = pendingDx.value;
  const dy = pendingDy.value;
  const cx = cumulativeX.value;
  const cy = cumulativeY.value;
  const g = gestureId.value;
  const seq = sequence.value;
  const ts = diagEnabled.value ? sentAt : null;
  pendingDx.value = 0;
  pendingDy.value = 0;

  runOnJS(sendViaJs)(dx, dy, cx, cy, g, seq, ts);
}

export function accumulatePointer(dx: number, dy: number): void {
  'worklet';
  if (gestureStarting.value) {
    gestureStarting.value = false;
    gestureId.value += 1;
    cumulativeX.value = 0;
    cumulativeY.value = 0;
  }

  const scale = sensitivity.value;
  const scaledDx = dx * scale;
  const scaledDy = dy * scale;
  pendingDx.value += scaledDx;
  pendingDy.value += scaledDy;
  cumulativeX.value += scaledDx;
  cumulativeY.value += scaledDy;
  touchCount.value += 1;

  // No timer for the tail: at 120 Hz the next sample arrives in 8 ms and
  // flushes it, and the end of a gesture flushes explicitly. A timer in a
  // worklet runtime would be the only thing here that could not be trusted.
  if (now() - lastSentAt.value >= MIN_SEND_INTERVAL_MS) {
    flushPointer();
  }
}

/** Flushes whatever is pending, from the UI thread. */
export function endPointerGesture(): void {
  'worklet';
  flushPointer();
  gestureStarting.value = true;
}

// ── Air mouse ───────────────────────────────────────────────────────────────
// Declared below the functions they call: a worklet captures what it calls
// where it is declared, so one declared above its callee would capture
// `undefined`.

export function isAirMouse(): boolean {
  'worklet';
  return airMouse.value;
}

export function isFingerDown(): boolean {
  'worklet';
  return panHoldsFinger.value || dragHoldsFinger.value;
}

export function setFingerDown(gesture: 'pan' | 'drag', down: boolean): void {
  'worklet';
  if (gesture === 'pan') panHoldsFinger.value = down;
  else dragHoldsFinger.value = down;
  // The pan's onEnd normally closes the gesture, but a pan that never
  // activated never ends — and in air mode a still finger is the whole point.
  // The release closes it instead, so the tail is not left pending.
  if (!down && airMouse.value && !isFingerDown()) endPointerGesture();
}

/**
 * One gyroscope reading, taken once a frame by the surface.
 *
 * Feeds the finger's accumulator, so air movement leaves as ordinary `p.move`
 * frames and the user's sensitivity is applied once, there.
 */
export function accumulateAirSample(rateX: number, rateZ: number, dtMs: number): void {
  'worklet';
  if (!airMouse.value || !isFingerDown()) return;
  const { dx, dy } = gyroToDelta(rateX, rateZ, dtMs);
  // A phone held still is not a movement: counting it would open an empty
  // gesture and inflate the touch counter the diagnostics report.
  if (dx === 0 && dy === 0) return;
  accumulatePointer(dx, dy);
}
