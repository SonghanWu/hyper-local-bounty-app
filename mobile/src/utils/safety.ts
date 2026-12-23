import { Alert } from 'react-native';
import api from '../services/api';

type ReportReason = 'SPAM' | 'INAPPROPRIATE' | 'HARASSMENT' | 'SCAM' | 'SAFETY' | 'OTHER';

interface SafetyTarget {
  /** The other person (requester or helper). */
  userId?: string;
  userName?: string;
  orderId?: string;
  /** Called after the user was blocked, e.g. to leave the screen. */
  onBlocked?: () => void;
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
    Alert.alert('Could not send report', error.response?.data?.message || 'Please try again.');
  }
}

function showReasons(target: SafetyTarget) {
  Alert.alert('Why are you reporting this?', undefined, [
    ...REASONS.map((r) => ({ text: r.label, onPress: () => sendReport(target, r.value) })),
    { text: 'Cancel', style: 'cancel' as const },
  ]);
}

function confirmBlock(target: SafetyTarget) {
  if (!target.userId) return;
  const who = target.userName || 'this user';
  Alert.alert(
    `Block ${who}?`,
    "You won't see each other's orders and can't message each other. You can unblock later.",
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
            Alert.alert('Could not block', error.response?.data?.message || 'Please try again.');
          }
        },
      },
    ],
  );
}

/** Report / block menu required by App Store guideline 1.2. */
export function showSafetyMenu(target: SafetyTarget) {
  const options: any[] = [{ text: 'Report', onPress: () => showReasons(target) }];
  if (target.userId) {
    options.push({ text: 'Block user', style: 'destructive', onPress: () => confirmBlock(target) });
  }
  options.push({ text: 'Cancel', style: 'cancel' });
  Alert.alert('Options', undefined, options);
}
