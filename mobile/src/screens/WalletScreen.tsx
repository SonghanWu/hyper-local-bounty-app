import React, { useCallback, useRef, useState, useEffect } from 'react';
import { AccessibilityInfo, Alert, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { TabNavigation } from '../navigation/types';
import { me } from '../services/me';
import api from '../services/api';
import { formatTimestamp } from '../utils/dateFormatter';
import {
  getPaymentsConfig,
  getPayoutStatus,
  startPayoutOnboarding,
  holdWords,
  isOnHold,
  PayoutStatus,
} from '../services/payments';
import { Button, IconName, Loading, Message, useLargeText } from '../components/ui';
import { colors, fonts, radius, type } from '../theme';
import { cameBack, helperShare } from '../utils/reward';
import { mayPass, showError, inWords } from '../utils/showError';
import { useReload } from '../utils/useReload';

const PAYOUTS_HELP =
  'Rewards for gigs you complete collect in your Stripe balance. On the 1st of each month ' +
  'Stripe sends them to your bank once they reach $25; smaller amounts and rewards from the last few days roll over to the next month.';

interface Transaction {
  id: string;
  fromUserId: string | null;
  toUserId: string | null;
  amount: number;
  type:
    | 'TRANSFER'
    | 'PLATFORM_FEE'
    | 'REFUND'
    | 'TOP_UP'
    | 'WITHDRAWAL'
    | 'ESCROW_HOLD'
    | 'ESCROW_RELEASE';
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  description: string;
  createdAt: string;
  orderId?: string;
  fromUser?: { name: string };
  toUser?: { name: string };
}

const TRANSACTION_ICONS: Record<Transaction['type'], IconName> = {
  TRANSFER: 'swap-horizontal',
  PLATFORM_FEE: 'pricetag-outline',
  REFUND: 'arrow-undo',
  TOP_UP: 'add',
  WITHDRAWAL: 'arrow-up',
  ESCROW_HOLD: 'lock-closed-outline',
  ESCROW_RELEASE: 'arrow-down',
};

/** Card payments and payouts aren't wallet transactions; the orders record them. */
function paymentsFromOrders(orders: any[], userId: string, feePercentage: number): Transaction[] {
  return orders
    .flatMap((o): Transaction[] => {
      const base = { orderId: o.id, status: 'COMPLETED' as const, amount: Number(o.rewardAmount) };
      if (o.helperId === userId) {
        if (o.paymentStatus !== 'PAID_OUT') return [];
        const amount = helperShare(base.amount, feePercentage);
        const takenBack: Transaction[] = o.stripeTransferReversalId
          ? [
              {
                ...base,
                id: `${o.id}-reversal`,
                type: 'TRANSFER',
                fromUserId: userId,
                toUserId: null,
                amount,
                // Until the bank has decided it may well come back
                description: `${o.chargebackAt ? 'On hold while the bank reviews it' : "Taken back by the requester's bank"}: ${o.title}`,
                createdAt: o.updatedAt,
              },
            ]
          : [];
        return [
          ...takenBack,
          {
            ...base,
            id: `${o.id}-payout`,
            type: 'ESCROW_RELEASE',
            fromUserId: o.requesterId,
            toUserId: userId,
            amount,
            description: `Earned: ${o.title}`,
            createdAt: o.completedAt,
          },
        ];
      }
      if (!['PAID', 'PAID_OUT', 'REFUNDED'].includes(o.paymentStatus)) return [];
      const payment: Transaction = {
        ...base,
        id: `${o.id}-payment`,
        type: 'ESCROW_HOLD',
        fromUserId: userId,
        toUserId: null,
        description: `${o.refundFailedAt ? "Paid, refund didn't reach your card" : 'Paid'}: ${o.title}`,
        createdAt: o.createdAt,
      };
      const back = cameBack(o);
      if (!back) return [payment];
      return [
        {
          ...payment,
          id: `${o.id}-refund`,
          type: 'REFUND',
          amount: back,
          fromUserId: null,
          toUserId: userId,
          description: `Refunded: ${o.title}`,
          createdAt: o.returnedAt ?? o.updatedAt,
        },
        payment,
      ];
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export default function WalletScreen({ navigation }: { navigation: TabNavigation }) {
  const largeText = useLargeText();
  const [balance, setBalance] = useState<number>(0);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [realMoney, setRealMoney] = useState(false);
  const [payouts, setPayouts] = useState<PayoutStatus | null>(null);
  const [isOpeningStripe, setIsOpeningStripe] = useState(false);

  // An answer that took longer must not replace a newer one
  const [asked, shown] = [useRef(0), useRef(0)];

  // Payments happen on other screens and phones, and payout details are filled in in the browser
  useReload(
    useCallback((quietly?: boolean) => {
      return Promise.all([loadCurrentUser(), loadWalletData(quietly)]);
    }, []),
  );

  const payoutNews = !realMoney || !payouts || payouts.demo
    ? null
    : payouts.payoutsEnabled
    ? 'Ready to receive payments'
    : payouts.gone
    ? 'Your Stripe payout account can no longer be used'
    : isOnHold(payouts)
    ? holdWords(payouts)[0]
    : payouts.connected
    ? 'Setup not finished'
    : 'Not set up yet';
  // It changes by itself after Stripe's page, higher up than where they were
  const payoutBefore = useRef(payoutNews);
  useEffect(() => {
    if (payoutBefore.current && payoutNews && payoutBefore.current !== payoutNews && navigation.isFocused()) {
      AccessibilityInfo.announceForAccessibility(`Payouts: ${payoutNews}`);
    }
    payoutBefore.current = payoutNews;
  }, [payoutNews]);

  const loadCurrentUser = async () => {
    try {
      setCurrentUserId((await me()).id);
    } catch (error) {
      console.error('Failed to load user ID:', error);
    }
  };

  /** False: it failed for now. */
  const loadWalletData = async (quietly = false): Promise<boolean> => {
    const request = ++asked.current;
    const isOld = () => request < shown.current;
    try {
      // Fetch balance and transactions in parallel
      const [balanceResponse, transactionsResponse] = await Promise.all([
        api.get('/wallet/balance'),
        api.get('/wallet/transactions?limit=50'),
      ]);

      // Not knowing is no reason to show the practice balance
      const config = await getPaymentsConfig();
      setRealMoney(config.enabled);
      if (config.enabled) {
        let isDone = true;
        const status = await getPayoutStatus().catch((error) => {
          isDone = !mayPass(error);
          return null;
        });
        const [orders, { id }] = await Promise.all([
          api.get('/orders/my-orders'),
          me(),
        ]);
        if (isOld()) return true;
        shown.current = request;
        // All at once: what is shown is never newer than `shown` says
        if (status) setPayouts(status);
        setTransactions(
          paymentsFromOrders(orders.data.orders, id, config.platformFeePercentage),
        );
        setLoaded(true);
        return isDone;
      }

      if (isOld()) return true;
      shown.current = request;
      if (balanceResponse.data.success) {
        setBalance(balanceResponse.data.balance);
      }
      if (transactionsResponse.data.success) {
        // Filter out any invalid transactions and platform fees (internal records)
        const validTransactions = (transactionsResponse.data.transactions || []).filter(
          (t: any) => t && t.id && t.type !== 'PLATFORM_FEE'
        );
        setTransactions(validTransactions);
      }
      setLoaded(true);
      return true;
    } catch (error: any) {
      console.error('Failed to load wallet data:', error);
      // A newer load has shown the wallet meanwhile
      if (isOld()) return true;
      setProblem(inWords(error));
      if (!quietly && navigation.isFocused()) showError("Couldn't load your wallet", error);
      return !mayPass(error);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  };

  const handleRefresh = () => {
    setIsRefreshing(true);
    loadWalletData();
  };

  /**
   * Get display amount for transaction
   * For sender: show total amount (including fee)
   * For receiver: show net amount (after fee)
   */
  const getDisplayAmount = (transaction: Transaction): number => {
    const netAmount = parseFloat(transaction.amount.toString());

    // If current user is the sender
    if (transaction.fromUserId === currentUserId) {
      // Try to extract total amount from description, not from a gig's title in it
      // Format: "Transfer: $10.00 (Platform fee: $1.00, Net: $9.00)"
      const match = transaction.description?.match(/^Transfer: \$(\d+\.?\d*)/);
      if (match && match[1]) {
        return parseFloat(match[1]);
      }
      // Fallback to net amount if description doesn't have total
      return netAmount;
    }

    // If current user is the receiver, show net amount
    return netAmount;
  };

  if (isLoading) {
    return (
      <SafeAreaView style={styles.screen} edges={['top']}>
        <Loading />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      {/* Years of payments: only the rows near the screen are drawn */}
      <FlatList
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} tintColor={colors.navy} />
        }
        data={loaded ? transactions : []}
        keyExtractor={(transaction) => transaction.id}
        initialNumToRender={20}
        ListHeaderComponent={
          <>
            <Text accessibilityRole="header" style={[type.title, styles.title]}>Wallet</Text>
            {!loaded ? (
              // Not "$0" and "no payments": we don't know
              <Message
                icon="cloud-offline-outline"
                title="Couldn't load your wallet"
                problem
                body={problem}
              >
                <Button label="Try again" onPress={handleRefresh} loading={isRefreshing} />
              </Message>
            ) : (
              <>
                {realMoney ? (
                  /* Helpers get paid to their bank through Stripe */
                  <View style={styles.card}>
                    <View style={styles.cardHeader}>
                      <Text style={styles.cardLabel}>Payouts</Text>
                      <Pressable
                        onPress={() => Alert.alert('How payouts work', PAYOUTS_HELP)}
                        style={styles.help}
                        accessibilityRole="button"
                        accessibilityLabel="How payouts work"
                      >
                        <Ionicons name="help-circle-outline" size={20} color="#C3D5E4" />
                      </Pressable>
                    </View>
                    <Text style={styles.cardStatus}>
                      {payouts?.demo
                        ? 'Practice account: no real money is charged or paid'
                        : (payoutNews ?? "Couldn't check your payout setup")}
                    </Text>
                    {!!payouts?.review && isOnHold(payouts) && <Text style={styles.cardNote}>{holdWords(payouts)[1]}</Text>}
                    {!!payouts?.payoutsEnabled && !payouts.demo && (
                      <Text style={styles.cardNote}>Sent to your bank on the 1st of each month, once you have $25 or more.</Text>
                    )}
                    {!payouts?.demo && (
                      <Button
                        kind={payouts?.payoutsEnabled ? 'secondary' : 'money'}
                        label={
                          !payouts || payouts.payoutsEnabled
                            ? 'Update payout details'
                            : isOnHold(payouts)
                              ? 'Open Stripe'
                              : 'Set up payouts'
                        }
                        loading={isOpeningStripe}
                        onPress={() => {
                          setIsOpeningStripe(true);
                          void startPayoutOnboarding().finally(() => setIsOpeningStripe(false));
                        }}
                      />
                    )}
                  </View>
                ) : (
                  <View style={styles.card}>
                    <Text style={styles.cardLabel}>Your balance</Text>
                    <Text style={styles.balance} numberOfLines={1} adjustsFontSizeToFit>${Number(balance).toFixed(2)}</Text>
                    <Text style={styles.cardLabel}>Virtual currency</Text>
                  </View>
                )}

                <Text accessibilityRole="header" style={[type.heading, styles.historyTitle]}>History</Text>
                <View style={styles.historyLine} />
              </>
            )}
          </>
        }
        renderItem={({ item: transaction }) => {
          const incoming = transaction.toUserId === currentUserId;
          const { orderId, status } = transaction;
          const amount = (
            <Text style={[styles.amount, incoming && { color: colors.green }]}>
              {incoming ? '+' : '−'}${getDisplayAmount(transaction).toFixed(2)}
            </Text>
          );
          return (
            <Pressable
              accessibilityRole={orderId ? 'button' : undefined}
              disabled={!orderId}
              onPress={() => navigation.navigate('OrderDetail', { orderId: orderId! })}
              style={({ pressed }) => [
                styles.row,
                pressed && { backgroundColor: colors.navyTint },
              ]}
            >
              <View style={[styles.rowIcon, incoming && { backgroundColor: colors.greenTint }]}>
                <Ionicons
                  name={TRANSACTION_ICONS[transaction.type] ?? 'cash-outline'}
                  size={20}
                  color={incoming ? colors.green : colors.navy}
                />
              </View>
              <View style={styles.rowText}>
                <Text style={type.strong} numberOfLines={3}>
                  {transaction.description || 'Payment'}
                </Text>
                <Text style={type.small}>
                  {transaction.createdAt ? formatTimestamp(transaction.createdAt) : ''}
                </Text>
                {status !== 'COMPLETED' && (
                  <Text
                    style={[type.small, status === 'FAILED' && { color: colors.red }]}
                  >
                    {status === 'FAILED'
                      ? 'Failed'
                      : status === 'CANCELLED'
                        ? 'Cancelled'
                        : 'Pending'}
                  </Text>
                )}
                {/* Beside the text it would leave that no room */}
                {largeText && amount}
              </View>
              {!largeText && amount}
            </Pressable>
          );
        }}
        ListEmptyComponent={
          loaded ? (
            <View style={styles.history}>
              <Message
                icon="receipt-outline"
                title="No payments yet"
                body="What you pay for gigs and earn from them shows up here."
              />
            </View>
          ) : null
        }
        // White down to the bottom of a short history
        ListFooterComponent={loaded && transactions.length ? <View style={styles.history} /> : null}
        ListFooterComponentStyle={styles.fill}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  content: { flexGrow: 1 },
  title: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 16 },
  card: {
    backgroundColor: colors.navy,
    marginHorizontal: 20,
    padding: 20,
    borderRadius: radius.sheet,
  },
  cardLabel: { ...type.small, color: '#C3D5E4' },
  cardNote: { ...type.small, color: '#C3D5E4', marginBottom: 18 },
  cardStatus: { ...type.heading, fontSize: 22, lineHeight: 28, color: colors.white, marginTop: 2, marginBottom: 18 },
  cardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  // 44 points to tap without a higher line: a hitSlop ends where the line does
  help: { padding: 12, margin: -12 },
  balance: { fontFamily: fonts.bold, fontSize: 46, lineHeight: 54, color: colors.gold },
  historyTitle: { paddingHorizontal: 20, marginTop: 28, marginBottom: 12 },
  historyLine: { height: 1, backgroundColor: colors.line },
  history: { flexGrow: 1, backgroundColor: colors.white },
  fill: { flexGrow: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: colors.white,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  rowIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.navyTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowText: { flex: 1 },
  amount: { ...type.strong, fontVariant: ['tabular-nums'] },
});
