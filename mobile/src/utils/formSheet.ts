import { Platform } from 'react-native';

/** onDismiss is iOS only and could fail to come; no sheet takes longer than this to slide away. */
const SLIDE_MS = 1000;

let isOpen = false;
let gone = Promise.resolve();
let nowGone = () => {};

/**
 * iOS shows one sheet at a time: whatever is presented over a form gets the form
 * stuck, and it won't open again until the app is restarted.
 */
export const formSheet = {
  opened() {
    isOpen = true;
  },
  closed() {
    if (!isOpen) return;
    isOpen = false;
    if (Platform.OS !== 'ios') return;
    gone = new Promise((resolve) => {
      const timer = setTimeout(resolve, SLIDE_MS);
      nowGone = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  },
  dismissed() {
    nowGone();
  },
  /** Waits for a closing form. True if there is one that stays. */
  async isInTheWay(): Promise<boolean> {
    if (!isOpen) await gone;
    return isOpen;
  },
};
