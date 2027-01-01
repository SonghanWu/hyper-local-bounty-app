/** What was being typed when the phone closed the app, and the moments in which it could get lost or come back too often. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../src/services/api';
import { chatDrafts, chattingWith, keepText, resetDrafts, restoreDrafts } from '../src/services/chat-drafts';
import { newGigWords } from '../src/services/interrupted-edits';
import { unfinishedGig } from '../src/services/unfinished-gig';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(async () => 't'), deleteItemAsync: jest.fn(), setItemAsync: jest.fn() }));
jest.mock('expo-notifications', () => ({ setNotificationHandler: jest.fn() }));
jest.mock('expo-location', () => ({}));

const TYPED = { title: 'Find my ring ', description: 'Gold', reward: '20' };
const EMPTY = { title: '', description: '', reward: '' };
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
const stored = async (key: string) => JSON.parse((await AsyncStorage.getItem(key)) ?? 'null')?.of ?? null;
const startAgain = () => (newGigWords.reset(), resetDrafts());

beforeEach(async () => {
  await AsyncStorage.clear();
  await AsyncStorage.setItem('user', '{"id":"ann"}');
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  startAgain();
});

describe('a gig sent just before the app was closed', () => {
  let answer: (order: object | null) => void;
  beforeEach(async () => {
    newGigWords.keep(TYPED);
    await settled();
    startAgain();
    await unfinishedGig.keep({ id: 'g1', content: JSON.stringify({ title: 'Find my ring', description: 'Gold', rewardAmount: 20 }), startedAt: 1 });
    jest.spyOn(api, 'get').mockReturnValue(
      new Promise((resolve, reject) => (answer = (order) => (order ? resolve({ data: { order } }) : reject(new Error('404'))))) as any,
    );
  });

  it('is in the form while the server is asked, and gone once it has it', async () => {
    const asked = newGigWords.restore();
    await settled();
    expect(newGigWords.get()).toEqual(TYPED);
    answer({ id: 'g1' });
    await asked;
    await settled();
    expect(newGigWords.get()).toBeNull();
    expect(await stored('new_gig_words')).toBeNull();
  });

  it('stays if the server never got it', async () => {
    const asked = newGigWords.restore();
    await settled();
    answer(null);
    await asked;
    expect(newGigWords.get()).toEqual(TYPED);
  });

  it('does not come back after it was posted while the server was asked', async () => {
    const asked = newGigWords.restore();
    await settled();
    newGigWords.keep(EMPTY);
    answer(null);
    await asked;
    await settled();
    expect(newGigWords.get()).toBeNull();
    expect(await stored('new_gig_words')).toBeNull();
  });

  it('survives a login that expires while the server is asked', async () => {
    void newGigWords.restore();
    await settled();
    newGigWords.setAside('ann');
    await settled();
    expect(await stored('new_gig_words')).toEqual(TYPED);
    newGigWords.takeBack('ann');
    expect(newGigWords.get()).toEqual(TYPED);
  });
});

it('on a full phone nothing older stays behind: it may have been sent since', async () => {
  keepText('g1 bo', 'On my way');
  keepText('g2 cy', 'Which door?');
  await settled();
  expect((await stored('chat_drafts')).drafts).toHaveLength(2);
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('database or disk is full'));
  keepText('g1 bo', '');
  await settled();
  resetDrafts();
  await restoreDrafts();
  expect(chatDrafts.get('g1 bo')).toBeUndefined();
});

it('is in the field before the server says who is in the chat', async () => {
  chattingWith.set('g1', 'bo');
  keepText('g1 bo', 'On my way');
  await settled();
  resetDrafts();
  await restoreDrafts();
  expect(chatDrafts.get(`g1 ${chattingWith.get('g1')}`)).toBe('On my way');
});

it('is given back once, and not to someone else', async () => {
  keepText('g1 bo', 'On my way');
  await settled();
  resetDrafts();
  await AsyncStorage.setItem('user', '{"id":"eve"}');
  await restoreDrafts();
  expect(chatDrafts.size).toBe(0);
  expect(await stored('chat_drafts')).toBeNull();
});
