/**
 * Random walks where things go wrong between the taps: two people on three
 * phones (Ann has two, Ben's is an Android) post, take, chat and finish while
 * the signal drops, the network crawls, answers are lost, the load balancer
 * shows its own pages, apps are put aside or killed (and opened as a fresh copy
 * with only what the phone stored), the map is used, alerts for new gigs are
 * switched off and on, Wallet and Profile are opened before an answer is in, the storage fills up, the Keychain stays shut, pop-ups
 * from notifications are tapped, location goes, cards are declined or the sheet
 * is left open, and passwords change on the other phone. Afterwards everything
 * is repaired and every phone, the server and the money are held against each
 * other.
 *
 *   SEEDS=7,8,9 STEPS=300   other walks
 *
 * A failure prints the seed and the last steps of every phone.
 */
import net, { type AddressInfo, type Socket } from 'net';
import { database, phoneFor, pushedTo, stripeEvent, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { checkBooks } from './support/model/books';
import { buttonsFor, noticesFor, NOTICES, pill, price, walletOf, type Gig, type Name, type World } from './support/model/world';
import { PASSWORD, emailFor, somewhere } from './support/people';
import { PIN } from './support/pin';

const SEEDS: number[] = String(process.env.SEEDS || '4,9').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 40);

const NONSENSE =
  /undefined|\bnull\b|NaN|\[object|internal server error|network error|status code|<html|<body|bad gateway|gateway time-?out|temporarily unavailable/i;
/** Done on purpose below, or a way out of the app. */
const NOT_AT_RANDOM =
  /^(Log out|Delete( account)?$|Delete account|Block|Unblock|Help and support|Terms|Privacy|Open in Maps|Create account|Forgot password|Log in|Change password)/;
const USEFUL =
  /^(Post a gig|Accept for|Mark as done|Confirm it's done|Report a problem|Chat with|Pay \$|\$.*Errand)/;
/** Ends a gig, so it is done less often, or nothing gets as far as a chat. */
const ENDING = /^(Cancel gig|Drop out|Agree)/;
const TABS = ['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile'];
const SECOND_PASSWORD = 'Rainy456night';
const ALERTS = 'Alerts for new gigs';
const DISTANCES = ['500 m', '1 km', '2 km', '5 km', '10 km'];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function dice(seed: number) {
  let state = seed * 7919 + 1;
  return (sides: number) => {
    state = (state * 48271) % 2147483647;
    return state % sides;
  };
}

/** A slow line in front of the one that can fail. Bytes keep their order. */
class Slow {
  ms = 0;
  private readonly links = new Set<Socket>();
  private constructor(private readonly server: net.Server) {}

  static async start(to: string) {
    const server = net.createServer();
    const slow = new Slow(server);
    server.on('connection', (phone) => {
      const up = net.connect(Number(new URL(to).port), 'localhost');
      for (const [from, into] of [[phone, up], [up, phone]]) {
        // One timer at a time: two that are due together may fire in either order
        const queue: Array<{ due: number; send: () => void }> = [];
        const pass = () => {
          while (queue.length && queue[0].due <= Date.now()) queue.shift()!.send();
          if (queue.length) setTimeout(pass, queue[0].due - Date.now());
        };
        const later = (send: () => void) => {
          queue.push({ due: Math.max(queue[queue.length - 1]?.due ?? 0, Date.now() + slow.ms), send });
          if (queue.length === 1) setTimeout(pass, queue[0].due - Date.now());
        };
        slow.links.add(from);
        from.on('error', () => undefined);
        from.on('data', (data) => later(() => !into.destroyed && into.write(data)));
        from.on('close', () => {
          slow.links.delete(from);
          later(() => into.destroy());
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return slow;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  stop() {
    for (const link of this.links) link.destroy();
    this.server.close();
  }
}

interface Account {
  name: Name;
  email: string;
  password: string;
  id: string;
}

interface Sent {
  text: string;
  title: string;
  who: Name;
  d: Device;
  at: number;
}

interface Device {
  label: string;
  account: Account;
  os: 'ios' | 'android';
  /** What was chosen for alerts on this phone; unknown if it couldn't be stored. */
  alerts: boolean | undefined;
  phone: Phone;
  link: Faulty;
  slow: Slow;
  trail: string[];
  /** Every pop-up there ever was, also those that went away unread. */
  popups: Array<{ words: string; at: number }>;
  /** Each time what the app only held in memory was thrown away. */
  forgot: number[];
  away: boolean;
  /** Stripe's sheet is open over everything. */
  onSheet: boolean;
  /** Words left in a chat field, by gig. */
  drafts: Map<string, string>;
  timers: Set<ReturnType<typeof setTimeout>>;
  storageFull: (() => void) | null;
}

async function request(url: string, token?: string, body?: object) {
  const response = await fetch(`${process.env.FLOW_URL}${url}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json()) as any };
}

/** The password that works now: a lost answer leaves it open which one that is. */
async function tokenFor(account: Account): Promise<string> {
  const other = account.password === PASSWORD ? SECOND_PASSWORD : PASSWORD;
  for (const password of [account.password, other]) {
    const { data } = await request('/auth/login', undefined, { identifier: account.email, password });
    if (data.token) {
      account.password = password;
      return data.token;
    }
  }
  throw new Error(`Neither password of ${account.name} works`);
}

/** Tap without waiting for it to be there: it either is, or the person doesn't. */
async function press(phone: Phone, label: string | RegExp) {
  const found = phone.buttons().find((b) => (typeof label === 'string' ? b === label : label.test(b)));
  if (found === undefined) return false;
  await phone.tapNow(found);
  return true;
}

const fieldOf = (phone: Phone, name: string) =>
  phone
    .elements()
    .find(
      (n) =>
        (n.type as string) === 'TextInput' &&
        n.props.editable !== false &&
        (n.props.accessibilityLabel === name || n.props.placeholder === name),
    );

/** Type if the field is there to be typed in. */
async function typeNow(phone: Phone, name: string, text: string) {
  if (phone.device.dialogs.length || !fieldOf(phone, name)) return false;
  await phone.type(name, text);
  return true;
}

/** The gig named at the top of the screen, which is how a chat says whose it is. */
const heading = (phone: Phone): string | undefined =>
  phone.elements().find((n) => typeof n.props.title === 'string' && n.props.title.startsWith('Errand '))?.props.title;

const alertsSwitch = (phone: Phone) =>
  phone.elements().find((n) => n.props.accessibilityLabel === ALERTS && n.props.onChange);
/** What the switch shows; Android's calls it `on`. Undefined while there is none. */
const alertsShown = (phone: Phone): boolean | undefined => {
  const found = alertsSwitch(phone);
  return found && (found.props.value ?? found.props.on);
};
const pins = (phone: Phone) =>
  phone.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick);
/** For the report: a failure can come while the app is closed. */
const onScreenNow = (phone: Phone) => {
  try {
    return phone.lines().join(' | ');
  } catch {
    return '(the app is closed)';
  }
};
const onLogin = (phone: Phone) => phone.reads('New to PinGig?');
const spinning = (phone: Phone) => phone.elements().some((n) => (n.type as string) === 'ActivityIndicator' || n.props.testID === 'loading');

class Walk {
  private readonly roll: (sides: number) => number;
  private readonly devices: Device[] = [];
  private readonly accounts: Account[] = [];
  private readonly charges = new Map<string, number>();
  private readonly chargedAt = new Map<string, number>();
  private readonly sent: Sent[] = [];
  private readonly tag = Math.random().toString(36).slice(2, 6);
  private readonly spot = somewhere();
  private serial = 0;
  private gigsPosted = 0;
  private readonly paid: string[] = [];
  step = 0;

  constructor(seed: number) {
    this.roll = dice(seed);
  }

  private pick<T>(options: readonly T[]) {
    return options[this.roll(options.length)];
  }

  private note(d: Device, what: string) {
    d.trail.push(`${this.step}. ${what}`);
  }

  report() {
    return `${this.paid.join('\n')}\n` + this.devices
      .map(
        (d) =>
          `── ${d.label} (${d.account.name}) ──\n${d.trail.slice(-25).join('\n')}\n` +
          `On screen: ${onScreenNow(d.phone)}\n` +
          `Pop-ups: ${d.popups.slice(-5).map((p) => p.words).join(' | ')}`,
      )
      .join('\n\n');
  }

  async begin() {
    // The judge would settle disputes after seconds; here a day has not gone by
    database(`CREATE OR REPLACE FUNCTION anything_judge_waits() RETURNS trigger AS $$
      BEGIN
        IF OLD."disputedAt" IS NULL THEN NEW."disputedAt" := NEW."disputedAt" + interval '24 hours'; END IF;
        IF OLD."cancelDeclinedAt" IS NULL THEN NEW."cancelDeclinedAt" := NEW."cancelDeclinedAt" + interval '24 hours'; END IF;
        -- They cancel more in these few minutes than the server allows in a day
        NEW."paidCancelAt" := NULL;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    database(`CREATE OR REPLACE TRIGGER anything_judge_waits BEFORE UPDATE ON orders
      FOR EACH ROW WHEN (NEW.title LIKE 'Errand %') EXECUTE FUNCTION anything_judge_waits()`);
    for (const name of ['Ann', 'Bo'] as const) {
      const email = emailFor(name);
      const { data } = await request('/auth/register', undefined, { name, email, password: PASSWORD });
      this.accounts.push({ name, email, password: PASSWORD, id: data.user.id });
    }
    const [ann, bo] = this.accounts;
    const plan = [
      ['Ann’s iPhone', ann, 'ios'],
      ['Bo’s Android', bo, 'android'],
      ['Ann’s second phone', ann, this.roll(2) ? 'android' : 'ios'],
    ] as const;
    for (const [label, account, os] of plan) {
      const link = await Faulty.start();
      const slow = await Slow.start(link.url);
      const phone = phoneFor(account.name, slow, os);
      phone.device.location = { ...this.spot };
      phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
      const d: Device = {
        label,
        account,
        os,
        alerts: true,
        phone,
        link,
        slow,
        trail: [],
        popups: [],
        forgot: [],
        away: false,
        onSheet: false,
        drafts: new Map(),
        timers: new Set(),
        storageFull: null,
      };
      this.wire(d);
      this.devices.push(d);
    }
    for (const d of this.devices) {
      await d.phone.openApp();
      await this.logIn(d);
    }
    // Usually bank details are long done; sometimes they are asked for on the way
    for (const account of this.accounts) {
      if (!this.roll(4)) continue;
      const { data } = await request('/payments/connect/onboard', await tokenFor(account), {});
      await stripeEvent('account.updated', { id: data.url.split('/').pop(), payouts_enabled: true });
    }
  }

  /** Listen in on the copy of the app that is on this phone now. */
  private wire(d: Device) {
    const { phone, label } = d;
    const { dialogs } = phone.device;
    dialogs.push = (...added) => {
      d.popups.push(...added.map((x) => ({ words: `${x.title}: ${x.message ?? ''}`, at: Date.now() })));
      // A login that ended takes what was only in memory with it, as logging out does
      if (added.some((x) => x.title === 'Please log in again')) {
        d.forgot.push(Date.now());
        d.drafts.clear();
        d.alerts = d.storageFull ? undefined : true;
      }
      return Array.prototype.push.apply(dialogs, added);
    };
    const pay = phone.device.onPaid;
    phone.device.onPaid = (secret) => {
      const payment = secret.replace('_secret_fake', '');
      // Stripe charges a payment once. The stand-in only learns of it from the webhook,
      // 150 ms later, so two phones paying in that instant is not the app's doing
      const before = this.chargedAt.get(payment) ?? 0;
      this.chargedAt.set(payment, Date.now());
      if (Date.now() - before > 1000) this.charges.set(payment, (this.charges.get(payment) ?? 0) + 1);
      this.paid.push(`${this.step}. ${label} pays ${payment.slice(0, 16)}`);
      this.note(d, `the card is charged: ${payment.slice(0, 16)}`);
      pay(secret);
    };
  }

  async end() {
    for (const d of this.devices) {
      this.mend(d);
      await d.phone.closeApp();
      d.slow.stop();
      d.link.stop();
    }
  }

  private async logIn(d: Device) {
    await tokenFor(d.account);
    await d.phone.type('Email or phone', d.account.email);
    await d.phone.type('Password', d.account.password);
    await d.phone.tap('Log in');
    await d.phone.sees('Gigs near you');
  }

  /** Whatever was wrong with this phone and its connection is over. */
  private mend(d: Device) {
    d.timers.forEach(clearTimeout);
    d.timers.clear();
    d.link.restore();
    d.link.next = null;
    d.link.sick = null;
    d.slow.ms = 0;
    d.storageFull?.();
    d.storageFull = null;
    Object.assign(d.phone.device, { keychainFailures: 0, locationOn: true, locationAllowed: true, card: 'pay' });
  }

  private after(d: Device, ms: number, undo: () => void) {
    const timer = setTimeout(() => {
      d.timers.delete(timer);
      undo();
    }, ms);
    d.timers.add(timer);
  }

  /**
   * The process is gone with everything it held in memory. What opens next is a
   * new copy of the app with only what the phone had stored; nothing the old one
   * still meant to send can reach the server.
   */
  private async kill(d: Device) {
    const old = d.phone.device;
    // Its connections die with it
    d.link.cut();
    await d.phone.closeApp();
    await sleep(60);
    d.link.stop();
    d.slow.stop();
    // The disk has room again by the time it is read
    d.storageFull?.();
    d.storageFull = null;
    const link = await Faulty.start();
    const slow = await Slow.start(link.url);
    slow.ms = d.slow.ms;
    link.next = d.link.next;
    link.sick = d.link.sick;
    const phone = phoneFor(d.account.name, slow, d.os);
    const { location, locationOn, locationAllowed, card, pushToken } = old;
    Object.assign(phone.device, { location, locationOn, locationAllowed, card, pushToken });
    for (const [key, value] of old.keychain) phone.device.keychain.set(key, value);
    for (const key of await old.storage.getAllKeys()) {
      await phone.device.storage.setItem(key, await old.storage.getItem(key));
    }
    Object.assign(d, { phone, link, slow });
    this.wire(d);
    d.forgot.push(Date.now());
    d.drafts.clear();
    d.away = d.onSheet = false;
  }

  private async open(d: Device) {
    await d.phone.openApp();
    d.phone.device.startedFrom = null;
    await d.phone.rest();
  }

  /** A gig this person could have had a notification about. */
  private someGig(account: Account): string | undefined {
    const rows = database(
      `SELECT id FROM orders WHERE "requesterId" = $1 OR "helperId" = $1 OR (status = 'PENDING' AND "requesterId" = ANY($2)) ORDER BY "createdAt"`,
      [account.id, this.accounts.map((a) => a.id)],
    );
    return rows.length ? this.pick(rows).id : undefined;
  }

  // ── Trouble ──

  private async trouble(d: Device) {
    const { phone } = d;
    const kind = this.pick([
      'signal', 'signal', 'signal', 'slow', 'answer', 'answer', 'away', 'kill', 'kill', 'storage', 'keychain',
      'notification', 'location', 'card', 'logout', 'password', 'wait', 'balancer', 'balancer', 'map', 'map',
      'wander', 'wander', 'alerts', 'alerts',
    ] as const);
    if (kind === 'signal') {
      const ms = this.roll(8000);
      this.note(d, `no signal for ${ms} ms`);
      d.link.cut();
      // Whichever copy of the app is on the phone by then
      this.after(d, ms, () => d.link.restore());
    } else if (kind === 'slow') {
      d.slow.ms = 100 + this.roll(1400);
      const ms = 1000 + this.roll(5000);
      this.note(d, `slow network (${d.slow.ms} ms each way) for ${ms} ms`);
      this.after(d, ms, () => (d.slow.ms = 0));
    } else if (kind === 'answer') {
      const fault: Fault = this.pick(['lost', '502', '502 late', '503', '503 late', '504', '504 late', 'slow']);
      this.note(d, `the next request that changes something: ${fault}`);
      d.link.next = fault;
    } else if (kind === 'balancer') {
      const status = this.pick([502, 503, 504] as const);
      const ms = 1000 + this.roll(6000);
      this.note(d, `the load balancer answers ${status} for ${ms} ms`);
      d.link.sick = status;
      this.after(d, ms, () => (d.link.sick = null));
    } else if (kind === 'map') {
      await this.useMap(d);
    } else if (kind === 'wander') {
      await this.wander(d);
    } else if (kind === 'alerts') {
      await this.toggleAlerts(d);
    } else if (kind === 'away') {
      this.note(d, 'app sent to the background');
      await phone.goTo('background');
      d.away = true;
    } else if (kind === 'kill') {
      const notification = this.roll(3) ? undefined : this.someGig(d.account);
      const locked = !this.roll(4);
      this.note(d, `app killed and reopened${notification ? ' from a notification' : ''}${locked ? ', Keychain shut at first' : ''}`);
      await this.kill(d);
      d.phone.device.startedFrom = notification ?? null;
      if (locked) d.phone.device.keychainFailures = 1 + this.roll(2);
      await this.open(d);
    } else if (kind === 'storage') {
      if (d.storageFull) return;
      const ms = 500 + this.roll(6000);
      this.note(d, `storage full for ${ms} ms`);
      const mocks = ['setItem', 'removeItem'].map((method) => {
        const mock = phone.device.storage[method];
        const real = mock.getMockImplementation();
        mock.mockImplementation(() => Promise.reject(new Error('database or disk is full')));
        return () => mock.mockImplementation(real);
      });
      d.storageFull = () => mocks.forEach((repair) => repair());
      this.after(d, ms, () => {
        d.storageFull?.();
        d.storageFull = null;
      });
    } else if (kind === 'keychain') {
      // Unreadable is what a locked phone does, so it goes with coming back to the app
      this.note(d, 'back from the lock screen, Keychain shut for a moment');
      await phone.goTo('background');
      phone.device.keychainFailures = 1;
      await phone.goTo('active');
    } else if (kind === 'notification') {
      const gig = this.someGig(d.account);
      if (!gig) return;
      this.note(d, `notification tapped (${gig.slice(0, 8)})`);
      phone.device.tapNotification(gig);
      await phone.rest();
    } else if (kind === 'location') {
      const how = this.pick(['off', 'refused', 'far', 'back'] as const);
      this.note(d, `location: ${how}`);
      phone.device.locationOn = how !== 'off';
      phone.device.locationAllowed = how !== 'refused';
      if (how === 'far') await phone.walkTo({ latitude: this.spot.latitude + 0.5, longitude: this.spot.longitude });
      else if (how === 'back') await phone.walkTo(this.spot);
    } else if (kind === 'card') {
      phone.device.card = this.pick(['decline', 'cancel', 'wait', 'pay']);
      this.note(d, `card: ${phone.device.card}`);
    } else if (kind === 'logout') {
      await this.logOut(d);
    } else if (kind === 'password') {
      await this.changePassword(d);
    } else {
      const ms = 1000 + this.roll(8000);
      this.note(d, `waits ${ms} ms`);
      await sleep(ms);
      await phone.rest();
    }
  }

  /** Whatever pop-up is up is read and closed, then to this tab. */
  private async toTab(d: Device, tab: string) {
    const { phone } = d;
    for (let i = 0; i < 6; i++) {
      phone.putAway();
      if (await press(phone, tab)) return true;
      if (!(await press(phone, 'Close'))) {
        if (!phone.canGoBack()) return false;
        await phone.goBack();
      }
    }
    return false;
  }

  private async logOut(d: Device) {
    const { phone } = d;
    if (onLogin(phone) || !(await this.toTab(d, 'Profile'))) return;
    await phone.rest();
    if (!(await press(phone, 'Log out'))) return;
    const asked = phone.device.dialogs.pop();
    const yes = asked?.buttons.find((b) => b.text === 'Log out');
    if (!yes) return;
    this.note(d, 'logs out');
    d.forgot.push(Date.now());
    d.drafts.clear();
    d.alerts = d.storageFull ? undefined : true;
    yes.onPress?.();
    await phone.rest();
  }

  private async changePassword(d: Device) {
    const { phone } = d;
    if (onLogin(phone) || !(await this.toTab(d, 'Profile'))) return;
    for (let i = 0; i < 10 && !phone.buttons().includes('Change password'); i++) await phone.rest();
    await press(phone, 'Change password');
    await tokenFor(d.account);
    const next = d.account.password === PASSWORD ? SECOND_PASSWORD : PASSWORD;
    if (!(await typeNow(phone, 'Current password', d.account.password))) return;
    await typeNow(phone, 'New password', next);
    await typeNow(phone, 'Confirm new password', next);
    await phone.rest();
    this.note(d, 'changes the password');
    // The other phone of this account is logged out by this, when it notices
    await press(phone, 'Save changes');
  }

  /** Off to Wallet, Profile or the map, whatever was just started. */
  private async wander(d: Device) {
    if (onLogin(d.phone)) return;
    const tab = this.pick(['Wallet', 'Profile', 'Map']);
    if (await this.toTab(d, tab)) this.note(d, `opens ${tab}`);
  }

  private async toggleAlerts(d: Device) {
    const { phone } = d;
    if (onLogin(phone) || !(await this.toTab(d, 'Nearby'))) return;
    await phone.rest();
    const found = alertsSwitch(phone);
    if (!found || phone.device.dialogs.length) return;
    const on = !alertsShown(phone);
    this.note(d, `alerts for new gigs ${on ? 'on' : 'off'}`);
    d.alerts = d.storageFull ? undefined : on;
    found.props.onChange({ nativeEvent: { value: on } });
    await phone.rest();
  }

  /** The map tab: a pin, the gig on its card, another distance, Back. */
  private async useMap(d: Device) {
    const { phone } = d;
    if (onLogin(phone) || !(await this.toTab(d, 'Map'))) return;
    this.note(d, 'uses the map');
    for (let i = 0; i < 6 && !phone.device.dialogs.length; i++) {
      await phone.rest();
      const found = pins(phone);
      const what = this.pick(['pin', 'pin', 'gig', 'gig', 'distance', 'back'] as const);
      if (what === 'pin' && found.length) {
        this.note(d, 'taps a pin');
        this.pick(found).props.onClick({ nativeEvent: {} });
        await phone.rest();
      } else if (what === 'gig') {
        if (await press(phone, /Errand /)) this.note(d, 'opens a gig from the card');
      } else if (what === 'distance') {
        const distance = this.pick(DISTANCES);
        if (await press(phone, distance)) this.note(d, `map: ${distance}`);
      } else if (what === 'back') {
        if (d.os === 'android' && !this.roll(3)) {
          this.note(d, 'Android back');
          await phone.back();
        } else if (phone.canGoBack()) {
          this.note(d, 'back');
          await phone.goBack();
        }
      }
    }
  }

  // ── Taps ──

  private async tap(d: Device) {
    const { phone } = d;
    const { dialogs, openedLinks } = phone.device;
    const dialog = dialogs[dialogs.length - 1];
    if (dialog) {
      const answers = dialog.buttons.map((b) => b.text ?? 'OK').filter((b) => !NOT_AT_RANDOM.test(b));
      if (!answers.length) return void dialogs.pop();
      let button = this.roll(4) ? answers[answers.length - 1] : this.pick(answers);
      if (ENDING.test(button) && this.roll(3)) button = answers[0];
      this.note(d, `${dialog.title} > ${button}`);
      const links = openedLinks.length;
      await phone.answer(dialog.title, button);
      if (button !== 'Set up payouts') return this.leaveMidway(d);
      for (let i = 0; i < 30 && openedLinks.length === links; i++) await phone.rest();
      const link = openedLinks[openedLinks.length - 1];
      if (openedLinks.length > links && link.startsWith('https://connect.stripe.com/') && this.roll(5)) {
        await stripeEvent('account.updated', { id: link.split('/').pop(), payouts_enabled: true });
      }
      return;
    }
    if (onLogin(phone)) {
      await typeNow(phone, 'Email or phone', d.account.email);
      await typeNow(phone, 'Password', d.account.password);
      await phone.rest();
      this.note(d, 'logs in again');
      await tokenFor(d.account);
      await typeNow(phone, 'Password', d.account.password);
      await phone.rest();
      await press(phone, 'Log in');
      return;
    }
    if (fieldOf(phone, 'Type a message') && this.roll(5)) return this.talk(d);
    if (fieldOf(phone, 'What do you need done?') && phone.buttons().includes('Continue to payment') && this.roll(4)) {
      const title = `Errand ${++this.serial} ${this.tag}`;
      const reward = String(this.pick([10, 20, 33.33, 200, 5, 500]));
      await typeNow(phone, 'What do you need done?', title);
      await typeNow(phone, 'Reward in dollars', reward);
      await phone.rest();
      this.gigsPosted += 1;
      this.note(d, `posts ${title} for $${reward} (card: ${phone.device.card})`);
      await press(phone, 'Continue to payment');
      return;
    }
    // What they opened the app for: a gig of theirs, or one they could take
    const gig = !this.roll(7) && this.someGig(d.account);
    if (gig) {
      this.note(d, `opens a gig from its notification (${gig.slice(0, 8)})`);
      phone.device.tapNotification(gig);
      await phone.rest();
      return;
    }
    if (phone.canGoBack() && !this.roll(8)) {
      this.note(d, 'back');
      return phone.goBack();
    }
    const posted = this.gigsPosted >= 7;
    const buttons = phone
      .buttons()
      .filter((label) => !NOT_AT_RANDOM.test(label) && !(posted && label === 'Post a gig'))
      .filter((label) => !ENDING.test(label) || !this.roll(4));
    if (!buttons.length) return phone.rest();
    const useful = buttons.filter((label) => USEFUL.test(label));
    const talking = buttons.find((label) => label.startsWith('Chat with '));
    const button = talking && !this.roll(3) ? talking : this.pick(useful.length && this.roll(3) ? useful : buttons);
    if (button === 'send') return this.talk(d);
    this.note(d, button);
    await phone.tapNow(button);
    await this.leaveMidway(d);
  }

  /** Sometimes they are off to another tab before the answer is in. */
  private async leaveMidway(d: Device) {
    if (!d.phone.device.dialogs.length && !d.phone.device.modalOnScreen && !this.roll(8)) await this.wander(d);
  }

  private async talk(d: Device) {
    const { phone } = d;
    const gig = heading(phone);
    expect([d.label, 'the chat says which gig it is about', !!gig]).toEqual([d.label, 'the chat says which gig it is about', true]);
    if (!this.roll(6)) {
      const text = `half ${++this.serial} from ${d.account.name}`;
      if (!(await typeNow(phone, 'Type a message', text))) return;
      this.note(d, `leaves "${text}" in the chat of ${gig}`);
      d.drafts.set(gig!, text);
      await phone.rest();
      return;
    }
    const text = `m${++this.serial} from ${d.account.name}`;
    if (!(await typeNow(phone, 'Type a message', text))) return;
    await phone.rest();
    if (!(await press(phone, 'send'))) return;
    this.note(d, `sends "${text}" about ${gig}`);
    d.drafts.delete(gig!);
    this.sent.push({ text, title: gig!, who: d.account.name, d, at: Date.now() });
  }

  async move() {
    const d = this.pick(this.devices);
    const { phone } = d;
    if (d.onSheet) {
      // Nothing but the sheet can be touched; in the end they swipe the app away
      if (this.roll(4)) return;
      this.note(d, 'swipes the app away with the payment sheet open, and reopens it');
      await this.kill(d);
      return this.open(d);
    }
    if (d.away) {
      if (this.roll(3)) return;
      this.note(d, 'app back to the front');
      d.away = false;
      return phone.goTo('active');
    }
    // A card that was refused is not refused for ever
    if (!this.roll(3)) phone.device.card = 'pay';
    const sheets = phone.device.sheetsShown;
    if (!this.roll(5)) await this.trouble(d);
    else await this.tap(d);
    // A killed app has shown none yet
    if (!d.away && d.phone === phone && phone.device.sheetsShown > sheets && phone.device.card === 'wait') {
      d.onSheet = true;
      this.note(d, 'the payment sheet is open');
    }
    for (const line of d.phone.lines()) expect(line).not.toMatch(NONSENSE);
  }

  // ── Afterwards ──

  async check() {
    this.step = STEPS + 1;
    for (const d of this.devices) {
      this.mend(d);
      if (d.onSheet) {
        this.note(d, 'killed with the sheet open');
        await this.kill(d);
        await this.open(d);
      }
      if (d.away) {
        d.away = false;
        await d.phone.goTo('active');
      }
      this.note(d, 'all is well again');
    }
    const tokens = new Map<Name, string>();
    for (const a of this.accounts) tokens.set(a.name, await tokenFor(a));
    const ids = this.accounts.map((a) => a.id);
    const orders = () => database('SELECT * FROM orders WHERE "requesterId" = ANY($1) ORDER BY "createdAt"', [ids]);
    const chatOn = async (order: any) => {
      const by = this.accounts.find((a) => a.id === order.requesterId)!;
      let answer = await request(`/chat/${order.id}/messages`, tokens.get(by.name));
      // A password change that was still on its way ends the login used here
      if (answer.status === 401) {
        tokens.set(by.name, await tokenFor(by));
        answer = await request(`/chat/${order.id}/messages`, tokens.get(by.name));
      }
      expect(answer.status).toBe(200);
      return answer.data.messages as any[];
    };

    // Messages on their way get there, or their sender hears that they didn't
    const stored = async () => {
      const all = new Map<string, any[]>();
      for (const o of orders()) all.set(o.title, await chatOn(o));
      return all;
    };
    const failures = (d: Device) => d.popups.filter((p) => /^(Message not sent|Slow connection):/.test(p.words));
    /** Neither there, nor said to have failed, nor thrown away with the app. */
    const lost = (chats: Map<string, any[]>) => {
      const unused = new Map(this.devices.map((d) => [d, [...failures(d)]]));
      return this.sent.filter((s) => {
        if ([...chats.values()].some((chat) => chat.some((m) => m.message === s.text))) return false;
        // By then the app has either sent it or said that it couldn't
        if (s.d.forgot.some((when) => when > s.at && when - s.at < 20_000)) return false;
        const told = unused.get(s.d)!;
        const about = told.findIndex(
          (p) => p.at >= s.at && (!p.words.includes('About "') || p.words.includes(`"${s.title}"`)),
        );
        if (about < 0) return true;
        told.splice(about, 1);
        return false;
      });
    };
    let chats = await stored();
    // A chat can also be come back to from a page opened by a notification, so go by where it landed
    const filed = () => {
      for (const s of this.sent) {
        for (const [title, chat] of chats) if (chat.some((m) => m.message === s.text)) s.title = title;
      }
    };
    const deadline = Date.now() + 22_000;
    while (lost(chats).length && Date.now() < deadline) {
      await sleep(300);
      for (const d of this.devices) await d.phone.rest();
      chats = await stored();
    }
    expect({
      vanished: lost(chats).map((s) => {
        const at = s.d.trail.findIndex((line) => line.includes(`sends "${s.text}"`));
        return `"${s.text}" about ${s.title}, sent on ${s.d.label}, which then did: ${s.d.trail.slice(at, at + 12).join('; ')}`;
      }),
    }).toEqual({ vanished: [] });

    filed();
    for (const d of this.devices) await this.leftOpen(d);
    for (const d of this.devices) await this.recover(d);
    for (const d of this.devices) await this.tabs(d);
    await this.alertsKept();

    // What the database says, as the screens' rules want it
    const { world, rows } = await this.truth();
    const { gigs } = world;
    chats = await stored();
    for (const g of gigs) {
      const allowed = {
        PENDING: ['REQUIRES_PAYMENT', 'PAID'],
        ACCEPTED: ['PAID'],
        COMPLETED: ['PAID_OUT'],
        CANCELLED: ['CANCELLED', 'REFUNDED'],
      }[g.status];
      expect([g.title, allowed]).toEqual([g.title, expect.arrayContaining([g.money])]);
      expect([g.title, !!g.helper]).toEqual([g.title, g.status === 'CANCELLED' ? !!g.helper : g.status !== 'PENDING']);
    }

    // Every message once, and each phone's in the order it sent them
    for (const [title, chat] of chats) {
      const texts = chat.map((m) => m.message);
      expect([title, texts.length]).toEqual([title, new Set(texts).size]);
      for (const d of this.devices) {
        const mine = this.sent.filter((s) => s.d === d && s.title === title && texts.includes(s.text)).map((s) => s.text);
        const got = texts.filter((t) => mine.includes(t));
        const first = mine.find((t, i) => got[i] !== t);
        const at = d.trail.findIndex((line) => line.includes(`sends "${first}"`));
        const around = first ? d.trail.slice(Math.max(0, at - 8), at + 12).join('; ') : '';
        expect([title, d.label, got, around]).toEqual([title, d.label, mine, '']);
      }
    }

    for (const d of this.devices) {
      await this.wallet(d, world);
      for (const g of gigs) await this.gigPage(d, world, g, rows.find((o) => o.title === g.title)!.id);
    }
    await checkBooks(orders(), this.charges, new Set());
    if (process.env.STATS) {
      const states = gigs.map((g) => `${g.status}/${g.money}${g.chat.length ? `/${g.chat.length} said` : ''}`);
      process.stdout.write(`gigs: ${states.join(', ')}; messages sent: ${this.sent.length}\n`);
    }
  }

  /**
   * Whatever was left on screen is right once they look at the phone again,
   * without going anywhere: a chat has every message, a gig page offers what
   * can still be done.
   */
  private async leftOpen(d: Device) {
    const { phone } = d;
    for (let i = 0; i < 4; i++) await phone.rest();
    phone.putAway();
    await phone.leaveAndReturn();
    await sleep(600);
    await phone.rest();
    phone.putAway();
    if (onLogin(phone) || phone.device.modalOnScreen) return;
    const { world, rows } = await this.truth();
    const who = d.account.name;
    if (fieldOf(phone, 'Type a message')) {
      const pattern = /^m\d+ from /;
      const field = () => String(fieldOf(phone, 'Type a message')?.props.value ?? '');
      const onScreen = () => phone.lines().filter((l) => pattern.test(l) && l !== field());
      const readable = () =>
        world.gigs
          .filter((g) => g.by === who || g.helper === who)
          .map((g) => g.chat.filter((m) => (g.by === who || m.mine) && pattern.test(m.text)).map((m) => m.text).reverse());
      const some = onScreen();
      const chat = some.length ? readable().find((texts) => texts.includes(some[some.length - 1])) : undefined;
      if (!chat || chat.length > 8) return;
      for (let i = 0; i < 40 && JSON.stringify(onScreen()) !== JSON.stringify(chat); i++) await phone.rest();
      this.note(d, 'looks at the chat that was left open');
      expect([d.label, 'chat left open', onScreen()]).toEqual([d.label, 'chat left open', chat]);
    } else if (phone.reads('Requester')) {
      const g = world.gigs.find((x) => phone.reads(x.title));
      if (!g || !rows.length) return;
      // A gig that is someone else's by now may stay up, offering nothing
      const mine = g.by === who || g.helper === who;
      if (!mine && !(g.status === 'PENDING' && g.money === 'PAID')) return;
      this.note(d, `looks at the page of ${g.title} that was left open`);
      await this.pageShows(d, world, g);
    }
  }

  /** The gigs as the database and the chats have them. */
  private async truth() {
    const tokens = new Map<Name, string>();
    for (const a of this.accounts) tokens.set(a.name, await tokenFor(a));
    const ids = this.accounts.map((a) => a.id);
    const rows = database('SELECT * FROM orders WHERE "requesterId" = ANY($1) ORDER BY "createdAt"', [ids]);
    const nameOf = (id: string | null) => this.accounts.find((a) => a.id === id)?.name ?? null;
    const gigs: Gig[] = [];
    for (const o of rows) {
      const chat = (await request(`/chat/${o.id}/messages`, tokens.get(nameOf(o.requesterId)!))).data.messages as any[];
      gigs.push({
        title: o.title,
        details: o.description ?? '',
        by: nameOf(o.requesterId)!,
        reward: Number(o.rewardAmount),
        status: o.status,
        money: o.paymentStatus,
        past: this.accounts.filter((a) => o.pastHelperIds.includes(a.id)).map((a) => a.name).sort(),
        helper: nameOf(o.helperId),
        done: !!o.doneAt,
        disputed: !!o.disputedAt,
        asked: !!o.cancelRequestedAt,
        declined: !!o.cancelDeclinedAt,
        onHold: !!o.chargebackAt,
        takenBack: !!o.stripeTransferReversalId,
        gotBack: false,
        chat: chat.map((m) => ({
          from: nameOf(m.senderId)!,
          text: m.message,
          mine: !!o.helperId && new Date(m.createdAt) >= new Date(o.acceptedAt),
        })),
      });
    }
    return { world: { names: {}, gigs, blocks: [] } as World, rows, ids };
  }

  private async pageShows(d: Device, world: World, g: Gig) {
    const { phone } = d;
    const who = d.account.name;
    const read = () => ({
      gig: g.title,
      phone: d.label,
      price: phone.reads(price(g.reward)),
      status: phone.reads(pill(g)),
      notices: NOTICES.filter((notice) => phone.reads(notice)),
      buttons: phone.buttons().filter((b) => b !== 'Open in Maps').sort(),
    });
    const expected = {
      gig: g.title,
      phone: d.label,
      price: true,
      status: true,
      notices: noticesFor(g, who),
      buttons: buttonsFor(world, g, who),
    };
    for (let i = 0; i < 60 && JSON.stringify(read()) !== JSON.stringify(expected); i++) await phone.rest();
    expect(read()).toEqual(expected);
  }

  private async recover(d: Device) {
    const { phone } = d;
    // Logged out means no more notifications, also if that happened with no signal
    if (onLogin(phone)) {
      const token = phone.device.pushToken!;
      for (let i = 0; i < 170 && pushedTo(token).length; i++) await sleep(100);
      expect([d.label, 'logged out, still pushed to', pushedTo(token)]).toEqual([d.label, 'logged out, still pushed to', []]);
    }
    for (let i = 0; i < 4; i++) {
      for (let r = 0; r < 4; r++) await phone.rest();
      phone.putAway();
      if (onLogin(phone)) {
        await this.logIn(d);
        continue;
      }
      // Any request finds out if this login has ended, at whatever moment that is
      try {
        await phone.goHome();
        await phone.tap('Profile');
      } catch (error) {
        if (!onLogin(phone)) throw error;
        continue;
      }
      await sleep(200);
      await phone.rest();
      if (!onLogin(phone) && !phone.device.dialogs.length) return;
    }
  }

  private async settled(d: Device, what: string) {
    const { phone } = d;
    for (let i = 0; i < 100 && spinning(phone); i++) await phone.rest();
    expect([d.label, what, 'spinning', spinning(phone)]).toEqual([d.label, what, 'spinning', false]);
    expect([d.label, what, 'stuck form', phone.device.modalStuck]).toEqual([d.label, what, 'stuck form', false]);
    for (const line of phone.lines()) expect(line).not.toMatch(NONSENSE);
  }

  private async tabs(d: Device) {
    const { phone } = d;
    await phone.goHome();
    await phone.walkTo(this.spot);
    for (const tab of [...TABS.slice(1), 'Nearby']) {
      phone.putAway();
      await phone.tap(tab);
      await sleep(150);
      await this.settled(d, tab);
    }
    await this.map(d);
    await phone.tap('Nearby');
    await phone.pullToRefresh();
    for (let i = 0; i < 100 && !phone.buttons().includes('Post a gig'); i++) await phone.rest();
    await phone.tap('Post a gig');
    await phone.type('What do you need done?', 'Still works');
    await phone.tap('Close');
    await sleep(400);
    await phone.rest();
    expect([d.label, 'form closed', phone.hasButton('Post a gig')]).toEqual([d.label, 'form closed', true]);
  }

  /** The pins and their cards hold the gigs the server has around here, no others. */
  private async map(d: Device) {
    const { phone } = d;
    phone.putAway();
    await phone.tap('Map');
    await phone.tap('2 km');
    const { latitude, longitude } = this.spot;
    const onServer = async () => {
      const url = `/orders/nearby?latitude=${latitude}&longitude=${longitude}&radius=2000`;
      const { data } = await request(url, await tokenFor(d.account));
      return (data.orders as Array<{ title: string }>).map((o) => o.title).sort();
    };
    const onMap = async () => {
      const found: string[] = [];
      for (let i = 0; i < pins(phone).length; i++) {
        pins(phone)[i].props.onClick({ nativeEvent: {} });
        await phone.rest();
        found.push(...phone.lines().filter((line) => line.startsWith('Errand ')));
        await press(phone, 'Close');
      }
      return found.sort();
    };
    const wanted = await onServer();
    let shown = await onMap();
    // It asks again every ten seconds
    for (const end = Date.now() + 15_000; JSON.stringify(shown) !== JSON.stringify(wanted) && Date.now() < end; ) {
      await phone.rest();
      shown = await onMap();
    }
    expect([d.label, 'on the map', shown]).toEqual([d.label, 'on the map', wanted]);
  }

  /** The switch is as it was left, and with it off everywhere the server has no position. */
  private async alertsKept() {
    for (const d of this.devices) {
      const { phone } = d;
      await phone.goHome();
      phone.putAway();
      await phone.tap('Nearby');
      for (let i = 0; i < 60 && !alertsSwitch(phone); i++) await phone.rest();
      if (d.alerts === undefined) continue;
      expect([d.label, ALERTS, alertsShown(phone)]).toEqual([d.label, ALERTS, d.alerts]);
    }
    for (const account of this.accounts) {
      if (this.devices.some((d) => d.account === account && d.alerts !== false)) continue;
      const known = () =>
        database('SELECT "lastLatitude" AS at FROM users WHERE id = $1 AND "lastLatitude" IS NOT NULL', [account.id]);
      for (let i = 0; i < 50 && known().length; i++) await sleep(100);
      expect([account.name, 'alerts off, position kept', known()]).toEqual([account.name, 'alerts off, position kept', []]);
    }
  }

  private async wallet(d: Device, world: World) {
    const { phone } = d;
    await phone.goHome();
    await phone.tap('Wallet');
    const shown = () => {
      const lines = phone.lines();
      const titles = lines.filter((line) => /^(Paid|Earned|Refunded): /.test(line));
      const amounts = lines.filter((line) => /^[+−]\$/.test(line));
      return titles.map((title, i) => `${title} ${amounts[i]}`).sort();
    };
    const expected = walletOf(world, d.account.name);
    await sleep(100);
    await phone.pullToRefresh();
    for (let i = 0; i < 60 && shown().length !== Math.min(expected.length, shown().length || 1); i++) await phone.rest();
    await this.settled(d, 'Wallet');
    // A long list only draws what is near the screen
    if (expected.length <= 8) {
      for (let i = 0; i < 60 && JSON.stringify(shown()) !== JSON.stringify(expected); i++) await phone.rest();
      expect([d.label, shown()]).toEqual([d.label, expected]);
    }
  }

  private async gigPage(d: Device, world: World, g: Gig, id: string) {
    const { phone } = d;
    const who = d.account.name;
    const mine = g.by === who || g.helper === who;
    const open = g.status === 'PENDING' && g.money === 'PAID';
    if (!mine && !open) return;
    await phone.goHome();
    phone.putAway();
    if (mine) {
      await phone.tap('My gigs');
      await phone.tap(new RegExp(`^${g.by === who ? 'Posted' : 'Helping'} \\(`));
      for (let i = 0; i < 40 && spinning(phone); i++) await phone.rest();
      for (let y = 0; y <= 8000 && !phone.hasButton(g.title); y += 500) {
        if (y) await phone.scrollTo(y);
        else await phone.rest();
      }
      await phone.tap(g.title);
    } else {
      phone.device.tapNotification(id);
    }
    await phone.sees('Requester');
    expect([d.label, g.title, phone.reads(g.title)]).toEqual([d.label, g.title, true]);
    await this.pageShows(d, world, g);
    await this.settled(d, g.title);
    const draft = d.drafts.get(g.title);
    const chat = phone.buttons().find((b) => b.startsWith('Chat with '));
    if (!chat) return;
    // A helper only reads what was said since they took the gig
    const texts = g.chat.filter((m) => g.by === who || m.mine).map((m) => m.text);
    await phone.tap(chat);
    for (let i = 0; i < 100 && !fieldOf(phone, 'Type a message'); i++) await phone.rest();
    const field = () => String(fieldOf(phone, 'Type a message')?.props.value ?? '');
    const shownTexts = async () => {
      const pattern = /^(m|half )\d+ from /;
      const lines =
        texts.length > 8 ? await phone.readThrough(pattern) : phone.lines().filter((l) => pattern.test(l));
      const typed = lines.lastIndexOf(field());
      return lines.filter((_, i) => i !== typed);
    };
    const newestFirst = [...texts].reverse();
    // The API gives times to the millisecond, so two within one may show either way round
    const at = new Map<string, string>(
      database(`SELECT message, date_trunc('milliseconds', "createdAt")::text AS at FROM chat_messages WHERE "orderId" = $1`, [id]).map(
        (m) => [m.message, m.at],
      ),
    );
    const sameInstant = (list: string[]) => list.map((text, i) => [at.get(text), list.filter((t) => at.get(t) === at.get(text)).sort()]);
    let shown = await shownTexts();
    for (let i = 0; i < 40 && JSON.stringify(sameInstant(shown)) !== JSON.stringify(sameInstant(newestFirst)); i++) {
      await phone.rest();
      shown = await shownTexts();
    }
    expect([g.title, d.label, sameInstant(shown)]).toEqual([g.title, d.label, sameInstant(newestFirst)]);
    // What was typed and never sent is still there
    if (draft) expect([g.title, d.label, field().includes(draft)]).toEqual([g.title, d.label, true]);
    // Nothing that was stored is offered for sending again
    for (const text of texts) expect([g.title, d.label, field().split('\n')]).not.toEqual([g.title, d.label, expect.arrayContaining([text])]);
    await this.settled(d, `the chat of ${g.title}`);
  }
}

test.each(SEEDS)(`anything goes for ${STEPS} steps (seed %i)`, async (seed: number) => {
  const walk = new Walk(seed);
  try {
    await walk.begin();
    for (walk.step = 1; walk.step <= STEPS; walk.step++) await walk.move();
    await walk.check();
  } catch (error) {
    throw new Error(`Seed ${seed}, step ${walk.step}: ${(error as Error).stack}\n\n${walk.report()}`);
  } finally {
    await walk.end();
  }
}, 900_000);
