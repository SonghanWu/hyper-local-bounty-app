import React, { useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/types';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { payForOrder, promptPayoutSetup, getPaymentsConfig, PaymentsConfig } from '../services/payments';
import { openInMaps } from '../utils/links';
import { handleEmailNotVerified } from '../utils/verifyEmail';
import { showSafetyMenu } from '../utils/safety';
import websocketService from '../services/websocket.service';
import geofencingService from '../services/geofencing.service';
import { formatRelativeTime } from '../utils/dateFormatter';
import { formatMoney } from '../utils/format';
import GigFormSheet, { GigDraft } from '../components/GigFormSheet';
import { Button, Coin, Loading, Message, StatusPill } from '../components/ui';
import { colors, fonts, radius, type } from '../theme';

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
  createdAt: string;
  acceptedAt?: string;
  cancelRequestedAt?: string | null;
  cancelDeclinedAt?: string | null;
  doneAt?: string | null;
  disputedAt?: string | null;
  chargebackAt?: string | null;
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
}

export default function OrderDetailScreen({ navigation, route }: Props) {
  const { orderId } = route.params;
  const insets = useSafeAreaInsets();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [currentUserId, setCurrentUserId] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [payments, setPayments] = useState<PaymentsConfig | null>(null);

  const [showEditForm, setShowEditForm] = useState(false);

  const loadCurrentUser = async () => {
    try {
      const user = await AsyncStorage.getItem('user');
      if (user) {
        const userData = JSON.parse(user);
        setCurrentUserId(userData.id);
      }
    } catch (error) {
      console.error('Failed to load user:', error);
    }
  };

  const loadOrderDetail = async () => {
    setIsLoading(true);
    try {
      const response = await api.get(`/orders/${orderId}`);
      if (response.data.success) {
        const orderData = response.data.order;
        setOrder(orderData);

        // The other person, or the 48-hour timeout, may have ended the order
        if (orderData.status === 'CANCELLED' || orderData.status === 'COMPLETED') {
          geofencingService.stopMonitoring(orderData.id);
        }

        // Start geofencing for requester if order is PENDING or ACCEPTED
        if (currentUserId && orderData.requester.id === currentUserId) {
          if (orderData.status === 'PENDING' || orderData.status === 'ACCEPTED') {
            geofencingService.startMonitoring(
              orderData.id,
              { latitude: orderData.latitude, longitude: orderData.longitude },
              orderData.title,
              500
            );
            console.log(`🎯 Started geofencing for requester on order ${orderData.id}`);
          }
        }

        // Start geofencing for helper if order is ACCEPTED
        if (currentUserId && orderData.helper?.id === currentUserId && orderData.status === 'ACCEPTED') {
          geofencingService.startMonitoring(
            orderData.id,
            { latitude: orderData.latitude, longitude: orderData.longitude },
            orderData.title,
            500
          );
          console.log(`🎯 Started geofencing for helper on order ${orderData.id}`);
        }
      }
    } catch (error: any) {
      Alert.alert("Couldn't load this gig", error.response?.data?.message || 'Check your connection and try again.');
      navigation.goBack();
    }
    setIsLoading(false);
  };

  useEffect(() => {
    loadOrderDetail();
    loadCurrentUser();
    getPaymentsConfig().then(setPayments).catch(() => {});

    // WebSocket listener for order status updates
    const handleOrderUpdate = (data: any) => {
      if (data.orderId === orderId) {
        // Reload order detail when status changes
        loadOrderDetail();
        Alert.alert('Gig updated', data.message);
      }
    };

    websocketService.on('order_accepted', handleOrderUpdate);

    return () => {
      websocketService.off('order_accepted', handleOrderUpdate);
    };
  }, [orderId]);

  const handleAcceptOrder = async () => {
    if (!order) return;

    Alert.alert('Accept this gig?', 'The requester is told that you are on it.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Accept',
        onPress: async () => {
          setIsProcessing(true);
          try {
            const response = await api.post(`/orders/${orderId}/accept`);
            if (response.data.success) {
              Alert.alert('Gig accepted', 'Use the chat to agree on the details.');
              // Reload order detail (which will auto-start geofencing)
              await loadOrderDetail();
            }
          } catch (error: any) {
            if (error.response?.data?.error === 'PAYOUTS_NOT_SET_UP') {
              promptPayoutSetup();
            } else if (!handleEmailNotVerified(error, navigation)) {
              Alert.alert(
                'Could not accept this gig',
                error.response?.data?.message || 'Please try again.'
              );
            }
          }
          setIsProcessing(false);
        },
      },
    ]);
  };

  const handlePay = async () => {
    if (!order) return;
    setIsProcessing(true);
    const result = await payForOrder(order.id);
    if (result === 'paid') {
      await loadOrderDetail();
      Alert.alert('Payment received', 'Your gig will be visible to helpers in a moment.');
    }
    setIsProcessing(false);
  };

  const handleCompleteOrder = async () => {
    if (!order) return;

    Alert.alert(
      'Is the work done?',
      'This releases the reward to your helper.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Complete',
          onPress: async () => {
            setIsProcessing(true);
            try {
              const response = await api.post(`/orders/${orderId}/complete`);
              if (response.data.success) {
                // Stop geofencing monitoring
                geofencingService.stopMonitoring(orderId);

                Alert.alert('Gig completed', 'Your helper gets the reward.');
                await loadOrderDetail();
              }
            } catch (error: any) {
              Alert.alert(
                'Could not complete this gig',
                error.response?.data?.message || 'Please try again.'
              );
            }
            setIsProcessing(false);
          },
        },
      ]
    );
  };

  const handleCancelOrder = async () => {
    if (!order) return;

    const asksHelper = order.requester.id === currentUserId && order.status === 'ACCEPTED';
    const dropsOut = isHelper && order.status === 'ACCEPTED' && !order.disputedAt && !order.cancelRequestedAt;
    const question = dropsOut
      ? "You won't be paid, and the gig opens again for other helpers."
      : asksHelper
      ? 'Your helper may already be working on this, so they need to agree. If they don\'t respond within 48 hours, the gig is cancelled and you are refunded.'
      : 'This gig will be closed.';
    Alert.alert(dropsOut ? 'Drop out of this gig?' : 'Cancel this gig?', question, [
      { text: 'Keep it', style: 'cancel' },
      {
        text: dropsOut ? 'Drop out' : 'Cancel gig',
        style: 'destructive',
        onPress: async () => {
          setIsProcessing(true);
          try {
            const response = await api.post(`/orders/${orderId}/cancel`);
            if (response.data.success) {
              if (response.data.order.status === 'ACCEPTED') {
                Alert.alert('Cancellation requested', 'We asked your helper. They have 48 hours to respond.');
              } else {
                geofencingService.stopMonitoring(orderId);
                Alert.alert(dropsOut ? 'You dropped out' : 'Gig cancelled');
              }
              await loadOrderDetail();
            }
          } catch (error: any) {
            Alert.alert(
              'Could not cancel this gig',
              error.response?.data?.message || 'Please try again.'
            );
          }
          setIsProcessing(false);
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
          setIsProcessing(true);
          try {
            await api.post(`/orders/${orderId}/${path}`);
          } catch (error: any) {
            Alert.alert('Error', error.response?.data?.message || 'Please try again');
          }
          await loadOrderDetail();
          setIsProcessing(false);
        },
      },
    ]);
  };

  const handleMarkDone = () =>
    confirmAndPost(
      'mark-done',
      'Work finished?',
      'We ask the requester to confirm. If they don\'t respond within 72 hours, you are paid automatically.',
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
    Alert.alert(
      approve ? 'Agree to cancel?' : 'Decline cancellation?',
      approve
        ? 'The requester is refunded and you will not be paid for this gig.'
        : 'The gig stays open. If you can\'t agree with the requester, PinGig will settle it.',
      [
        { text: 'Back', style: 'cancel' },
        {
          text: approve ? 'Agree' : 'Decline',
          style: approve ? 'destructive' : 'default',
          onPress: async () => {
            setIsProcessing(true);
            try {
              await api.post(`/orders/${orderId}/cancel-request/${answer}`);
              if (approve) geofencingService.stopMonitoring(orderId);
            } catch (error: any) {
              Alert.alert('Error', error.response?.data?.message || 'Please try again');
            }
            await loadOrderDetail();
            setIsProcessing(false);
          },
        },
      ],
    );
  };

  const handleEditOrder = async (draft: GigDraft): Promise<boolean> => {
    setIsProcessing(true);
    let saved = false;
    try {
      await api.put(`/orders/${orderId}`, draft);
      saved = true;
      setShowEditForm(false);
      await loadOrderDetail();
    } catch (error: any) {
      Alert.alert('Could not save your changes', error.response?.data?.message || 'Please try again.');
    }
    setIsProcessing(false);
    return saved;
  };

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
        <Message icon="help-circle-outline" title="Gig not found" body="It may have been removed.">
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
  const canPay = isRequester && order.status === 'PENDING' && order.paymentStatus === 'REQUIRES_PAYMENT';
  const canEdit =
    isRequester &&
    (order.status === 'PENDING' || (order.status === 'CANCELLED' && !isPaidOrder));
  const canChat = (isRequester || isHelper) && order.status === 'ACCEPTED';

  // Convert latitude/longitude to numbers (PostgreSQL decimal returns as string)
  const latitude = typeof order.latitude === 'string' ? parseFloat(order.latitude) : order.latitude;
  const longitude = typeof order.longitude === 'string' ? parseFloat(order.longitude) : order.longitude;

  const other = isRequester ? order.helper : order.requester;
  const helperEarns = payments
    ? `$${(Number(order.rewardAmount) * (1 - payments.platformFeePercentage / 100)).toFixed(2)}`
    : null;

  // What this gig is waiting for, most urgent first
  const notices: Array<{ title: string; body: string; urgent?: boolean }> = [];
  if (order.status === 'ACCEPTED' && order.chargebackAt) {
    notices.push({
      title: 'Payment on hold',
      body: "The requester's bank is reviewing this payment, so it can't be paid out or refunded yet. Please pause the work. Questions: team@pin-gig.com.",
      urgent: true,
    });
  }
  if (disputed) {
    notices.push({
      title: 'Problem reported',
      body: "Payment is on hold. If you can't agree in the chat, contact team@pin-gig.com and we will settle it.",
      urgent: true,
    });
  }
  if (awaitingConfirmation) {
    notices.push(
      isRequester
        ? {
            title: 'Is the work done?',
            body: 'Your helper marked this as done. Confirm it or report a problem within 72 hours, or the helper is paid automatically.',
          }
        : {
            title: 'Waiting for confirmation',
            body: "If the requester doesn't respond within 72 hours, you are paid automatically.",
          },
    );
  }
  if (cancelDeclined) {
    notices.push({
      title: 'Cancellation declined',
      body: "The gig stays open. If you can't agree in the chat, contact team@pin-gig.com and we will settle it.",
    });
  }
  if (cancelPending) {
    notices.push({
      title: 'Cancellation requested',
      body: isHelper
        ? "The requester wants to cancel. If you don't respond within 48 hours, the gig is cancelled and refunded."
        : "Waiting for your helper. If they don't respond within 48 hours, the gig is cancelled and you are refunded.",
    });
  }

  const timeline = [
    { label: 'Posted', at: order.createdAt },
    { label: 'Accepted', at: order.acceptedAt },
    { label: 'Marked as done', at: order.doneAt },
    { label: 'Completed', at: order.completedAt },
  ].filter((step) => !!step.at);

  const hasMainAction =
    (cancelPending && isHelper) || canPay || canAccept || canMarkDone || canComplete || canChat;

  return (
    <View style={styles.screen}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingBottom: hasMainAction ? 24 : insets.bottom + 24 },
        ]}
      >
        <View style={styles.top}>
          <View style={styles.statusRow}>
            <View>
              <StatusPill status={order.status} paymentStatus={order.paymentStatus} />
            </View>
            {/* Report / block menu (App Store guideline 1.2) */}
            <Pressable
              onPress={() =>
                showSafetyMenu({
                  userId: other?.id,
                  userName: other?.name,
                  orderId: order.id,
                  onBlocked: () => navigation.goBack(),
                })
              }
              accessibilityRole="button"
              accessibilityLabel="Report or block"
              style={styles.more}
            >
              <Ionicons name="ellipsis-horizontal" size={22} color={colors.navy} />
            </Pressable>
          </View>
          <View style={styles.titleRow}>
            <Text style={[type.title, styles.fill]}>{order.title}</Text>
            <Coin amount={order.rewardAmount} size={76} />
          </View>
          {isPaidOrder && !isRequester && helperEarns && payments && (
            <Text style={[type.small, styles.fee]}>
              The helper receives {helperEarns} after PinGig's {payments.platformFeePercentage}% fee.
            </Text>
          )}
        </View>

        {notices.map((notice) => (
          <View key={notice.title} style={[styles.notice, notice.urgent && styles.noticeUrgent]}>
            <Text style={[type.strong, notice.urgent && { color: colors.red }]}>{notice.title}</Text>
            <Text style={[type.small, styles.noticeBody]}>{notice.body}</Text>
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
            style={({ pressed }) => [
              styles.section,
              styles.line,
              pressed && { backgroundColor: colors.navyTint },
            ]}
          >
            <Ionicons name="location-outline" size={22} color={colors.navy} />
            <Text style={[type.strong, styles.fill]}>Open in Maps</Text>
            <Ionicons name="open-outline" size={18} color={colors.muted} />
          </Pressable>

          <View style={styles.section}>
            <Person role="Requester" name={order.requester.name} />
            {order.helper && <Person role="Helper" name={order.helper.name} />}
          </View>

          <View style={styles.section}>
            {timeline.map((step, i) => (
              <View key={step.label} style={styles.step}>
                <View style={styles.stepTrack}>
                  <View style={styles.stepDot} />
                  {i < timeline.length - 1 && <View style={styles.stepLine} />}
                </View>
                <Text style={[type.body, styles.fill]}>{step.label}</Text>
                <Text style={type.small}>{formatRelativeTime(step.at!)}</Text>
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
      </ScrollView>

      {hasMainAction && (
        <View style={[styles.actions, { paddingBottom: insets.bottom + 12 }]}>
          {cancelPending && isHelper && (
            <View style={styles.pair}>
              <Button
                kind="danger"
                label="Agree to cancel"
                style={styles.fill}
                onPress={() => answerCancelRequest('approve')}
                disabled={isProcessing}
              />
              <Button
                kind="secondary"
                label="Decline"
                style={styles.fill}
                onPress={() => answerCancelRequest('decline')}
                disabled={isProcessing}
              />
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
          {awaitingConfirmation && isRequester && (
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
              label={other ? `Chat with ${other.name}` : 'Open chat'}
              onPress={() =>
                navigation.navigate('Chat', { orderId: order.id, orderTitle: order.title })
              }
            />
          )}
        </View>
      )}

      <GigFormSheet
        visible={showEditForm}
        heading="Edit gig"
        submitLabel="Save changes"
        busy={isProcessing}
        initial={order}
        rewardLocked={isPaidOrder}
        note={order.status === 'CANCELLED' ? 'Saving opens this gig again for helpers.' : undefined}
        onSubmit={handleEditOrder}
        onClose={() => setShowEditForm(false)}
      />
    </View>
  );
}

function Person({ role, name }: { role: string; name: string }) {
  return (
    <View style={styles.person}>
      <View style={styles.avatar}>
        <Text style={styles.initial}>{name.trim().charAt(0).toUpperCase()}</Text>
      </View>
      <View style={styles.fill}>
        <Text style={type.strong} numberOfLines={1}>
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
});
