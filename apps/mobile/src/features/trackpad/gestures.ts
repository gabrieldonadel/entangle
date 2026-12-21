import * as Haptics from "expo-haptics";
import { Gesture } from "react-native-gesture-handler";
import { makeMutable, runOnJS } from "react-native-reanimated";
import type { SharedValue } from "react-native-reanimated";

import { PROTOCOL_VERSION } from "@entangle/protocol";

import { sendMessage, sendPointerFrame } from "@/net/send";
import {
  accumulatePointer,
  endPointerGesture,
  isAirMouse,
  isFingerDown,
  setFingerDown,
  setStreamSender,
  startPointerGesture,
  takeSyncFrame,
} from "./uplink";
import { useNaturalScrollRef } from "@/state/settings";
import { Platform } from "react-native";

// Trackpad gesture event hooks. The same gesture configuration (thresholds,
// activation rules, haptics) drives both the production trackpad surface and
// the onboarding lesson — the lesson supplies its own handlers to mark items
// complete, while the production surface forwards events as wire messages.
export interface TrackpadHandlers {
  onMove?: (dx: number, dy: number) => void;
  onMoveEnd?: () => void;
  onTap?: () => void;
  onRightClick?: () => void;
  onDragBegin?: () => void;
  onDragMove?: (dx: number, dy: number) => void;
  onDragEnd?: () => void;
  onScrollBegin?: () => void;
  onScrollChange?: (dx: number, dy: number) => void;
  onScrollEnd?: () => void;
  onSpaceSwipe?: (dir: "left" | "right") => void;
  onMissionControl?: () => void;
}

// Drag-stationarity threshold. activateAfterLongPress fires after the
// duration regardless of distance traveled, so we re-check at onStart how
// far the finger actually moved to decide whether the user meant to hold
// (arm a drag) or was just slow-swiping (normal cursor pan).
const DRAG_TRAVEL_TOLERANCE = 8;
const SWIPE_THRESHOLD_X = 50;
const SWIPE_THRESHOLD_Y = 60;

// Android capacitive touch reports small jitter on finger-down, so a pan with
// minDistance(0) activates instantly and starves the single-tap inside
// Gesture.Race. A few pixels of dead-zone lets the tap win without making the
// cursor feel sluggish.
const PAN_MIN_DISTANCE = Platform.OS === "android" ? 4 : 0;

/** Height of the air mouse's drag bar, at the bottom of the surface. */
export const DRAG_ZONE_HEIGHT = 96;

// Drag state lives in a single-element object held by closure. RNGH builds
// gesture callbacks via Reanimated's worklet pipeline; even with
// `runOnJS(true)`, plain `let` bindings get captured by *value* at gesture
// build time, so writes inside `onStart` were invisible to `onEnd`. An
// object reference is captured stably and `.value` is always read live.
type DragState = { value: boolean };

export interface TrackpadGestureOptions {
  /**
   * Run pointer movement on the UI thread instead of hopping to JavaScript.
   *
   * Measured at ~60 gesture callbacks a second on a 120 Hz phone with the hop
   * in place: half the touch stream was being lost before anything could
   * accumulate it. Off for the onboarding lesson and the demo, which need
   * their own JavaScript callbacks per event.
   */
  uiThread?: boolean;
  /**
   * Called with true when a finger lands and false when the gesture is over.
   *
   * Used to hold the display at its maximum refresh rate while the user is
   * swiping: iOS delivers touches in step with the screen, and a static
   * screen lets ProMotion idle at 60 Hz — which is where the touch stream has
   * been pinned all along.
   */
  onTouchActivity?: (active: boolean) => void;
  /**
   * Air mouse only: the y where the drag bar starts, in the surface's
   * coordinates. A finger that lands at or below it holds the left button.
   *
   * Hold-then-drag cannot work here: a still finger is the air mouse's normal
   * grip, so every long movement would turn into a drag. A place on the pad
   * is a trigger that time cannot set off. Its presence also means "air
   * mode", so the UI-thread path is the only one that honours it.
   */
  dragZoneTop?: SharedValue<number>;
}

export function createTrackpadGestures(
  handlers: TrackpadHandlers,
  options: TrackpadGestureOptions = {},
) {
  const dragState: DragState = { value: false };
  const uiThread = options.uiThread === true;
  const onTouchActivity = options.onTouchActivity;
  const dragZoneTop = uiThread ? options.dragZoneTop : undefined;
  // A shared value, not `dragState`: it is written in one worklet and read in
  // another, and only a shared value is certain to be the same object in both.
  const zoneDrag = makeMutable(false);

  // Called back on the JS thread for the parts that cannot run on the UI one:
  // haptics, and the messages that travel on the WebSocket.
  const dragBeginOnJs = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    handlers.onDragBegin?.();
  };
  const dragEndOnJs = () => {
    handlers.onDragEnd?.();
  };

  // Touch activity follows the finger, not one gesture: the pan is cancelled
  // when hold-then-drag wins, and the display link it keeps open is also what
  // samples the gyroscope for the air mouse, so it must stay open for a drag.
  const holdFinger = (gesture: "pan" | "drag", down: boolean) => {
    'worklet';
    const wasDown = isFingerDown();
    setFingerDown(gesture, down);
    const nowDown = isFingerDown();
    if (onTouchActivity && nowDown !== wasDown) runOnJS(onTouchActivity)(nowDown);
  };

  // Single-finger pan: cursor motion. No haptic on swipe.
  const pan = Gesture.Pan().minPointers(1).maxPointers(1).minDistance(PAN_MIN_DISTANCE);
  if (uiThread) {
    pan
      .onBegin((event) => {
        'worklet';
        holdFinger("pan", true);
        if (dragZoneTop && event.y >= dragZoneTop.value) {
          zoneDrag.value = true;
          startPointerGesture();
          runOnJS(dragBeginOnJs)();
        }
      })
      .onFinalize(() => {
        'worklet';
        holdFinger("pan", false);
        if (zoneDrag.value) {
          zoneDrag.value = false;
          runOnJS(dragEndOnJs)();
        }
      })
      .onChange((event) => {
        'worklet';
        // In air mode the finger is only the clutch; the gyroscope moves the
        // cursor, and two sources would fight.
        if (!isAirMouse()) accumulatePointer(event.changeX, event.changeY);
      })
      .onEnd(() => {
        'worklet';
        endPointerGesture();
      });
  } else {
    pan
      .onBegin(() => {
        onTouchActivity?.(true);
      })
      .onFinalize(() => {
        onTouchActivity?.(false);
      })
      .onChange((event) => {
        handlers.onMove?.(event.changeX, event.changeY);
      })
      .onEnd(() => {
        handlers.onMoveEnd?.();
      })
      .runOnJS(true);
  }

  // Long-press to arm a drag (e.g. text selection on macOS). When the user
  // holds the finger reasonably still for 450 ms, this gesture wins the race
  // ahead of `pan`. From that point on `onChange` keeps streaming motion,
  // which the Mac interprets as drag motion since the left button is now down.
  //
  // If the user instead slow-swipes for 450 ms (movement that's too small to
  // trigger `pan` immediately), this gesture also wins — but the `onStart`
  // distance check below means we treat it as a regular pan: no haptic, no
  // drag-begin. Either way `onEnd` releases the drag cleanly if it was armed.
  const dragPan = Gesture.Pan().minPointers(1).maxPointers(1).activateAfterLongPress(450);
  if (uiThread) {
    dragPan
      .onBegin(() => {
        'worklet';
        holdFinger("drag", true);
      })
      .onFinalize(() => {
        'worklet';
        holdFinger("drag", false);
      })
      .onStart((event) => {
        'worklet';
        const traveled = Math.hypot(event.translationX, event.translationY);
        if (traveled <= DRAG_TRAVEL_TOLERANCE) {
          dragState.value = true;
          startPointerGesture();
          runOnJS(dragBeginOnJs)();
        }
      })
      // Drag motion and pan motion are the same frames on the wire; the Mac
      // knows the button is down. In air mode the gyroscope moves the drag.
      .onChange((event) => {
        'worklet';
        if (!isAirMouse()) accumulatePointer(event.changeX, event.changeY);
      })
      .onEnd(() => {
        'worklet';
        endPointerGesture();
        if (dragState.value) {
          dragState.value = false;
          runOnJS(dragEndOnJs)();
        }
      });
  } else {
    dragPan
      .onStart((event) => {
        const traveled = Math.hypot(event.translationX, event.translationY);
        if (traveled <= DRAG_TRAVEL_TOLERANCE) {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          handlers.onDragBegin?.();
          dragState.value = true;
        }
      })
      .onChange((event) => {
        if (dragState.value) {
          handlers.onDragMove?.(event.changeX, event.changeY);
        } else {
          // The long-press fired but the finger had already moved past the
          // tolerance, so we treat it as a continuation of regular panning.
          handlers.onMove?.(event.changeX, event.changeY);
        }
      })
      .onEnd(() => {
        if (dragState.value) {
          handlers.onDragEnd?.();
          dragState.value = false;
        } else {
          handlers.onMoveEnd?.();
        }
      })
      .runOnJS(true);
  }

  const scrollPan = Gesture.Pan()
    .minPointers(2)
    .maxPointers(2)
    .minDistance(10)
    .onStart(() => {
      handlers.onScrollBegin?.();
    })
    .onChange((event) => {
      handlers.onScrollChange?.(event.changeX, event.changeY);
    })
    .onEnd(() => {
      handlers.onScrollEnd?.();
    })
    .runOnJS(true);

  const twoFingerDoubleTap = Gesture.Tap()
    .numberOfTaps(2)
    // IOS's built-in two-finger tap for right-click is actually a three-finger
    .minPointers(Platform.OS === "ios" ? 2 : 3)
    .maxDuration(300)
    .maxDistance(15)
    .onStart(() => {
      void Haptics.selectionAsync();
      handlers.onRightClick?.();
    })
    .runOnJS(true);

  const tap = Gesture.Tap()
    .numberOfTaps(1)
    .maxDuration(250)
    .maxDistance(8)
    .onStart((event) => {
      // The drag bar already pressed and released the button for this touch.
      if (dragZoneTop && event.y >= dragZoneTop.value) return;
      void Haptics.selectionAsync();
      handlers.onTap?.();
    })
    .runOnJS(true);

  // Three-finger swipe — left/right to switch spaces, up to invoke Mission
  // Control. Same conventions as the macOS trackpad. We fire once per
  // swipe gesture (tracked via `swipeFired`) so a single sweep doesn't
  // step through multiple spaces.
  const swipeState = { fired: false };

  const threeFingerSwipe = Gesture.Pan()
    .minPointers(3)
    .maxPointers(3)
    .onChange((event) => {
      if (swipeState.fired) return;
      const ax = Math.abs(event.translationX);
      const ay = Math.abs(event.translationY);
      if (ax > SWIPE_THRESHOLD_X && ax > ay) {
        // macOS convention: fingers sliding LEFT advance to the next
        // (right-hand) space, fingers sliding RIGHT go back to the
        // previous one — the on-screen desktops follow the fingers.
        void Haptics.selectionAsync();
        handlers.onSpaceSwipe?.(event.translationX > 0 ? "left" : "right");
        swipeState.fired = true;
      } else if (event.translationY < -SWIPE_THRESHOLD_Y && ay > ax) {
        void Haptics.selectionAsync();
        handlers.onMissionControl?.();
        swipeState.fired = true;
      }
    })
    .onEnd(() => {
      swipeState.fired = false;
    })
    .onFinalize(() => {
      swipeState.fired = false;
    })
    .runOnJS(true);

  if (dragZoneTop) {
    return Gesture.Race(twoFingerDoubleTap, tap, threeFingerSwipe, scrollPan, pan);
  }
  return Gesture.Race(
    twoFingerDoubleTap,
    tap,
    threeFingerSwipe,
    scrollPan,
    dragPan,
    pan,
  );
}

// ── Default wire-protocol handlers ──────────────────────────────────────────
// These send the events to the connected Mac. Used by the production
// TrackpadSurface; the onboarding lesson supplies its own handlers instead.

// The uplink hands frames back here when the datagram path is not carrying
// them, which is also how the fallback in `net/udp` stays in charge.
setStreamSender(sendPointerFrame);

// Pointer frames are accumulated and sent by `uplink`, which runs on the UI
// thread when the surface asks for it. The functions below are the JS-side
// pieces that cannot go there: the messages that travel on the WebSocket.

/**
 * Puts the cursor's current position on the WebSocket before a message that
 * acts on it — a click, a drag boundary, a scroll.
 *
 * Ordering only holds within one transport, so a click on the stream can
 * overtake the datagram that positioned the cursor. The sync frame is
 * cumulative and carries a fresh sequence number, so the Mac applies the
 * difference: the movement if the datagram never arrived, nothing if it did.
 */
function sendSyncFrame() {
  const frame = takeSyncFrame();
  if (!frame) return;
  sendMessage({ v: PROTOCOL_VERSION, t: "p.move", ...frame });
}

function sendDragBegin() {
  sendSyncFrame();
  sendMessage({ v: PROTOCOL_VERSION, t: "p.drag", phase: "begin" });
}

function sendDragEnd() {
  sendSyncFrame();
  sendMessage({ v: PROTOCOL_VERSION, t: "p.drag", phase: "end" });
}

function sendClick(button: "left" | "right") {
  sendSyncFrame();
  sendMessage({ v: PROTOCOL_VERSION, t: "p.click", button, phase: "tap" });
}

let pendingScrollDx = 0;
let pendingScrollDy = 0;
let scrollRaf: number | null = null;

function flushScrollChange() {
  scrollRaf = null;
  if (pendingScrollDx === 0 && pendingScrollDy === 0) return;
  sendMessage({
    v: PROTOCOL_VERSION,
    t: "s.wheel",
    dx: pendingScrollDx,
    dy: pendingScrollDy,
    phase: "change",
  });
  pendingScrollDx = 0;
  pendingScrollDy = 0;
}

function accumulateScroll(dx: number, dy: number) {
  const factor = useNaturalScrollRef.current ? 1 : -1;
  pendingScrollDx += dx * factor;
  pendingScrollDy += dy * factor;
  if (scrollRaf == null) {
    scrollRaf = requestAnimationFrame(flushScrollChange);
  }
}

export function createDefaultTrackpadHandlers(): TrackpadHandlers {
  return {
    onMove: accumulatePointer,
    onMoveEnd: endPointerGesture,
    onTap: () => sendClick("left"),
    onRightClick: () => sendClick("right"),
    onDragBegin: () => {
      startPointerGesture();
      sendDragBegin();
    },
    onDragMove: accumulatePointer,
    onDragEnd: () => {
      endPointerGesture();
      sendDragEnd();
    },
    onScrollBegin: () => {
      sendSyncFrame();
      sendMessage({
        v: PROTOCOL_VERSION,
        t: "s.wheel",
        dx: 0,
        dy: 0,
        phase: "begin",
      });
    },
    onScrollChange: accumulateScroll,
    onScrollEnd: () => {
      flushScrollChange();
      sendMessage({
        v: PROTOCOL_VERSION,
        t: "s.wheel",
        dx: 0,
        dy: 0,
        phase: "end",
      });
    },
    onSpaceSwipe: (dir) => {
      sendMessage({ v: PROTOCOL_VERSION, t: "g.space", dir });
    },
    onMissionControl: () => {
      sendMessage({ v: PROTOCOL_VERSION, t: "g.mission" });
    },
  };
}
