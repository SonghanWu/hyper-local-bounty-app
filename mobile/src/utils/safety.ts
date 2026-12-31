import { ActionSheetIOS, Alert, Platform } from 'react-native';
import api from '../services/api';
import { inWords, isLoginExpired } from './showError';

type ReportReason = 'SPAM' | 'INAPPROPRIATE' | 'HARASSMENT' | 'SCAM' | 'SAFETY' | 'OTHER';

export interface Person {
  id: string;
  name: string;
}

interface SafetyTarget {
  /** The other person (requester or helper). */
  userId?: string;
  userName?: string;
  orderId?: string;
  /** Called after the user was blocked, e.g. to leave the screen. */
  onBlocked?: () => unknown;
}

const REASONS: Array<{ label: string; value: ReportReason }> = [
  { label: 'Inappropriate content', value: 'INAPPROPRIATE' },
  { label: 'Harassment', value: 'HARASSMENT' },
  { label: 'Scam or fraud', value: 'SCAM' },
  { label: 'Safety concern', value: 'SAFETY' },
  { label: 'Spam', value: 'SPAM' },
  { label: 'Other', value: 'OTHER' },
];

async function sendReport(target: SafetyTarget, reason: ReportReason) {
  try {
    await api.post('/reports', {
      reportedUserId: target.userId,
      orderId: target.orderId,
      reason,
    });
    Alert.alert('Report sent', 'Thanks. Our team will review it within 24 hours.');
  } catch (error: any) {
    // They may be somewhere else by now, so say who it was about
    const who = target.userName || 'this gig';
    if (!isLoginExpired(error)) Alert.alert('Could not send report', `About your report of ${who}: ${inWords(error)}`);
  }
}

const REASON_TITLE = 'Why are you reporting this?';

function showReasons(target: SafetyTarget) {
  if (Platform.OS === 'ios') {
    const labels = [...REASONS.map((r) => r.label), 'Cancel'];
    ActionSheetIOS.showActionSheetWithOptions(
      { title: REASON_TITLE, options: labels, cancelButtonIndex: labels.length - 1 },
      (index) => {
        if (index < REASONS.length) sendReport(target, REASONS[index].value);
      },
    );
    return;
  }
  showReasonPage(target, 0);
}

// Android's Alert shows at most 3 buttons, so page through the reasons two at a time.
function showReasonPage(target: SafetyTarget, start: number) {
  const page = REASONS.slice(start, start + 2);
  const hasMore = start + 2 < REASONS.length;
  Alert.alert(
    REASON_TITLE,
    undefined,
    [
      ...page.map((r) => ({ text: r.label, onPress: () => sendReport(target, r.value) })),
      hasMore
        ? { text: 'More…', onPress: () => showReasonPage(target, start + 2) }
        : { text: 'Cancel', style: 'cancel' as const },
    ],
    { cancelable: true },
  );
}

function confirmBlock(target: SafetyTarget) {
  if (!target.userId) return;
  const who = target.userName || 'this user';
  Alert.alert(
    `Block ${who}?`,
    "You won't see each other's gigs and can't message each other. You can unblock later. A gig you already have together still goes on, and so does its payment.",
    [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Block',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.post(`/users/${target.userId}/block`);
            Alert.alert('Blocked', `${who} has been blocked.`);
            target.onBlocked?.();
          } catch (error: any) {
            if (!isLoginExpired(error)) Alert.alert('Could not block', `About ${who}: ${inWords(error)}`);
          }
        },
      },
    ],
  );
}

interface SafetyMenu {
  /** Who it can be about, the current other person first. */
  people: Person[];
  orderId: string;
  /** Called after the first of them was blocked, e.g. to leave the screen. */
  onBlocked: () => unknown;
}

/** Report / block menu required by App Store guideline 1.2. */
export function showSafetyMenu(menu: SafetyMenu, start = 0) {
  const { people, orderId, onBlocked } = menu;
  const show = (person?: Person) =>
    showOptions({
      userId: person?.id,
      userName: person?.name,
      orderId,
      onBlocked: person === people[0] ? onBlocked : undefined,
    });
  if (people.length < 2) return show(people[0]);
  // Two at a time, like the reasons on Android
  const hasMore = start + 2 < people.length;
  Alert.alert(
    'Who is this about?',
    undefined,
    [
      ...people.slice(start, start + 2).map((person) => ({ text: person.name, onPress: () => show(person) })),
      hasMore
        ? { text: 'More…', onPress: () => showSafetyMenu(menu, start + 2) }
        : { text: 'Cancel', style: 'cancel' as const },
    ],
    { cancelable: true },
  );
}

function showOptions(target: SafetyTarget) {
  const options: any[] = [{ text: 'Report', onPress: () => showReasons(target) }];
  if (target.userId) {
    options.push({ text: 'Block user', style: 'destructive', onPress: () => confirmBlock(target) });
  }
  options.push({ text: 'Cancel', style: 'cancel' });
  Alert.alert('Options', undefined, options);
}
