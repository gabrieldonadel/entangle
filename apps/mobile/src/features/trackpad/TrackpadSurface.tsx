import { useCallback, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import {
  SensorType,
  useAnimatedSensor,
  useFrameCallback,
  useSharedValue,
} from 'react-native-reanimated';
import type { SharedValue, Value3D } from 'react-native-reanimated';

import { useDiag } from '@/state/diag';
import { useSettings } from '@/state/settings';

import {
  createDefaultTrackpadHandlers,
  createTrackpadGestures,
  DRAG_ZONE_HEIGHT,
} from './gestures';
import { accumulateAirSample } from './uplink';

export type LocalGestureEvent =
  | { type: 'move'; dx: number; dy: number }
  | { type: 'scroll'; dx: number; dy: number }
  | { type: 'tap' }
  | { type: 'rightClick' };

export interface TrackpadSurfaceProps {
  /**
   * Demo-mode tap-through. When provided, gesture events are forwarded
   * here in addition to the wire protocol — used by the demo trackpad
   * screen to animate a local virtual cursor on the Mini Mac preview.
   * The wire calls remain in place but no-op when the socket is closed.
   */
  onLocalGesture?: (event: LocalGestureEvent) => void;
}

/** Keeps the display awake for a moment after the finger lifts, so a flurry
 *  of short swipes does not ramp the panel up and down between each one. */
const REFRESH_IDLE_MS = 1000;

export function TrackpadSurface({ onLocalGesture }: TrackpadSurfaceProps = {}) {
  const airMouse = useSettings((s) => s.airMouse);
  const uiThreadPointer = useDiag((s) => s.uiThreadPointer);
  // Only the UI-thread gestures hand the cursor to the gyroscope, and the demo
  // never takes that path.
  if (airMouse && uiThreadPointer && !onLocalGesture) return <AirMouseSurface />;
  return <Surface onLocalGesture={onLocalGesture} />;
}

/**
 * Owns the gyroscope. `useAnimatedSensor` starts the sensor when it mounts and
 * has no switch to pause it, so the setting decides whether this mounts at all.
 */
function AirMouseSurface() {
  // Adjusted so pitch follows the screen's horizontal edge when the landscape
  // trackpad rotates the UI. Yaw turns about the screen's normal either way.
  const gyro = useAnimatedSensor(SensorType.GYROSCOPE, { adjustToInterfaceOrientation: true });
  return <Surface gyro={gyro.sensor} gyroAvailable={gyro.isAvailable} />;
}

function Surface({
  onLocalGesture,
  gyro,
  gyroAvailable,
}: TrackpadSurfaceProps & { gyro?: SharedValue<Value3D>; gyroAvailable?: boolean }) {
  const uiThreadPointer = useDiag((s) => s.uiThreadPointer);
  const highRefresh = useDiag((s) => s.highRefresh);

  // Holds the display link open while a finger is down. Worklets runs its link
  // at CAFrameRateRange(60, 120, 120) on a ProMotion screen and steps down when
  // callbacks get expensive — this one costs next to nothing, so the panel
  // stays at its maximum, and iOS delivers touches in step with the panel.
  // In air mode it also samples the gyroscope: the uplink integrates a rate
  // over time, and the frame interval is the time.
  const frameCallback = useFrameCallback((frameInfo) => {
    'worklet';
    if (gyro == null) return;
    const { x, z } = gyro.value;
    accumulateAirSample(x, z, frameInfo.timeSincePreviousFrame ?? 0);
  }, false);

  // Where the drag bar starts. Off the bottom until the surface is measured,
  // so a touch before layout is never taken for a drag.
  const dragZoneTop = useSharedValue(Number.MAX_SAFE_INTEGER);

  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setTouchActive = useCallback(
    (active: boolean) => {
      if (idleTimer.current) {
        clearTimeout(idleTimer.current);
        idleTimer.current = null;
      }
      if (active) {
        // Air mode needs the callback whatever the refresh switch says.
        if ((highRefresh || gyro != null) && !frameCallback.isActive) frameCallback.setActive(true);
        return;
      }
      idleTimer.current = setTimeout(() => {
        idleTimer.current = null;
        if (frameCallback.isActive) frameCallback.setActive(false);
      }, REFRESH_IDLE_MS);
    },
    [frameCallback, highRefresh, gyro],
  );

  // Turning the switch off mid-session should let the display settle back
  // down rather than wait for the next gesture.
  useEffect(() => {
    if (!highRefresh && gyro == null && frameCallback.isActive) frameCallback.setActive(false);
  }, [highRefresh, gyro, frameCallback]);

  useEffect(() => {
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
      if (frameCallback.isActive) frameCallback.setActive(false);
    };
  }, [frameCallback]);

  const gesture = useMemo(() => {
    const defaults = createDefaultTrackpadHandlers();
    // Demo mode needs a JavaScript callback per event to animate its own
    // cursor, so it keeps the JS path; the real trackpad does not.
    if (!onLocalGesture) {
      return createTrackpadGestures(defaults, {
        uiThread: uiThreadPointer,
        onTouchActivity: setTouchActive,
        dragZoneTop: gyro != null ? dragZoneTop : undefined,
      });
    }
    return createTrackpadGestures({
      ...defaults,
      onMove: (dx, dy) => {
        defaults.onMove?.(dx, dy);
        onLocalGesture({ type: 'move', dx, dy });
      },
      onDragMove: (dx, dy) => {
        defaults.onDragMove?.(dx, dy);
        onLocalGesture({ type: 'move', dx, dy });
      },
      onScrollChange: (dx, dy) => {
        defaults.onScrollChange?.(dx, dy);
        onLocalGesture({ type: 'scroll', dx, dy });
      },
      onTap: () => {
        defaults.onTap?.();
        onLocalGesture({ type: 'tap' });
      },
      onRightClick: () => {
        defaults.onRightClick?.();
        onLocalGesture({ type: 'rightClick' });
      },
    });
  }, [onLocalGesture, uiThreadPointer, setTouchActive, gyro, dragZoneTop]);

  return (
    <GestureDetector gesture={gesture}>
      <View
        style={styles.surface}
        onLayout={(e) => {
          dragZoneTop.set(e.nativeEvent.layout.height - DRAG_ZONE_HEIGHT);
        }}>
        {gyro != null && gyroAvailable ? (
          <View style={styles.dragZone} pointerEvents="none">
            <Text style={styles.dragZoneLabel}>Hold here to drag</Text>
          </View>
        ) : null}
        <Text style={[styles.hint, gyro != null && styles.hintAboveDragZone]}>
          {gyro == null
            ? 'Drag · Tap · Double 2-finger tap = right-click · 2-finger drag = scroll · Hold then drag'
            : gyroAvailable
              ? 'Hold and move the phone · Tap · Double 2-finger tap = right-click · 2-finger drag = scroll'
              : 'No gyroscope on this device · Turn off Air mouse in Settings'}
        </Text>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  surface: {
    flex: 1,
    borderRadius: 16,
    backgroundColor: '#1c1c1e',
    justifyContent: 'flex-end',
    padding: 20,
  },
  dragZone: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: DRAG_ZONE_HEIGHT,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    backgroundColor: '#2c2c2e',
    alignItems: 'center',
    justifyContent: 'center',
  },
  dragZoneLabel: {
    color: '#8e8e93',
    fontSize: 13,
  },
  hintAboveDragZone: {
    marginBottom: DRAG_ZONE_HEIGHT,
  },
  hint: {
    color: '#3a3a3c',
    fontSize: 12,
    textAlign: 'center',
  },
});
