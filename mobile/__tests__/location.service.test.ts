import * as Location from 'expo-location';
import { distanceBetween } from '../src/utils/distance';

jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3, High: 4 },
  getCurrentPositionAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  hasServicesEnabledAsync: jest.fn(),
  requestForegroundPermissionsAsync: jest.fn(),
  watchPositionAsync: jest.fn(),
}));
const mockKept = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: async (key: string) => mockKept.get(key) ?? null,
    setItem: async (key: string, value: string) => void mockKept.set(key, value),
    removeItem: async (key: string) => void mockKept.delete(key),
  },
}));
const mockSocket = { updateLocation: jest.fn(), getConnectionStatus: jest.fn(), on: jest.fn(), off: jest.fn() };
jest.mock('../src/services/websocket.service', () => ({ __esModule: true, default: mockSocket }));
jest.mock('../src/services/geofencing.service', () => ({ __esModule: true, default: { checkLocation: jest.fn(), seenAt: jest.fn() } }));

const gps = Location.getCurrentPositionAsync as jest.Mock;
const lastKnown = Location.getLastKnownPositionAsync as jest.Mock;
const at = (latitude: number, timestamp = Date.now()) => ({
  coords: { latitude, longitude: -73.96, accuracy: 10 },
  timestamp,
});

let service: typeof import('../src/services/location.service').default;
beforeEach(() => {
  jest.resetAllMocks();
  mockKept.clear();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.isolateModules(() => (service = require('../src/services/location.service').default));
});

it('gives the last known position at once and the fresh one when GPS has it', async () => {
  let fix = (_: unknown) => {};
  gps.mockReturnValue(new Promise((resolve) => (fix = resolve)));
  lastKnown.mockResolvedValue(at(40.1));
  const seen: unknown[] = [];
  const first = await service.locate((l) => seen.push([l.latitude, !!l.approximate]));
  expect(first).toMatchObject({ latitude: 40.1, approximate: true });
  fix(at(40.2));
  await service.getCurrentLocation();
  expect(seen).toEqual([[40.1, true], [40.2, false]]);
});

it('never replaces a fresh position with an older one', async () => {
  gps.mockResolvedValue(at(40.2));
  lastKnown.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(at(40.1)), 20)));
  const seen: number[] = [];
  expect((await service.locate((l) => seen.push(l.latitude)))?.latitude).toBe(40.2);
  expect(seen).toEqual([40.2]);
});

it('waits for GPS when there is no last known position', async () => {
  gps.mockResolvedValue(at(40.2));
  lastKnown.mockRejectedValue(new Error('no provider'));
  expect((await service.locate(() => {}))?.latitude).toBe(40.2);
});

it('keeps the last known position when GPS finds nothing', async () => {
  gps.mockRejectedValue(new Error('Current location is unavailable'));
  lastKnown.mockResolvedValue(at(40.1));
  expect((await service.locate(() => {}))?.latitude).toBe(40.1);
  expect(await service.getCurrentLocation()).toBeNull();
});

describe('a phone last used hours ago', () => {
  const HOUR = 60 * 60 * 1000;
  /** Exact and rough positions arrive when told to. */
  const phone = () => {
    const give: Record<number, (l: unknown) => void> = {};
    gps.mockImplementation(({ accuracy }) => new Promise((resolve) => (give[accuracy] = resolve)));
    return { rough: (l: unknown) => give[3](l), exact: (l: unknown) => give[4](l) };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('shows the old position at once, then the rough one, then the exact one', async () => {
    const { rough, exact } = phone();
    lastKnown.mockResolvedValue(at(40.1, Date.now() - 20 * HOUR));
    const seen: unknown[] = [];
    const first = await service.locate((l) => seen.push([l.latitude, !!l.approximate]));
    expect(first?.latitude).toBe(40.1);
    rough(at(40.2));
    await settle();
    exact(at(40.3));
    await settle();
    expect(seen).toEqual([[40.1, true], [40.2, true], [40.3, false]]);
    expect(lastKnown.mock.calls[0][0].maxAge).toBe(24 * HOUR);
  });

  it('without any old position, the rough one is enough to start with', async () => {
    const { rough } = phone();
    lastKnown.mockResolvedValue(null);
    const first = service.locate(() => {});
    await settle();
    rough(at(40.2));
    expect(await first).toMatchObject({ latitude: 40.2, approximate: true });
  });

  it('a rough position that comes after the exact one is dropped', async () => {
    const { rough, exact } = phone();
    lastKnown.mockResolvedValue(null);
    const seen: number[] = [];
    const first = service.locate((l) => seen.push(l.latitude));
    await settle();
    exact(at(40.3));
    expect((await first)?.latitude).toBe(40.3);
    rough(at(40.2));
    await settle();
    expect(seen).toEqual([40.3]);
  });
});

it('asks GPS once for screens that ask at the same time, and again later', async () => {
  gps.mockImplementation(async () => at(40.2));
  await Promise.all([service.getCurrentLocation(), service.getCurrentLocation()]);
  expect(gps).toHaveBeenCalledTimes(1);
  await service.getCurrentLocation();
  expect(gps).toHaveBeenCalledTimes(2);
});

it('forgets a position after an hour', async () => {
  gps.mockResolvedValue(at(40.2, Date.now() - 61 * 60 * 1000));
  await service.getCurrentLocation();
  expect(service.getLatest()).toBeNull();
});

it('the next screen starts where the phone was seen last, by GPS or while a map followed it', async () => {
  let move: (location: object) => void = () => {};
  (Location.getForegroundPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'granted' });
  (Location.hasServicesEnabledAsync as jest.Mock).mockResolvedValue(true);
  (Location.watchPositionAsync as jest.Mock).mockImplementation(async (_options, callback) => {
    move = callback;
    return { remove: jest.fn() };
  });
  const now = Date.now();
  gps.mockResolvedValue(at(40.2, now - 60_000));
  await service.getCurrentLocation();
  await service.follow(() => {});
  move(at(40.3, now - 30_000));
  expect(service.getLatest()).toMatchObject({ latitude: 40.3, approximate: true });
  gps.mockResolvedValue(at(40.4, now));
  await service.getCurrentLocation();
  expect(service.getLatest()).toMatchObject({ latitude: 40.4, approximate: true });
});

it('measures distances', () => {
  const here = { latitude: 40.8075, longitude: -73.9626 };
  expect(distanceBetween(here, here)).toBe(0);
  expect(distanceBetween(here, { ...here, latitude: 41.8075 })).toBeCloseTo(111195, -1);
});

describe('sharing the location', () => {
  let move: (location: object) => void;
  const remove = jest.fn();
  const sent = () => mockSocket.updateLocation.mock.calls.map(([latitude]) => latitude);
  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    (Location.requestForegroundPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'granted' });
    (Location.watchPositionAsync as jest.Mock).mockImplementation(async (_options, callback) => {
      move = callback;
      return { remove };
    });
    mockSocket.updateLocation.mockResolvedValue(true);
    mockSocket.getConnectionStatus.mockReturnValue(true);
    (Location.hasServicesEnabledAsync as jest.Mock).mockResolvedValue(true);
    await service.startTracking();
  });
  afterEach(() => jest.useRealTimers());

  it('sends one position every five seconds, and the newest is never lost', async () => {
    move(at(40.1));
    await pass(1000);
    move(at(40.2));
    move(at(40.3));
    await pass(3900);
    expect(sent()).toEqual([40.1]);
    await pass(200);
    expect(sent()).toEqual([40.1, 40.3]);
  });

  it('repeats the position of a phone that lies still before the server forgets it', async () => {
    move(at(40.1));
    await pass(29 * 60_000);
    expect(sent()).toEqual([40.1, 40.1, 40.1]);
  });

  it("doesn't repeat it while the phone's location is off: they may have gone anywhere", async () => {
    move(at(40.1));
    await pass(1000);
    (Location.hasServicesEnabledAsync as jest.Mock).mockResolvedValue(false);
    const [, handleConnect] = mockSocket.on.mock.calls.find(([event]) => event === 'connect')!;
    handleConnect();
    await pass(45 * 60_000);
    expect(sent()).toEqual([40.1]);
    (Location.hasServicesEnabledAsync as jest.Mock).mockResolvedValue(true);
    await pass(10 * 60_000);
    expect(sent()).toEqual([40.1, 40.1]);
  });

  it('sends the position again on a new connection, which starts without one', async () => {
    move(at(40.1));
    await pass(6000);
    const [, handleConnect] = mockSocket.on.mock.calls.find(([event]) => event === 'connect')!;
    handleConnect();
    await pass(0);
    expect(sent()).toEqual([40.1, 40.1]);
  });

  it('tries again when the server did not take it, but waits for the connection when there is none', async () => {
    mockSocket.updateLocation.mockResolvedValueOnce(false);
    move(at(40.1));
    await pass(5000);
    expect(sent()).toEqual([40.1, 40.1]);
    mockSocket.updateLocation.mockResolvedValue(false);
    mockSocket.getConnectionStatus.mockReturnValue(false);
    move(at(40.2));
    await pass(60_000);
    expect(sent()).toEqual([40.1, 40.1, 40.2]);
  });

  it('sends nothing more once switched off', async () => {
    move(at(40.1));
    await pass(1000);
    move(at(40.2));
    await service.stopTracking();
    await pass(60 * 60_000);
    expect(sent()).toEqual([40.1]);
    expect(mockSocket.off).toHaveBeenCalledWith('connect', expect.any(Function));
  });
});
