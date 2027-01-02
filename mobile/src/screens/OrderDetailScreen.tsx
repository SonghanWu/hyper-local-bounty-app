import React, { useEffect, useRef, useState } from 'react';
import { Alert, AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import { me } from '../services/me';
import { currentLogin } from '../services/login';
import api from '../services/api';
import { isConfirming, payForOrder, promptPayoutSetup, getPaymentsConfig, PaymentsConfig } from '../services/payments';
import { keyedAlert } from '../utils/alerts';
import { openInMaps } from '../utils/links';
import { handleEmailNotVerified } from '../utils/verifyEmail';
import { followGig } from '../utils/followGig';
import { showSafetyMenu } from '../utils/safety';
import websocketService from '../services/websocket.service';
import geofencingService from '../services/geofencing.service';
import notificationService from '../services/notification.service';
import { formatTimestamp } from '../utils/dateFormatter';
import { formatMoney } from '../utils/format';
import GigFormSheet, { GigDraft } from '../components/GigFormSheet';
import { NewStamps } from '../components/Stamps';
import { Button, Coin, Loading, Message, StatusPill, useAnnounce, useLargeText } from '../components/ui';
import { colors, fonts, radius, type } from '../theme';
import { cameBack, helperShare } from '../utils/reward';
import { serverNow } from '../utils/serverClock';
import { inWords, isAnswerLost, isLoginExpired, showError } from '../utils/showError';

type OrderDetailScreenNavigationProp = NativeStackNavigationProp<
  RootStackParamList,
  'OrderDetail'
>;
type OrderDetailScreenRouteProp = RouteProp<RootStackParamList, 'OrderDetail'>;

interface Props {
  navigation: OrderDetailScreenNavigationProp;
  route: OrderDetailScreenRouteProp;
}

interface OrderDetail {
  id: string;
  title: string;
  description: string;
  rewardAmount: number | string;
  status: string;
  paymentStatus?: string;
  latitude: number | string;
  longitude: number | string;
  /** Only the two people involved are told the exact place. */
  isApproximate?: boolean;
  createdAt: string;
  acceptedAt?: string;
  cancelRequestedAt?: string | null;
  cancelDeclinedAt?: string | null;
  doneAt?: string | null;
  disputedAt?: string | null;
  /** When these happened at first, if the time to answer started again after a bank review */
  cancelledAt?: string | null;
  /** When an open gig is refunded by itself. Only its requester gets this. */
  openUntil?: string | null;
  happenedAt?: Partial<Record<'doneAt' | 'cancelRequestedAt' | 'disputedAt' | 'cancelDeclinedAt', string>> | null;
  /** PinGig took it down */
  removedAt?: string | null;
  chargebackAt?: string | null;
  returnedAt?: string | null;
  stripeTransferReversalId?: string | null;
  refundFailedAt?: string | null;
  bankReturnedCents?: number | null;
  bankReturnedAt?: string | null;
  isDemo?: boolean;
  completedAt?: string;
  requester: {
    id: string;
    name: string;
    email: string;
  };
  helper?: {
    id: string;
    name: string;
    email: string;
  };
  /** For the requester: who wrote to them and then dropped out, latest first. */
  earlierHelpers?: Array<{ id: string; name: string }>;
  /** In a dispute: neither of them can write in the chat. */
  isChatClosed?: boolean;
}

const RETRY_MS = 5000;
const STALE = "Couldn't refresh. This may be out of date.";
const HOUR_MS = 60 * 60 * 1000;
/** For a deadline: "Dec 25, 2026, 5:37 PM" */
const hoursAfter = (since: string | null | undefined, hours: number) =>
  formatTimestamp(new Date(new Date(since!).getTime() + hours * HOUR_MS).toISOString());
const ABOUT_WHERE = 'Shows about where it is. You get the exact place when you accept.';

const CANT_CANCEL_YET = "The requester's bank is reviewing this payment, so the gig can't be cancelled until it decides.";

export default function OrderDetailScreen({ navigation, route }: Props) {
  const { orderId } = route.params;
  const insets = useSafeAreaInsets();
  const largeText = useLargeText();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [stale, setStale] = useState(false);
  useAnnounce(stale && STALE);
  /** Why there is nothing to show yet, after a tapped notification. */
  const [unreachable, setUnreachable] = useState('');
  const [currentUserId, setCurrentUserId] = useState('');
  /** The gigs something is being done to. A tapped notification can put another one here meanwhile. */
  const [processing, setProcessing] = useState<string[]>([]);
  const isProcessing = processing.includes(orderId);
  const [payments, setPayments] = useState<PaymentsConfig | null>(null);

  const [showEditForm, setShowEditForm] = useState(false);
  const shownId = useRef(orderId);
  /** The gig that can be read on screen already. */
  const loadedId = useRef('');
  /** The news that this gig is cancelled came while their own tap was on its way. */
  const heardCancelled = useRef(false);
  const onScreen = useRef(true);
  const retry = useRef<ReturnType<typeof setTimeout>>(undefined);
  // An answer that took longer must not replace a newer one
  const [asked, shown] = [useRef(0), useRef(0)];

  const loadOrderDetail = async ({ mayBeGone = false, quietly = false } = {}) => {
    // Another gig has taken its place on this screen
    if (shownId.current && shownId.current !== orderId) return;
    clearTimeout(retry.current);
    const request = ++asked.current;
    setIsLoading(true);
    const askedAt = geofencingService.now();
    try {
      const response = await api.get(`/orders/${orderId}`);
      const { id: userId } = await me();
      // A tapped notification may have put another gig on this screen meanwhile
      if (shownId.current !== orderId || request < shown.current) return;
      shown.current = request;
      if (response.data.success) {
        setCurrentUserId(userId);
        setOrder(response.data.order);
        setStale(false);
        setUnreachable('');
        loadedId.current = orderId;
        if (navigation.isFocused() && AppState.currentState !== 'background') notificationService.clearShownAbout(orderId, 'gig');
        // It may have been ended by the other person, or by the 48-hour timeout
        followGig(response.data.order, userId, askedAt);
        // Paid on this phone, and the server will hear of it any moment
        if (response.data.order.paymentStatus === 'REQUIRES_PAYMENT' && isConfirming(orderId) && onScreen.current) {
          retry.current = setTimeout(() => loadOrderDetail({ quietly: true }), RETRY_MS);
        }
      }
    } catch (error: any) {
      if (shownId.current !== orderId || !onScreen.current) return;
      // A later request has been answered already
      if (request < shown.current) return;
      const gone = error.response?.status === 404;
      // Said once, even if the gig was being loaded twice
      if (gone) shownId.current = '';
      if (!gone && !isLoginExpired(error) && (quietly || loadedId.current === orderId)) {
        // What is on screen may be out of date, so keep trying
        if (onScreen.current) retry.current = setTimeout(() => loadOrderDetail({ quietly: true }), RETRY_MS);
        if (loadedId.current === orderId) setStale(true);
        // Nothing to show yet: still loading, not "not found"
        return setIsLoading(loadedId.current !== orderId);
      }
      // The phone may have been picked up for this news, with no signal yet. Back in a list, they would have to find it
      if (!quietly && route.params.tappedAt && isAnswerLost(error)) {
        setUnreachable(inWords(error));
        retry.current = setTimeout(() => loadOrderDetail({ quietly: true }), RETRY_MS);
        return;
      }
      if (gone && quietly && !mayBeGone) {
        Alert.alert('No longer available', 'This gig was taken by someone else or cancelled.');
      } else if (!gone || !mayBeGone) {
        showError("Couldn't load this gig", error);
      }
      if (!isLoginExpired(error)) navigation.goBack();
    }
    setIsLoading(false);
  };

  useEffect(() => {
    shownId.current = orderId;
    loadedId.current = '';
    setOrder(null);
    setStale(false);
    setUnreachable('');
    setShowEditForm(false);
    loadOrderDetail();

    // WebSocket listener for order status updates
    const handleOrderUpdate = (data: any) => {
      if (data.orderId === orderId) {
        // Reload order detail when status changes
        loadOrderDetail();
        // A step on the way is old once there is newer. Anything else is about money
        const steps = ['ACCEPTED', 'PENDING', 'DONE', 'DISPUTED', 'CANCEL_REQUESTED', 'CANCEL_DECLINED'];
        const lasting = !steps.includes(data.status);
        if (data.status === 'CANCELLED') heardCancelled.current = true;
        keyedAlert('Gig updated', data.message, { key: `gig:${orderId}`, lasting });
      }
    };

    // Whatever happened while there was no connection was not announced here
    const handleConnect = () => {
      if (loadedId.current === orderId) loadOrderDetail({ quietly: true });
    };

    onScreen.current = true;
    websocketService.on('order_accepted', handleOrderUpdate);
    websocketService.on('connect', handleConnect);

    return () => {
      onScreen.current = false;
      clearTimeout(retry.current);
      websocketService.off('order_accepted', handleOrderUpdate);
      websocketService.off('connect', handleConnect);
    };
  }, [orderId]);

  // Nobody should say yes to a gig without having read what they get for it
  useEffect(() => {
    let hasLeft = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    const ask = () =>
      getPaymentsConfig().then(
        (config) => !hasLeft && setPayments(config),
        () => {
          if (!hasLeft) again = setTimeout(ask, RETRY_MS);
        },
      );
    ask();
    return () => {
      hasLeft = true;
      clearTimeout(again);
    };
  }, []);

  // A lot can have happened while the app was in the background, and a tapped
  // notification may be about the gig that is already open
  const { tappedAt } = route.params;
  useEffect(() => {
    // Another gig, or the first one, is being loaded already
    if (tappedAt && order?.id === orderId) loadOrderDetail({ quietly: true });
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') loadOrderDetail({ quietly: true });
    });
    return () => appState.remove();
  }, [orderId, tappedAt]);

  const started = () => setProcessing((ids) => [...ids, orderId]);
  const finished = () => setProcessing((ids) => ids.filter((id) => id !== orderId));
  const isStillThere = () => onScreen.current && shownId.current === orderId && navigation.isFocused();
  /** This page goes when its login ends, but what it waits for can still come. */
  const login = useRef(currentLogin()).current;
  /** By the time the server answers, they may be looking at another gig, or someone else has logged in. */
  const tell = (title: string, message = '') => {
    if (login !== currentLogin()) return;
    Alert.alert(title, isStillThere() ? message || undefined : `About "${order?.title}"${message && `: ${message}`}`);
  };
  const tellFailed = (title: string, error: any) => {
    if (!isLoginExpired(error)) tell(title, inWords(error));
  };

  /** Added wherever a real gig would move money. */
  const practice = order?.isDemo ? ' This is a practice gig, so no real money moves.' : '';

  const handleAcceptOrder = async () => {
    if (!order) return;

    const earns =
      isPaidOrder && helperEarns && payments
        ? `You receive ${helperEarns} after PinGig's ${payments.platformFeePercentage}% fee. `
        : '';
    Alert.alert('Accept this gig?', `${earns}The requester is told that you are on it.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Accept',
        onPress: async () => {
          started();
          try {
            const response = await api.post(`/orders/${orderId}/accept`, {
              // What they are saying yes to
              title: order.title,
              description: order.description ?? '',
              rewardAmount: Number(order.rewardAmount),
            });
            if (response.data.success) {
              tell('Gig accepted', 'Use the chat to agree on the details.');
              // Reload order detail (which will auto-start geofencing)
              await loadOrderDetail();
            }
          } catch (error: any) {
            const elsewhere = () =>
              isStillThere()
                ? undefined
                : { title: order.title, open: () => navigation.navigate('OrderDetail', { orderId }, { pop: true }) };
            if (error.response?.data?.error === 'PAYOUTS_NOT_SET_UP') {
              await promptPayoutSetup(elsewhere);
            } else if (!handleEmailNotVerified(error, navigation, elsewhere())) {
              tellFailed('Could not accept this gig', error);
              // Most likely it was taken or cancelled in the meantime
              if (error.response?.status === 400) await loadOrderDetail({ mayBeGone: true });
              // or it went through, and only the answer was lost
              else if (!isLoginExpired(error)) await loadOrderDetail({ quietly: true });
            }
          }
          finished();
        },
      },
    ]);
  };

  const handlePay = async () => {
    if (!order) return;
    started();
    const result = await payForOrder(order.id, isStillThere, order.title);
    if (result === 'paid' || result === 'confirming') {
      await loadOrderDetail();
      tell(
        'Payment received',
        result === 'paid'
          ? 'Your gig will be visible to helpers in a moment.'
          : 'It is being confirmed. Helpers can see your gig as soon as it is.',
      );
    } else if (result === 'gig cancelled') {
      await loadOrderDetail();
      tell('Gig cancelled', 'It was cancelled while you were paying, so your payment is refunded to your card.');
    } else {
      // It may have been cancelled or paid on another phone
      await loadOrderDetail({ quietly: true });
    }
    finished();
  };

  const handleCompleteOrder = async () => {
    if (!order) return;
    // The server would only refuse
    if (order.chargebackAt) {
      return tell('Payment on hold', "Your bank is reviewing this payment, so the reward can't be released until it decides.");
    }

    Alert.alert(
      'Is the work done?',
      // The page behind it can change to another gig, by a tapped notification
      `This releases the reward for "${order.title}" to ${order.helper?.name ?? 'your helper'}.${practice}`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Complete',
          onPress: async () => {
            started();
            try {
              // Who they are saying yes to
              const response = await api.post(`/orders/${orderId}/complete`, { helperId: order.helper?.id });
              if (response.data.success) {
                // Stop geofencing monitoring
                geofencingService.stopMonitoring(orderId);

                tell('Gig completed', `Your helper gets the reward.${practice}`);
                await loadOrderDetail();
              }
            } catch (error: any) {
              tellFailed('Could not complete this gig', error);
              // It may have gone through all the same
              if (!isLoginExpired(error)) await loadOrderDetail({ quietly: true });
            }
            finished();
          },
        },
      ]
    );
  };

  const handleCancelOrder = async () => {
    if (!order) return;

    const asksHelper = order.requester.id === currentUserId && order.status === 'ACCEPTED';
    const dropsOut = isHelper && order.status === 'ACCEPTED' && !order.disputedAt && !order.cancelRequestedAt;
    const isPaidFor = order.paymentStatus === 'PAID';
    const givesUp = isHelper && order.status === 'ACCEPTED' && !dropsOut;
    if (givesUp && order.chargebackAt) return tell('Payment on hold', CANT_CANCEL_YET);
    const question = asksHelper && order.chargebackAt
      ? 'Your helper is asked to agree. Your bank is reviewing this payment, so nothing is cancelled or refunded until it decides.'
      : givesUp
      ? 'The requester is refunded and you will not be paid for this gig.'
      : dropsOut
      ? order.chargebackAt
        ? "You won't be paid, and the gig is cancelled."
        : "You won't be paid, and the gig opens again for other helpers."
      : asksHelper
      ? 'Your helper may already be working on this, so they need to agree. If they don\'t respond within 48 hours, the gig is cancelled and you are refunded.'
      : isPaidFor
      ? 'This gig will be closed and your payment refunded to your card. Banks take a few days to show it.'
      : order.paymentStatus === 'REQUIRES_PAYMENT' && isConfirming(order.id)
      ? 'This gig will be closed. If your card is charged, you are refunded.'
      : 'This gig will be closed.';
    // What the question promises; the server refuses if it would now do something else
    const outcome = asksHelper ? 'ASKED' : dropsOut && !order.chargebackAt ? 'REOPENED' : 'CANCELLED';
    Alert.alert(dropsOut ? 'Drop out of this gig?' : 'Cancel this gig?', question + practice, [
      { text: 'Keep it', style: 'cancel' },
      {
        text: dropsOut ? 'Drop out' : 'Cancel gig',
        style: 'destructive',
        onPress: async () => {
          started();
          heardCancelled.current = false;
          try {
            const response = await api.post(`/orders/${orderId}/cancel`, { outcome });
            if (response.data.success) {
              if (response.data.order.status === 'ACCEPTED') {
                // The helper may have agreed before this answer got here
                if (!heardCancelled.current) tell(
                  'Cancellation requested',
                  response.data.order.chargebackAt
                    ? 'We told your helper. This is settled once your bank has decided.'
                    : 'We asked your helper. They have 48 hours to respond.',
                );
              } else {
                geofencingService.stopMonitoring(orderId);
                tell(dropsOut ? 'You dropped out' : 'Gig cancelled');
              }
              await loadOrderDetail({ mayBeGone: dropsOut });
            }
          } catch (error: any) {
            tellFailed('Could not cancel this gig', error);
            // It may have gone through all the same
            if (!isLoginExpired(error)) await loadOrderDetail({ quietly: true, mayBeGone: dropsOut });
          }
          finished();
        },
      },
    ]);
  };

  const confirmAndPost = (
    path: 'mark-done' | 'dispute',
    title: string,
    message: string,
    action: string,
  ) => {
    Alert.alert(title, message, [
      { text: 'Back', style: 'cancel' },
      {
        text: action,
        onPress: async () => {
          started();
          let failed = false;
          try {
            // Another helper may have taken over while the question was up
            await api.post(`/orders/${orderId}/${path}`, path === 'dispute' ? { helperId: order?.helper?.id } : undefined);
          } catch (error: any) {
            failed = true;
            tellFailed(path === 'dispute' ? 'Could not report the problem' : 'Could not mark this gig as done', error);
          }
          await loadOrderDetail({ quietly: failed });
          finished();
        },
      },
    ]);
  };

  const handleMarkDone = () =>
    confirmAndPost(
      'mark-done',
      'Work finished?',
      order?.chargebackAt
        ? 'We ask the requester to confirm. Payment stays on hold while their bank reviews it.'
        : `We ask the requester to confirm. If they don't respond within 72 hours, you are paid automatically.${practice}`,
      'Mark as done',
    );

  const handleDispute = () =>
    confirmAndPost(
      'dispute',
      'Report a problem?',
      'Use this if the work was not done as agreed. Payment is put on hold until you agree with your helper or PinGig settles it.',
      'Report problem',
    );

  const answerCancelRequest = (answer: 'approve' | 'decline') => {
    const approve = answer === 'approve';
    if (approve && order?.chargebackAt) return tell('Payment on hold', CANT_CANCEL_YET);
    Alert.alert(
      approve ? 'Agree to cancel?' : 'Decline cancellation?',
      approve
        ? `The requester is refunded and you will not be paid for this gig.${practice}`
        : 'The gig stays open. If you can\'t agree with the requester, PinGig will settle it.',
      [
        { text: 'Back', style: 'cancel' },
        {
          text: approve ? 'Agree' : 'Decline',
          style: approve ? 'destructive' : 'default',
          onPress: async () => {
            started();
            let failed = false;
            try {
              await api.post(`/orders/${orderId}/cancel-request/${answer}`);
              if (approve) geofencingService.stopMonitoring(orderId);
            } catch (error: any) {
              failed = true;
              tellFailed(approve ? 'Could not cancel this gig' : 'Could not decline', error);
            }
            await loadOrderDetail({ quietly: failed });
            finished();
          },
        },
      ],
    );
  };

  const handleEditOrder = async (_: GigDraft, changed: Partial<GigDraft>): Promise<boolean> => {
    started();
    let saved = false;
    try {
      // Whether the form said that saving opens the gig again
      await api.put(`/orders/${orderId}`, { ...changed, reopens: order?.status === 'CANCELLED' });
      saved = true;
      if (shownId.current === orderId) setShowEditForm(false);
    } catch (error: any) {
      tellFailed('Could not save your changes', error);
    }
    // Also after an error: they may have been saved, or a helper took the gig
    const reloaded = loadOrderDetail({ quietly: true }).then(finished);
    // A saved form must hear so at once, or what was typed is kept as unsaved
    if (!saved) await reloaded;
    return saved;
  };

  if (unreachable && !order) {
    return (
      <View style={styles.screen}>
        <Message icon="cloud-offline-outline" title="Couldn't load this gig" body={unreachable} problem>
          <Button
            label="Try again"
            onPress={() => {
              setUnreachable('');
              loadOrderDetail();
            }}
          />
        </Message>
      </View>
    );
  }

  if (isLoading && !order) {
    return (
      <View style={styles.screen}>
        <Loading />
      </View>
    );
  }

  if (!order) {
    return (
      <View style={styles.screen}>
        <Message icon="help-circle-outline" title="Gig not found" body="It may have been removed." problem>
          <Button label="Go back" onPress={() => navigation.goBack()} />
        </Message>
      </View>
    );
  }

  // Role-based permissions
  const isRequester = order.requester.id === currentUserId;
  const isHelper = order.helper?.id === currentUserId;
  const canAccept = !isRequester && order.status === 'PENDING';
  const canComplete = isRequester && order.status === 'ACCEPTED';
  const cancelPending =
    order.status === 'ACCEPTED' && !!order.cancelRequestedAt && !order.cancelDeclinedAt;
  const disputed = order.status === 'ACCEPTED' && !!order.disputedAt;
  const unpaid = order.paymentStatus === 'REQUIRES_PAYMENT';
  const confirming = unpaid && isConfirming(order.id);
  const awaitingConfirmation = order.status === 'ACCEPTED' && !!order.doneAt && !disputed;
  const canMarkDone =
    isHelper && order.status === 'ACCEPTED' && !order.doneAt && !order.cancelRequestedAt;
  const cancelDeclined = order.status === 'ACCEPTED' && !!order.cancelDeclinedAt;
  // While a request is open the helper answers it instead, and the requester waits
  const canCancel =
    (isRequester || isHelper) &&
    !cancelPending &&
    !(isRequester && (cancelDeclined || awaitingConfirmation || disputed)) &&
    order.status !== 'COMPLETED' &&
    order.status !== 'CANCELLED';
  const isPaidOrder = !!order.paymentStatus && order.paymentStatus !== 'NOT_REQUIRED';
  const canPay = isRequester && order.status === 'PENDING' && unpaid && !confirming;
  const canEdit =
    isRequester &&
    (order.status === 'PENDING' || (order.status === 'CANCELLED' &&
        !isPaidOrder &&
        !order.removedAt &&
        // One from before card payments can't be opened again, only posted anew
        (!!order.isDemo || !payments?.enabled)));
  // Also afterwards: someone may have left something behind, or wants to object to a decision
  const wasDisputed = !!order.disputedAt || !!order.cancelDeclinedAt;
  const canChat =
    (isRequester || isHelper) && !!order.helper && (['ACCEPTED', 'COMPLETED'].includes(order.status) || (order.status === 'CANCELLED' && wasDisputed));

  // Convert latitude/longitude to numbers (PostgreSQL decimal returns as string)
  const latitude = typeof order.latitude === 'string' ? parseFloat(order.latitude) : order.latitude;
  const longitude = typeof order.longitude === 'string' ? parseFloat(order.longitude) : order.longitude;

  const others = isRequester
    ? [...(order.helper ? [order.helper] : []), ...(order.earlierHelpers ?? [])]
    : [order.requester];
  const helperEarns = payments
    ? `$${helperShare(Number(order.rewardAmount), payments.platformFeePercentage).toFixed(2)}`
    : null;

  // A held gig is not judged until the bank is done
  const explain = order.isChatClosed ? 'Email team@pin-gig.com what happened' : 'Explain what happened in the chat';
  /** Until the day is over. After a bank review, or while a person decides, it can be long past. */
  const explainBy = (since?: string | null) =>
    serverNow() < new Date(since!).getTime() + 24 * HOUR_MS
      ? `${explain} by ${hoursAfter(since, 24)}; PinGig then reviews both sides and decides.`
      : `${explain}. PinGig reviews both sides and decides.`;
  const afterBank = `PinGig settles this after ${isRequester ? 'your' : "the requester's"} bank has decided. ${explain}. Questions: team@pin-gig.com.`;

  // What this gig is waiting for, most urgent first
  const notices: Array<{ title: string; body: string; urgent?: boolean }> = [];
  if (order.status === 'ACCEPTED' && order.chargebackAt) {
    notices.push({
      title: 'Payment on hold',
      body: isRequester
        ? "Your bank is reviewing this payment, so it can't be paid out or refunded yet. Questions: team@pin-gig.com."
        : `The requester's bank is reviewing this payment, so it can't be paid out or refunded yet. ${order.doneAt ? '' : 'Please pause the work. '}Questions: team@pin-gig.com.`,
      urgent: true,
    });
  }
  if (order.status === 'PENDING' && confirming) {
    notices.push({
      title: 'Confirming your payment',
      body: 'Helpers can see your gig as soon as it is confirmed. You don\'t need to pay again.',
    });
  }
  if (order.status === 'PENDING' && order.openUntil) {
    notices.push({
      title: 'Open to helpers nearby',
      body: serverNow() < new Date(order.openUntil).getTime()
        ? `If nobody takes it by ${formatTimestamp(order.openUntil)}, it is cancelled and you get a full refund.`
        : 'Nobody took it within 30 days, so it is being cancelled and you get a full refund.',
    });
  }
  if (disputed) {
    notices.push({
      title: 'Problem reported',
      body: order.chargebackAt
        ? afterBank
        : `Payment is on hold. ${explainBy(order.disputedAt)} Questions: team@pin-gig.com.`,
      urgent: true,
    });
  }
  const isAnswerLate = awaitingConfirmation && serverNow() >= new Date(order.doneAt!).getTime() + 72 * HOUR_MS;
  // The deadlines stand still while the bank decides
  if (awaitingConfirmation && !order.chargebackAt) {
    notices.push(
      isRequester
        ? {
            title: 'Is the work done?',
            body: isAnswerLate
              ? 'Your helper marked this as done. The 72 hours to report a problem are over, so the helper is paid automatically. Questions: team@pin-gig.com.'
              : `Your helper marked this as done. Confirm it or report a problem by ${hoursAfter(order.doneAt, 72)}, or the helper is paid automatically.`,
          }
        : {
            title: 'Waiting for confirmation',
            body: isAnswerLate
              ? "The requester didn't respond, so you are paid automatically. If it takes longer than an hour, check your payouts in Wallet. Questions: team@pin-gig.com."
              : `If the requester doesn't respond by ${hoursAfter(order.doneAt, 72)}, you are paid automatically.`,
          },
    );
  }
  if (cancelDeclined) {
    notices.push({
      title: 'Cancellation declined',
      body: order.chargebackAt
        ? afterBank
        : `${explainBy(order.cancelDeclinedAt)} Questions: team@pin-gig.com.`,
    });
  }
  const isCancelLate =
    cancelPending && !order.chargebackAt && serverNow() >= new Date(order.cancelRequestedAt!).getTime() + 48 * HOUR_MS;
  if (cancelPending) {
    notices.push({
      title: 'Cancellation requested',
      body: order.chargebackAt
        ? `This is settled once ${isRequester ? 'your' : "the requester's"} bank has decided.`
        : isCancelLate
        ? `${isHelper ? 'You' : 'Your helper'} didn't respond within 48 hours, so the gig is cancelled and ${isHelper ? '' : 'you are '}refunded automatically. If it takes longer than an hour, write to team@pin-gig.com.`
        : isHelper
        ? `The requester wants to cancel. If you don't respond by ${hoursAfter(order.cancelRequestedAt, 48)}, the gig is cancelled and refunded.`
        : `Waiting for your helper. If they don't respond by ${hoursAfter(order.cancelRequestedAt, 48)}, the gig is cancelled and you are refunded.`,
    });
  }
  const isOver = order.status === 'COMPLETED' || order.status === 'CANCELLED';
  const back = cameBack(order);
  // Paid by card, or from the wallet; practice gigs involve no money
  const moneyBack =
    (order.paymentStatus === 'REFUNDED' && !order.refundFailedAt) || (!isPaidOrder && !order.isDemo);
  if (isRequester && order.refundFailedAt) {
    notices.push({
      title: "Your refund didn't reach your card",
      body: 'PinGig will arrange another way to return it. Questions: team@pin-gig.com.',
      urgent: true,
    });
  }
  if (order.removedAt) {
    notices.push({
      title: 'Taken down by PinGig',
      body: `This gig breaks our rules${moneyBack ? ', so it was cancelled and the reward refunded' : ', so it was cancelled'}. Questions: team@pin-gig.com.`,
    });
  } else if (order.status === 'CANCELLED' && order.chargebackAt) {
    notices.push({
      title: 'Payment on hold',
      body: `${isRequester ? 'Your' : "The requester's"} bank is reviewing this payment and decides about the money. Questions: team@pin-gig.com.`,
    });
  } else if (order.status === 'CANCELLED' && order.paymentStatus === 'PAID' && isRequester && back < Number(order.rewardAmount)) {
    // Cancelled while their bank looked at the payment. The team refunds it by hand
    notices.push({
      title: 'PinGig still owes you a refund',
      body: back
        ? `$${back.toFixed(2)} of $${Number(order.rewardAmount).toFixed(2)} is back. PinGig returns the rest by hand. Questions: team@pin-gig.com.`
        : 'Your bank finished its review, and PinGig returns your payment by hand. Questions: team@pin-gig.com.',
    });
  } else if (order.status === 'CANCELLED' && order.bankReturnedAt && isHelper) {
    notices.push({
      title: 'The bank returned the payment to the requester',
      body: 'So this gig was cancelled. If you already did the work, write to team@pin-gig.com.',
    });
  } else if (order.status === 'CANCELLED' && order.bankReturnedAt && isRequester && back > 0 && back < Number(order.rewardAmount)) {
    notices.push({
      title: 'Your bank returned part of your payment',
      body: `$${back.toFixed(2)} of $${Number(order.rewardAmount).toFixed(2)} is back. PinGig settles the rest by hand. Questions: team@pin-gig.com.`,
    });
  } else if (order.status === 'COMPLETED' && isHelper && order.stripeTransferReversalId) {
    notices.push(
      order.chargebackAt
        ? {
            title: 'Payment on hold',
            body: "The requester's bank is reviewing this payment. You get yours back if the bank decides for PinGig. Questions: team@pin-gig.com.",
          }
        : {
            title: 'Your payment was taken back',
            body: order.returnedAt
              ? 'The requester got the money back. Questions: team@pin-gig.com.'
              : 'It has not been returned to your balance yet. Questions: team@pin-gig.com.',
          },
    );
  } else if (order.status === 'COMPLETED' && isRequester && (order.chargebackAt || back)) {
    notices.push(
      order.chargebackAt
        ? {
            title: 'Your bank is reviewing this payment',
            body: 'It decides about the money. Questions: team@pin-gig.com.',
          }
        : {
            title: 'You got money back',
            body: `$${back.toFixed(2)} of your payment was returned to you. Questions: team@pin-gig.com.`,
          },
    );
  } else if (isOver && wasDisputed) {
    notices.push({
      title: 'The dispute is settled',
      body:
        `${
          order.status === 'COMPLETED'
            ? isHelper ? 'You were paid.' : 'Your helper was paid.'
            : order.refundFailedAt
              ? `${isRequester ? 'You are' : 'The requester is'} owed a refund.`
              : order.bankReturnedCents != null
              ? `${isRequester ? 'Your' : "The requester's"} bank returned $${(order.bankReturnedCents / 100).toFixed(2)} to ${isRequester ? 'you' : 'them'}.`
              : `${isRequester ? 'You were' : 'The requester was'} refunded.`
        } ` +
        'If PinGig decided this and you disagree, write to team@pin-gig.com within 7 days of the decision.',
    });
  } else if (order.status === 'CANCELLED' && isRequester && order.paymentStatus === 'REFUNDED' && !order.refundFailedAt && back > 0) {
    notices.push({
      title: 'You were refunded',
      body: `$${back.toFixed(2)} goes back to the card you paid with. Banks usually show it within 5 to 10 business days.`,
    });
  }
  const paidBySilence =
    order.status === 'COMPLETED' && !!order.completedAt && !!order.doneAt && !wasDisputed &&
    new Date(order.completedAt).getTime() - new Date(order.doneAt).getTime() >= 72 * HOUR_MS;

  const timeline = [
    { label: 'Posted', at: order.createdAt },
    { label: 'Accepted', at: order.acceptedAt },
    { label: 'Asked to cancel', at: order.happenedAt?.cancelRequestedAt ?? order.cancelRequestedAt },
    { label: 'Declined to cancel', at: order.happenedAt?.cancelDeclinedAt ?? order.cancelDeclinedAt },
    { label: 'Marked as done', at: order.happenedAt?.doneAt ?? order.doneAt },
    { label: 'Reported a problem', at: order.happenedAt?.disputedAt ?? order.disputedAt },
    { label: paidBySilence ? 'Completed automatically' : 'Completed', at: order.completedAt },
    { label: 'Cancelled', at: order.status === 'CANCELLED' ? order.cancelledAt : null },
  ]
    .filter((step) => !!step.at)
    .sort((a, b) => new Date(a.at!).getTime() - new Date(b.at!).getTime());

  const hasMainAction =
    (cancelPending && isHelper) || canPay || canAccept || canMarkDone || canComplete || canChat;

  const mainActions = hasMainAction && (
    <View style={[styles.actions, { paddingBottom: insets.bottom + 12 }]}>
      {cancelPending && isHelper && (
        <View style={largeText ? styles.stack : styles.pair}>
          <Button
            kind="danger"
            label="Agree to cancel"
            style={largeText ? undefined : styles.fill}
            onPress={() => answerCancelRequest('approve')}
            disabled={isProcessing}
          />
          {/* The server no longer takes it */}
          {!isCancelLate && (
            <Button
              kind="secondary"
              label="Decline"
              style={largeText ? undefined : styles.fill}
              onPress={() => answerCancelRequest('decline')}
              disabled={isProcessing}
            />
          )}
        </View>
      )}
      {canPay && (
        <Button
          kind="money"
          label={`Pay $${Number(order.rewardAmount).toFixed(2)} to publish`}
          onPress={handlePay}
          loading={isProcessing}
        />
      )}
      {canAccept && (
        <Button
          label={`Accept for ${formatMoney(order.rewardAmount)}`}
          onPress={handleAcceptOrder}
          loading={isProcessing}
        />
      )}
      {canMarkDone && (
        <Button label="Mark as done" onPress={handleMarkDone} loading={isProcessing} />
      )}
      {canComplete && (
        <Button
          label="Confirm it's done"
          onPress={handleCompleteOrder}
          loading={isProcessing}
        />
      )}
      {awaitingConfirmation && isRequester && (!isAnswerLate || !!order.chargebackAt) && (
        <Button
          kind="danger"
          label="Report a problem"
          onPress={handleDispute}
          disabled={isProcessing}
        />
      )}
      {canChat && (
        <Button
          kind="secondary"
          icon="chatbubble-ellipses-outline"
          label={`Chat with ${others[0].name}`}
          onPress={() =>
            navigation.navigate('Chat', { orderId: order.id, orderTitle: order.title })
          }
        />
      )}
    </View>
  );

  return (
    <View style={styles.screen}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingBottom: hasMainAction ? (largeText ? 0 : 24) : insets.bottom + 24 },
        ]}
      >
        <View style={styles.top}>
          {stale && <Text style={type.small} accessibilityLiveRegion="polite">{STALE}</Text>}
          <View style={styles.statusRow}>
            <View>
              <StatusPill status={order.status} paymentStatus={order.paymentStatus} confirming={confirming} />
            </View>
            {/* Report / block menu (App Store guideline 1.2) */}
            {!!others.length && (
              <Pressable
                onPress={() =>
                  showSafetyMenu({
                    people: others,
                    orderId: order.id,
                    // Not when a tapped notification has put another gig here meanwhile
                    onBlocked: () => isStillThere() && navigation.goBack(),
                  })
                }
                accessibilityRole="button"
                accessibilityLabel="Report or block"
                style={styles.more}
              >
                <Ionicons name="ellipsis-horizontal" size={22} color={colors.navy} />
              </Pressable>
            )}
          </View>
          <View style={largeText ? styles.titleStack : styles.titleRow}>
            <Text accessibilityRole="header" style={[type.title, !largeText && styles.fill]}>{order.title}</Text>
            <Coin amount={order.rewardAmount} size={76} />
          </View>
          {canPay && helperEarns && payments && (
            <Text style={[type.small, styles.fee]}>
              You pay {formatMoney(order.rewardAmount)} now and it is held until the gig is done. The helper receives {helperEarns} after PinGig's {payments.platformFeePercentage}% fee.
            </Text>
          )}
          {isPaidOrder && !isRequester && order.status !== 'CANCELLED' && !order.stripeTransferReversalId && helperEarns && payments && (
            <Text style={[type.small, styles.fee]}>
              You get {helperEarns} after PinGig's {payments.platformFeePercentage}% fee.
            </Text>
          )}
        </View>

        {order.status === 'COMPLETED' && <NewStamps orderId={order.id} />}

        {notices.map((notice) => (
          <View key={notice.title} accessible style={[styles.notice, notice.urgent && styles.noticeUrgent]}>
            <Text style={[type.strong, notice.urgent && { color: colors.red }]}>{notice.title}</Text>
            <Text style={[type.small, styles.noticeBody]}>{notice.body + practice}</Text>
          </View>
        ))}

        <View style={styles.details}>
          {!!order.description && (
            <View style={styles.section}>
              <Text style={type.body}>{order.description}</Text>
            </View>
          )}

          <Pressable
            onPress={() => openInMaps(latitude, longitude)}
            accessibilityRole="link"
            accessibilityLabel="Open in Maps"
            accessibilityHint={order.isApproximate ? ABOUT_WHERE : undefined}
            style={({ pressed }) => [
              styles.section,
              styles.line,
              pressed && { backgroundColor: colors.navyTint },
            ]}
          >
            <Ionicons name="location-outline" size={22} color={colors.navy} />
            <View style={styles.fill}>
              <Text style={type.strong}>Open in Maps</Text>
              {order.isApproximate && (
                <Text style={type.small}>{ABOUT_WHERE}</Text>
              )}
            </View>
            <Ionicons name="open-outline" size={18} color={colors.muted} />
          </Pressable>

          <View style={styles.section}>
            <Person role="Requester" name={order.requester.name} />
            {order.helper && <Person role="Helper" name={order.helper.name} />}
          </View>

          <View style={styles.section}>
            {timeline.map((step, i) => (
              <View key={step.label} accessible style={styles.step}>
                <View style={styles.stepTrack}>
                  <View style={styles.stepDot} />
                  {i < timeline.length - 1 && <View style={styles.stepLine} />}
                </View>
                {/* With large text the date goes below, instead of squeezing the words */}
                <View style={styles.stepText}>
                  <Text style={type.body}>{step.label}</Text>
                  <Text style={type.small}>{formatTimestamp(step.at!)}</Text>
                </View>
              </View>
            ))}
          </View>
        </View>

        {(canEdit || canCancel) && (
          <View style={styles.sideActions}>
            {canEdit && (
              <Button
                kind="secondary"
                label={order.status === 'CANCELLED' ? 'Edit and reopen' : 'Edit gig'}
                onPress={() => setShowEditForm(true)}
                disabled={isProcessing}
              />
            )}
            {canCancel && (
              <Button
                kind="danger"
                label="Cancel gig"
                onPress={handleCancelOrder}
                disabled={isProcessing}
              />
            )}
          </View>
        )}
        {largeText && mainActions}
      </ScrollView>

      {!largeText && mainActions}

      <GigFormSheet
        visible={showEditForm}
        heading="Edit gig"
        submitLabel="Save changes"
        busy={isProcessing}
        gigId={order.id}
        initial={order}
        rewardLocked={isPaidOrder}
        // It may have ended for good while the sheet was open
        note={order.status === 'CANCELLED' && canEdit ? 'Saving opens this gig again for helpers.' : undefined}
        onSubmit={handleEditOrder}
        onClose={() => setShowEditForm(false)}
      />
    </View>
  );
}

/** The first letter or emoji. One emoji can be several characters: a flag, a skin tone, a family. */
function initialOf(name: string): string {
  const flag = /^(?:\ud83c[\udde6-\uddff]){2}/;
  const joined = /^[^](?:[\udc00-\udfff])?(?:\ufe0f|[\u0300-\u036f]|\ud83c[\udffb-\udfff]|\u200d(?:[\ud800-\udbff][\udc00-\udfff]|[^]))*/;
  const text = name.trim();
  return (text.match(flag) ?? text.match(joined))?.[0].toUpperCase() ?? '';
}

function Person({ role, name }: { role: string; name: string }) {
  return (
    <View style={styles.person}>
      {/* The name is beside it, and large text must stay inside the circle */}
      <View style={styles.avatar} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Text style={styles.initial} maxFontSizeMultiplier={1.4}>{initialOf(name)}</Text>
      </View>
      <View style={styles.fill}>
        <Text style={type.strong}>
          {name}
        </Text>
        <Text style={type.small}>{role}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  fill: { flex: 1 },
  content: { flexGrow: 1 },
  top: { paddingHorizontal: 20, paddingBottom: 20 },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  more: { width: 44, height: 44, alignItems: 'flex-end', justifyContent: 'center' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  // Beside the coin, large words would break after every few letters
  titleStack: { alignItems: 'flex-start', gap: 12 },
  fee: { marginTop: 12 },
  notice: {
    marginHorizontal: 20,
    marginBottom: 16,
    padding: 16,
    borderRadius: radius.control,
    backgroundColor: colors.navyTint,
  },
  noticeUrgent: { backgroundColor: colors.redTint },
  noticeBody: { color: colors.text, marginTop: 4 },
  details: { backgroundColor: colors.white, borderTopWidth: 1, borderTopColor: colors.line },
  section: {
    paddingHorizontal: 20,
    paddingVertical: 18,
    gap: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  line: { flexDirection: 'row', alignItems: 'center' },
  person: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  avatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.navyTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  initial: { fontFamily: fonts.bold, fontSize: 18, lineHeight: 24, color: colors.navy },
  step: { flexDirection: 'row', gap: 12 },
  stepText: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    columnGap: 12,
  },
  stepTrack: { width: 12, alignItems: 'center' },
  stepDot: { width: 10, height: 10, borderRadius: 5, marginTop: 7, backgroundColor: colors.navy },
  stepLine: {
    position: 'absolute',
    top: 17,
    bottom: -21,
    width: 2,
    backgroundColor: colors.line,
  },
  sideActions: { paddingHorizontal: 20, paddingTop: 20, gap: 10 },
  actions: {
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 12,
    backgroundColor: colors.white,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  pair: { flexDirection: 'row', gap: 10 },
  stack: { gap: 10 },
});
