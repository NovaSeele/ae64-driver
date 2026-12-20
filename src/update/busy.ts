// Shared busy check for every reload and desktop install (DESIGN DUP §5): both appSettings.ts and the
// update store read this one function and map its kind to their own user-facing texts.
import { useCalibrationStore } from '../stores/calibration';
import { useDeviceStore } from '../stores/device';
import { useFirmwareStore } from '../stores/firmware';
import { useGamepadStore } from '../stores/gamepad';
import { useMkbwStore } from '../stores/mkbw';
import { useSettingsStore } from '../stores/settings';

export type BusyKind = 'firmware' | 'calibration' | 'write';

/**
 * Why the page must not reload or exit now, or null; read fresh every time (`device.calibrationLocked()` is not reactive).
 * Writes through sync are waited for by `sync.flush()`; these go straight to the keyboard and `sync.flush()` does not
 * see them: a polling-rate change (and the USB restart after it), a config restore, gamepad writes and its USB restart,
 * a profile switch, and on other keyboards every MKB-W backup read, write batch and restore (DESIGN MKB v6.48f F2).
 * Also covers firmware sessions, calibration, and post-firmware switch restores.
 */
export function keyboardBusyKind(): BusyKind | null {
  const device = useDeviceStore();
  const firmware = useFirmwareStore();
  const calibration = useCalibrationStore();
  const settings = useSettingsStore();
  const gamepad = useGamepadStore();
  const mkbw = useMkbwStore();

  if (firmware.active) return 'firmware';
  if (calibration.phase !== 'idle' || calibration.stopFailed || device.staleCalibration || device.calibrationLocked()) {
    return 'calibration';
  }
  if (
    device.exclusiveActive
    || settings.pollingState === 'applying'
    || settings.pollingState === 'reconnecting'
    || gamepad.usbBusy
    || mkbw.restoreRunning
    || firmware.axRestoring
  ) {
    return 'write';
  }
  return null;
}
