// The devices of the panel and of the agent: what adb and the SDK report, plus the TinyDroid of this computer.
import type { Platform } from '../platform/contract.js';
import { createAndroid, type AndroidDevice } from './android.js';
import { ensureExpoGo } from './expo-go.js';
import { createTinyDroid, TINYDROID_ID, TINYDROID_SERIAL } from './tinydroid.js';

type Progress = (text: string) => void;

/** Devices without a Play Store that StasiunAI may operate. A phone of the user is never one of them. */
export const isVirtual = (device: AndroidDevice) => device.emulator || device.id === TINYDROID_ID;

export function createAndroidTargets(platform: Platform) {
  const android = createAndroid(platform);
  const tiny = createTinyDroid(platform);
  const adb = (...args: string[]) => android.command(args);

  async function scan() {
    const [found, state] = await Promise.all([android.scan(), tiny.status()]);
    let device = found.devices.find(item => item.id === TINYDROID_ID);
    // adb forgets network devices when it restarts, and keeps showing a stopped one as offline.
    if (state === 'running' && device?.status !== 'Tersambung') await adb('connect', TINYDROID_SERIAL).catch(() => '');
    if (state !== 'running' || !device) {
      device = { id: TINYDROID_ID, name: 'TinyDroid', serial: '', emulator: false, version: '', status: state === 'running' ? 'Memulai' : 'Mati' };
    }
    return { ...found, devices: [...found.devices.filter(item => item.id !== TINYDROID_ID), device], tiny: state };
  }

  async function startTiny(progress: Progress) {
    await adb('version');
    await tiny.start(adb, progress);
  }

  /** Installs Expo Go on an emulator or TinyDroid when it is missing. A phone gets it from the Play Store. */
  async function openExpo(device: AndroidDevice, port: number, folder: string, progress: Progress) {
    if (isVirtual(device)) await ensureExpoGo(platform, android.command, device.serial, folder, progress);
    await android.openExpo(device.serial, port);
  }

  return { ...android, scan, startTiny, stopTiny: () => tiny.stop(adb), openExpo };
}

export type AndroidTargets = ReturnType<typeof createAndroidTargets>;
