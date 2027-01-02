import React from 'react';
import { Dimensions,
  ActionSheetIOS,
  Alert,
  AppState,
  DeviceEventEmitter,
  Linking,
  type AppStateStatus,
  Share,
} from 'react-native';
import type { ReactTestInstance } from 'react-test-renderer';
import { fireEvent, render, type RenderResult } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import App from '../../App';
import api from '../../src/services/api';
import { interruptedEdits, newGigWords } from '../../src/services/interrupted-edits';
import locationService, { forgetAccuracyAnswer } from '../../src/services/location.service';
import geofencingService from '../../src/services/geofencing.service';
import websocketService from '../../src/services/websocket.service';
import { alertsWaiting, forgetAlerts } from '../../src/utils/alerts';
import { resetDrafts } from '../../src/services/chat-drafts';
import { loginChanged } from '../../src/services/login';
import notificationService from '../../src/services/notification.service';
import { confirming } from '../../src/services/payments';
import type { Dialog } from './device';
import { device } from './device-state';
import { stripeEvent } from './backend';

/** React's own. */
const scheduler = require('scheduler');

const PATIENCE_MS = Number(process.env.PATIENCE_MS || 10_000);
const WEBHOOK_DELAY_MS = 150;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Match = string | RegExp;
const matches = (text: unknown, wanted: Match) =>
  typeof text === 'string' && (typeof wanted === 'string' ? text === wanted : wanted.test(text));

/** All text inside a node, as a person would read it. */
function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(textOf).join('');
}

const styleOf = (node: ReactTestInstance) =>
  Object.assign({}, ...[node.props.style].flat(Infinity).filter(Boolean));

const isA = (node: ReactTestInstance, view: string) => (node.type as string) === view;
const isHost = (node: ReactTestInstance) => typeof node.type === 'string';

/** An error while drawing a screen closes a real app, so remember what it was. */
class CrashReporter extends React.Component<React.PropsWithChildren<{ onCrash: (e: Error) => void }>> {
  state = { crashed: false };
  static getDerivedStateFromError = () => ({ crashed: true });
  componentDidCatch(error: Error) {
    this.props.onCrash(error);
  }
  render() {
    return this.state.crashed ? null : this.props.children;
  }
}

/** For failures: when the live connection came and went. */
const connections: string[] = [];
for (const event of ['connect', 'disconnect']) {
  websocketService.on(event, () => connections.push(`, ${event} ${new Date().toISOString().slice(14, 23)}`));
}

/** How much later every answer comes, on average. */
const LATE_MS = Number(process.env.FLOW_LATE_MS ?? 0);

/** React draws in slices, so on a busy machine a screen can be half drawn when the time is up. Not for ever: some never stop moving. */
const drawn = () =>
  Promise.race([
    new Promise<void>((done) => void scheduler.unstable_scheduleCallback(scheduler.unstable_IdlePriority, () => done())),
    sleep(500),
  ]);

/**
 * One phone in someone's hand. It can only do what a person can: read what is
 * on the front screen, tap it, type, answer dialogs and go back. Tapping
 * something hidden, disabled or behind a dialog fails, as it would for them.
 */
export class Phone {
  readonly device = device;
  private view?: RenderResult;
  private crash?: Error;
  private readonly measured = new WeakSet();
  private readonly appStateListeners = new Set<(state: AppStateStatus) => void>();

  constructor(readonly owner: string) {
    // On Android the real Alert runs, down to the native dialog (see device.tsx)
    const realAlert = Alert.alert;
    jest.spyOn(Alert, 'alert').mockImplementation((title, message, buttons, options) => {
      if (device.os === 'android') {
        (globalThis as any).showingOn = device;
        return realAlert.call(Alert, title, message, buttons, options);
      }
      // An iPhone has no window to put it in (RCTAlertController.mm), and says nothing
      if (AppState.currentState === 'background') return;
      device.dialogs.push({ title, message, buttons: buttons?.length ? buttons : [{ text: 'OK' }] });
    });
    jest.spyOn(Linking, 'openSettings').mockImplementation(async () => {
      device.openedLinks.push('settings:');
    });
    jest
      .spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
      .mockImplementation(({ title, message, options }, onChoice) => {
        const buttons = options.map((text, i) => ({ text, onPress: () => onChoice(i) }));
        device.dialogs.push({ title: title ?? '', message, buttons });
      });
    jest.spyOn(Linking, 'openURL').mockImplementation(async (url) => {
      // As IntentModule.kt and RCTLinkingManager.mm word it
      if (device.noBrowser) {
        throw new Error(
          device.os === 'android'
            ? `Could not open URL '${url}': No Activity found to handle Intent`
            : `Unable to open URL: ${url}`,
        );
      }
      device.openedLinks.push(url);
      return true;
    });
    jest.spyOn(Share, 'share').mockImplementation(async (content) => {
      device.shared.push((content as { message: string }).message);
      return { action: 'sharedAction' } as any;
    });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
      if (type === 'change') this.appStateListeners.add(listener as any);
      return { remove: () => this.appStateListeners.delete(listener as any) } as any;
    });
    device.appState = (state) => this.appStateListeners.forEach((listener) => listener(state));
    // React Native's own Jest setup makes this one deaf
    const linkListeners = new Set<(event: { url: string }) => void>();
    jest.spyOn(Linking, 'addEventListener').mockImplementation((_, listener) => {
      linkListeners.add(listener as any);
      return { remove: () => linkListeners.delete(listener as any) } as any;
    });
    device.openedWith = (url) => linkListeners.forEach((listener) => listener({ url }));
    // Stripe's webhook names the gig, but its sheet only gets a client secret
    const gigFor = new Map<string, string>();
    api.interceptors.response.use((response) => {
      const gig = response.config.url?.match(/^\/payments\/orders\/(.+)\/payment-sheet$/)?.[1];
      if (gig) gigFor.set(response.data.paymentIntentClientSecret, gig);
      return response;
    });
    // FLOW_LATE_MS=300 finds tests that only pass because the server is on the same machine
    if (LATE_MS) {
      const wait = () => sleep(LATE_MS * (0.5 + Math.random()));
      api.interceptors.response.use(
        (response) => wait().then(() => response),
        (error) => wait().then(() => Promise.reject(error)),
      );
    }
    device.onPaid = (secret) => {
      const orderId = gigFor.get(secret);
      device.lastPayment = secret.replace('_secret_fake', '');
      // It usually arrives just after the sheet has closed
      const event = { id: device.lastPayment, latest_charge: `ch_${orderId}`, metadata: { orderId } };
      setTimeout(() => stripeEvent('payment_intent.succeeded', event), WEBHOOK_DELAY_MS);
    };
  }

  async openApp() {
    AppState.currentState = 'active';
    const { window, screen } = { window: Dimensions.get('window'), screen: Dimensions.get('screen') };
    Dimensions.set({ window: { ...window, fontScale: device.fontScale }, screen: { ...screen, fontScale: device.fontScale } });
    this.view = render(
      <CrashReporter onCrash={(error) => (this.crash = error)}>
        <App />
      </CrashReporter>,
    );
    await this.settle();
  }

  /** Over to the browser or another app, and back again. */
  async leaveAndReturn() {
    await this.goTo('background');
    await this.goTo('active');
  }

  /** Leave the app for a while ('background'), or come back to it ('active'). */
  async goTo(state: 'background' | 'active') {
    AppState.currentState = state;
    this.appStateListeners.forEach((listener) => listener(state));
    await this.settle();
  }

  /** Swipe the app away. The saved login stays, as on a real phone. */
  async closeApp() {
    this.view?.unmount();
    this.view = undefined;
    // What the app only kept in memory is gone
    Object.assign(locationService, {
      latest: null,
      pendingFix: null,
      lastUpdateTime: 0,
      isTracking: false,
      watchSubscription: null,
      switchedOff: false,
    });
    forgetAccuracyAnswer();
    geofencingService.stopAllMonitoring();
    resetDrafts();
    interruptedEdits.clear();
    newGigWords.reset();
    // Nothing that was still on its way or waiting for a next try goes on
    loginChanged();
    const pushes = notificationService as any;
    clearTimeout(pushes.retry);
    pushes.stopWaiting();
    Object.assign(pushes, { registered: false, question: undefined, expoPushToken: null, toForget: null, talking: Promise.resolve() });
    confirming.clear();
    device.watchers.clear();
    device.lastTap = null;
    device.dialogs.length = device.unreported.length = 0;
    forgetAlerts();
    device.modalOnScreen = device.modalStuck = false;
    // Jest can't stop a request: what its late answer still does here died with the app
    await sleep(50 + 1.5 * LATE_MS);
    device.dialogs.length = device.unreported.length = 0;
    forgetAlerts();
  }

  /**
   * Android destroys the activity but keeps the process, as after a change of
   * the text size: the screens start over (ReactActivityDelegate.onDestroy),
   * while the JavaScript modules and native modules stay as they were.
   */
  async restartActivity() {
    if (device.os !== 'android') throw new Error('Only Android restarts an activity');
    this.view?.unmount();
    this.view = undefined;
    device.dialogs.length = device.unreported.length = 0;
    await sleep(50);
    await this.openApp();
  }

  /**
   * The keyboard comes up. Edge-to-edge (forced on Android since this SDK), the
   * window keeps its size, so only the app can move things out of the way. True
   * if the screen on top did.
   */
  async openKeyboard() {
    const screens = this.stackScreens();
    const avoiding = (screens[screens.length - 1] ?? this.view!.UNSAFE_root).findAll(
      (n) => !isHost(n) && (n.type as { name?: string }).name === 'KeyboardAvoidingView',
    );
    if (!avoiding.length) throw new Error(`${this.owner}: nothing here avoids the keyboard`);
    const box = () => avoiding[0].find(isHost);
    const layout = { x: 0, y: 0, width: 390, height: 760 };
    box().props.onLayout?.({ persist: () => undefined, nativeEvent: { layout } });
    await this.settle();
    const before = JSON.stringify(styleOf(box()));
    const keyboard = { screenX: 0, screenY: 500, width: 390, height: 340 };
    DeviceEventEmitter.emit('keyboardDidShow', { duration: 0, easing: 'keyboard', endCoordinates: keyboard });
    await sleep(80);
    await this.settle();
    const made = JSON.stringify(styleOf(box())) !== before;
    DeviceEventEmitter.emit('keyboardDidHide', { duration: 0, easing: 'keyboard', endCoordinates: keyboard });
    return made;
  }

  /**
   * Delete the app and install it again. An iPhone keeps the Keychain, and so the
   * login. Android removes expo-secure-store's file and key with the app.
   */
  async reinstallApp() {
    await this.closeApp();
    if (device.os === 'android') device.keychain.clear();
    await AsyncStorage.clear();
    await this.openApp();
  }

  /** As left behind by the versions before they marked a finished installation. */
  async forgetInstallMark() {
    await AsyncStorage.removeItem('installed');
  }

  // ── Looking ──────────────────────────────────────────────────────────

  /** Wait until this text is on the front screen (or in a dialog). */
  async sees(text: Match) {
    await this.until(() => this.reads(text), `to see ${text}`);
  }

  async doesNotSee(text: Match) {
    await this.until(() => !this.reads(text), `not to see ${text}`);
  }

  /** The gig form is saved and closed. Its button says nothing while it is still saving. */
  async savedChanges() {
    const isSaving = () => this.nodes().some((node) => node.props.accessibilityState?.busy);
    await this.until(() => !isSaving() && !this.reads('Save changes'), 'the changes to be saved');
  }

  /** Is this text on the front screen right now? */
  reads(text: Match) {
    return this.lines().some((line) => matches(line, text));
  }

  /** Is there a button with this label right now? */
  hasButton(label: Match) {
    return this.pressables(label).length > 0;
  }

  /** The labels of everything that can be tapped right now. */
  buttons(): string[] {
    if (this.isCovered()) return [];
    return this.pressables(/./)
      .filter((node) => !this.isDisabled(node))
      .map((node) => node.props.accessibilityLabel ?? textOf(node));
  }

  canGoBack() {
    return !device.dialogs.length && !device.modalOnScreen && this.stackScreens().length > 1;
  }

  /** How many pages lie on top of each other. */
  depth(): number {
    return this.stackScreens().length;
  }

  /** What the server has on record for this person. */
  async myGigs(): Promise<Array<Record<string, any>>> {
    return (await api.get('/orders/my-orders')).data.orders;
  }

  /** Ask the server as this person, to set the scene without an hour of tapping. */
  async call(method: 'get' | 'post' | 'put', url: string, data?: object): Promise<Record<string, any>> {
    return (await api.request({ method, url, data })).data;
  }

  /** Every element on the front screen, as a screen reader would come across them. */
  elements() {
    return this.nodes();
  }

  // ── Doing ────────────────────────────────────────────────────────────

  async tap(label: Match, { times = 1 } = {}) {
    let target: ReactTestInstance | undefined;
    // Seen twice: a button that was enabled this instant isn't listening yet
    let seen = 0;
    await this.until(() => {
      const found = this.isCovered()
        ? []
        : this.pressables(label).filter((node) => !this.isDisabled(node));
      if (found.length > 1) throw new Error(`${this.owner}: ${found.length} buttons say ${label}`);
      target = found[0];
      seen = target ? seen + 1 : 0;
      return seen > 1;
    }, `to tap ${label}`);
    // An impatient person taps again before the app has reacted
    for (let i = 0; i < times; i++) {
      if (!this.isDisabled(target!)) fireEvent.press(target!);
    }
    await this.settle();
  }

  /** Tap one of the buttons() without waiting; it may be gone again, as for a person. */
  async tapNow(label: Match) {
    const isIt = (node: ReactTestInstance) => matches(node.props.accessibilityLabel ?? textOf(node), label);
    const target = [...this.pressables(/./).filter(isIt), ...this.pressables(label)].find((node) => !this.isDisabled(node));
    if (target) fireEvent.press(target);
    await this.settle();
    this.checkForCrash(`after tapping ${label}`);
  }

  /** What a screen reader offers for a message, by its first words. */
  offers(about: string): string[] {
    return this.spoken(about).props.accessibilityActions.map(({ label }: { label: string }) => label);
  }

  async choose(about: string, offer: string) {
    const { props } = this.spoken(about);
    const { name } = props.accessibilityActions.find(({ label }: { label: string }) => label === offer);
    fireEvent(this.spoken(about), 'accessibilityAction', { nativeEvent: { actionName: name } });
    await this.settle();
  }

  private spoken(about: string) {
    return this.nodes().find(({ props }) => props.accessibilityActions && props.accessibilityLabel?.startsWith(about))!;
  }

  /** Do nothing for a moment. */
  async rest() {
    await sleep(80);
    await this.settle();
    this.checkForCrash('while waiting');
  }

  /** Close whatever is open and return to the first tab. */
  async goHome() {
    // News, or the end of a payment, can pop up at any moment on the way
    await this.until(() => {
      if (device.dialogs.length) device.dialogs.length = 0;
      else if (this.hasButton('Close') && !this.hasButton('Nearby')) void this.tapNow('Close');
      else if (this.canGoBack()) void this.goBack();
      else if (this.hasButton('Nearby') && !this.isCovered()) {
        if (this.reads('Gigs near you')) return true;
        fireEvent.press(this.pressables('Nearby')[0]);
      }
      return false;
    }, 'to get back to the first tab');
  }

  /** The keyboard's return key, while typing in this field. Says what the key promised. */
  async pressReturn(label: string): Promise<string | undefined> {
    const field = () => this.nodes().find((n) => isA(n, 'TextInput') && n.props.accessibilityLabel === label);
    await this.until(() => !this.isCovered() && !!field(), `to type in ${label}`);
    const key = field()!.props.returnKeyType;
    fireEvent(field()!, 'submitEditing', { nativeEvent: { text: field()!.props.value } });
    return key;
  }

  async type(label: Match, text: string) {
    const field = () =>
      this.nodes().find(
        (n) =>
          isA(n, 'TextInput') &&
          n.props.editable !== false &&
          (matches(n.props.accessibilityLabel, label) || matches(n.props.placeholder, label)),
      );
    await this.until(() => !this.isCovered() && !!field(), `to type in ${label}`);
    const { value = '', maxLength = Infinity } = field()!.props;
    // RCTTextInputComponentView.mm turns down even a deletion then, and Android hides the rest
    if (value.length > maxLength) throw new Error(`${label} holds more than its ${maxLength} characters, so it can't be edited`);
    let typed = text.slice(0, maxLength);
    // A password on show is ordinary text, which the keyboard starts with a capital (TextInput.js: 'sentences')
    const { secureTextEntry, autoCapitalize } = field()!.props;
    if (secureTextEntry === false && !autoCapitalize && /password/i.test(String(label))) {
      typed = typed.charAt(0).toUpperCase() + typed.slice(1);
    }
    fireEvent.changeText(field()!, typed);
    await this.until(() => field()?.props.value === typed, `to see "${typed}" in ${label}`);
    if (typed !== text.slice(0, maxLength)) throw new Error(`The keyboard turned "${text}" into "${typed}"`);
  }

  /** Paste from another app: the field cuts it to its length before the app sees it. */
  async paste(label: Match, text: string) {
    const field = () =>
      this.nodes().find((n) => isA(n, 'TextInput') && matches(n.props.accessibilityLabel, label));
    await this.until(() => !this.isCovered() && !!field(), `to paste in ${label}`);
    fireEvent.changeText(field()!, text.slice(0, field()!.props.maxLength ?? Infinity));
    await this.settle();
  }

  /** Read the dialog on screen and press one of its buttons. */
  async answer(title: Match, button = 'OK'): Promise<Dialog> {
    let dialog: Dialog | undefined;
    await this.until(() => {
      dialog = device.dialogs[device.dialogs.length - 1];
      return !!dialog && matches(dialog.title, title);
    }, `the dialog ${title}`);
    const choice = dialog!.buttons.find((b) => (b.text ?? 'OK') === button);
    // Android shows three buttons at most, so the app puts the rest behind this one
    const more = dialog!.buttons.find((b) => b.text === 'More…');
    if (!choice && more) {
      device.dialogs.pop();
      more.onPress?.();
      await this.settle();
      return this.answer(title, button);
    }
    if (!choice) {
      throw new Error(`${title} has no ${button}: ${dialog!.buttons.map((b) => b.text).join(', ')}`);
    }
    device.dialogs.pop();
    choice.onPress?.();
    await this.settle();
    return dialog!;
  }

  /** Two that came one after the other: Android shows them in that order, an iPhone the newest on top. */
  async answerBoth(first: string, second: string) {
    const inTurn = device.os === 'android' ? [first, second] : [second, first];
    const read = [await this.answer(inTurn[0]), await this.answer(inTurn[1])];
    return device.os === 'android' ? read : read.reverse();
  }

  /**
   * News that arrives under an open question: an iPhone shows it on top, Android
   * keeps it for after the answer. Returns the news.
   */
  async answerWithNews(news: string, question: Match, button: string) {
    await this.until(() => this.news().some((n) => n.title === news), `the news ${news}`);
    if (device.os === 'android') {
      await this.answer(question, button);
      return this.answer(news);
    }
    let read = await this.answer(news);
    while (device.dialogs[device.dialogs.length - 1]?.title === news) read = await this.answer(news);
    await this.answer(question, button);
    return read;
  }

  /** All they get to read: on Android the later ones follow once the first is answered. */
  news(): Array<{ title: string; message?: string }> {
    return [...device.dialogs, ...alertsWaiting()];
  }

  /** They have read it all. */
  putAway() {
    device.dialogs.length = 0;
    forgetAlerts();
  }

  /** Wait for the next dialog and check whether it is this one. */
  async dialogSays(title: Match) {
    await this.until(() => device.dialogs.length > 0, 'a dialog');
    return matches(device.dialogs[device.dialogs.length - 1].title, title);
  }

  /** The back arrow or the swipe from the edge. The system handles both. */
  async goBack() {
    await this.until(() => this.canGoBack(), 'to go back');
    const screens = this.stackScreens();
    const top = screens[screens.length - 1];
    top.props.onDismissed({ nativeEvent: { dismissCount: 1 } });
    await this.settle();
  }

  /**
   * Android's back button. A dialog takes it first (and only goes away if it is
   * cancelable), then the app's modal, then whatever the app listens with.
   */
  async back() {
    if (device.os !== 'android') throw new Error('Only Android phones have a back button');
    // A sheet that was just closed needs a moment to slide away
    await this.until(() => !device.modalOnScreen || this.hasModal(), 'for the sheet to close');
    const dialog = device.dialogs[device.dialogs.length - 1];
    if (dialog) {
      if (dialog.cancelable) {
        device.dialogs.pop();
        dialog.dismiss?.();
      }
    } else if (device.modalOnScreen) {
      device.closeModal();
    } else {
      DeviceEventEmitter.emit('hardwareBackPress');
    }
    await this.settle();
    this.checkForCrash('after the back button');
  }

  /** What a field holds. */
  typedIn(label: Match): string {
    const field = this.nodes().find((n) => isA(n, 'TextInput') && matches(n.props.accessibilityLabel, label));
    return field?.props.value ?? '';
  }

  /** Which way a switch stands. Android's calls it `on`. */
  isOn(label: string): boolean {
    const { props } = this.nodes().find((n) => n.props.accessibilityLabel === label && n.props.onChange)!;
    return props.value ?? props.on;
  }

  /** Flip a switch. */
  async toggle(label: string) {
    const find = () =>
      this.nodes().find((n) => n.props.accessibilityLabel === label && n.props.onChange);
    await this.until(() => !this.isCovered() && !!find(), `to switch ${label}`);
    const before = this.isOn(label);
    find()!.props.onChange({ nativeEvent: { value: !before } });
    await this.settle();
    // A busy machine needs longer to draw it. It may also have gone back, or away
    for (let i = 0; i < 25 && find() && this.isOn(label) === before; i++) await this.settle();
  }

  /** Go somewhere else with the phone in your pocket. */
  async walkTo(location: { latitude: number; longitude: number }) {
    device.location = { ...location };
    const position = { coords: { ...location, accuracy: 5 }, timestamp: Date.now() };
    device.watchers.forEach((watcher) => watcher(position));
    await this.settle();
  }

  /**
   * Flick through a long list from where it starts and note each line like this,
   * once. A real list only keeps what is near the screen.
   */
  async readThrough(pattern: RegExp): Promise<string[]> {
    const read = new Set<string>();
    const look = () => this.lines().forEach((line) => pattern.test(line) && read.add(line));
    look();
    for (let y = 0; y <= 12_000; y += 350) {
      await this.scrollTo(y);
      look();
    }
    await this.scrollTo(0);
    look();
    return [...read];
  }

  /** Move the list on screen so that this many points are above it. */
  async scrollTo(y: number) {
    const size = { width: 390, height: 700 };
    const list = this.nodes().find((n) => isA(n, 'RCTScrollView') && n.props.onScroll);
    if (!list) throw new Error(`${this.owner} has nothing to scroll here`);
    const contentSize = { width: size.width, height: Math.max(y, 0) + 2 * size.height };
    list.props.onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, ...size } } });
    list.props.onContentSizeChange?.(contentSize.width, contentSize.height);
    list.props.onScroll({
      nativeEvent: { layoutMeasurement: size, contentSize, contentOffset: { x: 0, y } },
      timeStamp: Date.now(),
    });
    await this.settle();
    // Cells are filled in a few at a time
    await sleep(80);
  }

  async pullToRefresh() {
    const control = () =>
      this.nodes().find((n) => n.props.refreshControl || isA(n, 'RCTScrollView'))?.props.refreshControl;
    // Not while the page still loads
    await this.until(() => !!control(), 'to pull to refresh');
    control().props.onRefresh();
    await this.settle();
  }

  // ── How it works ─────────────────────────────────────────────────────

  private stackScreens() {
    return this.view!.UNSAFE_root.findAll(
      (n) => isHost(n) && typeof n.props.onDismissed === 'function',
    );
  }

  /** Every element a person can see: the front screen, or the modal over it. */
  private nodes(): ReactTestInstance[] {
    const screens = this.stackScreens();
    let root = screens[screens.length - 1] ?? this.view!.UNSAFE_root;
    const seen: ReactTestInstance[] = [];
    const walk = (node: ReactTestInstance) => {
      if (isHost(node)) {
        // Tabs that aren't open stay mounted but hidden
        if (node.props.activityState === 0 || styleOf(node).display === 'none') return;
        seen.push(node);
      }
      node.children.forEach((child) => typeof child !== 'string' && walk(child));
    };
    // A modal is drawn over everything, also over a screen opened after it
    const modal = this.view!.UNSAFE_root.findAll((n) => isHost(n) && n.props.testID === 'modal').pop();
    walk((root = modal ?? root));
    return seen;
  }

  /** Everything readable on the front screen, and any dialogs. */
  lines(): string[] {
    const onScreen = this.nodes().flatMap((n) =>
      isA(n, 'Text') ? [textOf(n)] : isA(n, 'TextInput') && n.props.value ? [n.props.value] : [],
    );
    return [...onScreen, ...device.dialogs.flatMap((d) => [d.title, d.message ?? ''])];
  }

  private pressables(label: Match) {
    return this.nodes().filter(
      (n) =>
        n.props.accessible !== false &&
        typeof n.props.onClick === 'function' &&
        !isA(n, 'TextInput') &&
        (matches(n.props.accessibilityLabel, label) ||
          n.findAll((t) => isA(t, 'Text')).some((t) => matches(textOf(t), label))),
    );
  }

  private hasModal() {
    return this.nodes().some((n) => n.props.testID === 'modal');
  }

  /** A dialog is open, or a modal is still sliding away: nothing below takes taps. */
  private isCovered() {
    return device.dialogs.length > 0 || (device.modalOnScreen && !this.hasModal());
  }

  private isDisabled(node: ReactTestInstance) {
    return !!(node.props.accessibilityState?.disabled || node.props['aria-disabled']);
  }

  /** Let finished requests, sockets and animations reach the screen. */
  private async settle() {
    await sleep(20);
    await drawn();
    // A test that empties the dialogs has dismissed them, which Android reports
    for (const dialog of device.unreported.splice(0)) {
      if (device.dialogs.includes(dialog)) device.unreported.push(dialog);
      else dialog.dismiss!();
    }
    if (!this.view || this.crash) return;
    // The chat stays empty until the system tells it how big it is
    for (const { props, children } of this.nodes()) {
      if (!props.onLayout || children.length || this.measured.has(props.onLayout)) continue;
      this.measured.add(props.onLayout);
      props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 700 } } });
    }
  }

  private checkForCrash(when: string) {
    if (this.crash) throw new Error(`The app crashed for ${this.owner} ${when}: ${this.crash.stack}`);
  }

  /** Live news only pops up with this; without it the screen catches up quietly. */
  async isLive() {
    await this.until(() => websocketService.getConnectionStatus(), 'for the live connection');
  }

  async isCutOff() {
    await this.until(() => !websocketService.getConnectionStatus(), 'to lose the live connection');
  }

  async until(done: () => boolean, what: string) {
    const deadline = Date.now() + PATIENCE_MS;
    for (;;) {
      this.checkForCrash(`waiting ${what}`);
      if (done()) return;
      if (Date.now() > deadline) {
        throw new Error(
          `${this.owner} waited ${PATIENCE_MS / 1000} s ${what}.\n` +
            `Dialogs: ${device.dialogs.map((d) => `${d.title}: ${d.message}`).join(' | ') || 'none'}\n` +
            `Live connection: ${websocketService.getConnectionStatus() ? 'up' : 'down'}${connections.join('')}\n` +
            (device.modalStuck ? 'The form is stuck: the payment sheet came while it was open\n' : '') +
            `On screen:\n  ${this.lines().join('\n  ')}`,
        );
      }
      await this.settle();
    }
  }
}
