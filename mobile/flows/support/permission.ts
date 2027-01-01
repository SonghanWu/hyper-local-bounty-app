/**
 * The system's permission question. It pauses an Android app (AppStateModule.kt
 * onHostPause says 'background'); an iPhone app turns 'inactive'. The app is active
 * again before it hears the answer. A second request waits for the first.
 */
import type { DeviceState } from './device';

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
/** Per phone: each has its own queue of questions. */
const queues = new WeakMap<DeviceState, Promise<unknown>>();

export function askPermission(device: DeviceState, which: 'notifications' | 'location') {
  const mine = (queues.get(device) ?? Promise.resolve()).then(async () => {
    const allowed = `${which}Allowed` as const;
    const asked = `${which}Asked` as const;
    const isOpen = !device[allowed] && (device[asked] === 'never' || device[asked] === 'once');
    // Android starts its permission activity even when there is nothing to ask
    if (!isOpen && device.os === 'ios') return;
    await tick();
    device.appState(device.os === 'ios' ? 'inactive' : 'background');
    if (isOpen) {
      device.questions.push(which);
      const yes = await new Promise<boolean>((answer) =>
        device.dialogs.push({
          title: `Allow PinGig ${which}?`,
          buttons: [
            { text: "Don't allow", onPress: () => answer(false) },
            { text: 'Allow', onPress: () => answer(true) },
          ],
        }),
      );
      if (yes) device[allowed] = true;
      else device[asked] = device.os === 'android' && device[asked] === 'never' ? 'once' : 'blocked';
    }
    await tick();
    device.appState('active');
  });
  queues.set(device, mine);
  return mine;
}
