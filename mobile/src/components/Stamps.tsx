import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Image,
  ImageSourcePropType,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import api from '../services/api';
import { colors, fonts, radius, type } from '../theme';
import { mayPass } from '../utils/showError';
import { useReload } from '../utils/useReload';
import { Button } from './ui';

/** Names and rules come from the server, so new stamps need no new app. */
interface Stamp {
  id: string;
  name: string;
  how: string;
  need: number;
  have: number;
  earnedAt: string | null;
  /** The gig that earned it. */
  orderId: string | null;
}

/** Drawn by assets/stamps/draw.js: the stamp, and the grey one until it is earned. */
const PICTURES: Record<string, [earned: ImageSourcePropType, locked: ImageSourcePropType]> = {
  'first-favor': [require('../../assets/stamps/first-favor.png'), require('../../assets/stamps/first-favor-locked.png')],
  'first-ask': [require('../../assets/stamps/first-ask.png'), require('../../assets/stamps/first-ask-locked.png')],
  'quick-start': [require('../../assets/stamps/quick-start.png'), require('../../assets/stamps/quick-start-locked.png')],
  'both-sides': [require('../../assets/stamps/both-sides.png'), require('../../assets/stamps/both-sides-locked.png')],
  'on-a-roll': [require('../../assets/stamps/on-a-roll.png'), require('../../assets/stamps/on-a-roll-locked.png')],
  'high-five': [require('../../assets/stamps/high-five.png'), require('../../assets/stamps/high-five-locked.png')],
  'new-faces': [require('../../assets/stamps/new-faces.png'), require('../../assets/stamps/new-faces-locked.png')],
  'local-legend': [require('../../assets/stamps/local-legend.png'), require('../../assets/stamps/local-legend-locked.png')],
};

/** How long a gig's page waits before it asks again. */
const RETRY_MS = 5000;

/** Nothing depends on stamps, so without an answer there simply are none to see. Null: it failed for now. */
async function loadStamps(): Promise<Stamp[] | null> {
  try {
    const { data } = await api.get('/users/me/stamps');
    return data?.stamps ?? [];
  } catch (error) {
    return mayPass(error) ? null : [];
  }
}

const progressOf = (stamp: Stamp) => (stamp.earnedAt ? 'earned' : `${stamp.have} of ${stamp.need}`);

function Picture({ stamp, width }: { stamp: Stamp; width: number }) {
  const size = { width, height: (width * 158) / 132 };
  const pictures = PICTURES[stamp.id];
  if (pictures) return <Image source={pictures[stamp.earnedAt ? 0 : 1]} style={size} accessible={false} />;
  // Newer than this app
  return (
    <View style={[size, styles.unknown]}>
      <Ionicons name="ribbon" size={width * 0.4} color={stamp.earnedAt ? colors.navy : colors.muted} />
    </View>
  );
}

/** One stamp up close, and how to get it. */
function StampSheet({ stamp, onClose }: { stamp: Stamp | null; onClose: () => void }) {
  return (
    <Modal visible={!!stamp} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.overlay}>
        {stamp && (
          // Scrolls: with large text on a small phone, Close would be off the screen
          <ScrollView style={styles.sheet} contentContainerStyle={styles.sheetContent} accessibilityViewIsModal>
            <Picture stamp={stamp} width={190} />
            <Text style={[type.title, styles.centered]}>{stamp.name}</Text>
            <Text style={[type.body, styles.centered, { color: colors.muted }]}>{stamp.how}</Text>
            <Text style={[type.strong, styles.progress, !!stamp.earnedAt && styles.progressDone]}>
              {stamp.earnedAt ? 'Earned' : `${progressOf(stamp)} so far`}
            </Text>
            <Button kind="secondary" label="Close" style={styles.close} onPress={onClose} />
          </ScrollView>
        )}
      </View>
    </Modal>
  );
}

/** All stamps in one row, the earned ones first. */
export function StampRow() {
  const [stamps, setStamps] = useState<Stamp[]>([]);
  const [open, setOpen] = useState<Stamp | null>(null);

  // An answer that took longer must not replace a newer one
  const [asked, shown] = [useRef(0), useRef(0)];
  useReload(
    useCallback(async () => {
      const request = ++asked.current;
      const now = await loadStamps();
      // Without signal, what was here stays
      if (!now?.length || request < shown.current) return !!now;
      shown.current = request;
      setStamps(now);
    }, []),
  );

  if (!stamps.length) return null;
  const earned = stamps.filter((stamp) => stamp.earnedAt);
  const ordered = [...earned, ...stamps.filter((stamp) => !stamp.earnedAt)];
  return (
    <View style={styles.row}>
      <View style={styles.rowHead}>
        <Text style={type.strong}>Stamps</Text>
        <Text style={type.small}>
          {earned.length} of {stamps.length}
        </Text>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.rowContent}>
        {ordered.map((stamp) => (
          <Pressable
            key={stamp.id}
            accessibilityRole="button"
            accessibilityLabel={`${stamp.name}, ${progressOf(stamp)}`}
            onPress={() => setOpen(stamp)}
            style={({ pressed }) => [styles.item, pressed && { opacity: 0.7 }]}
          >
            <Picture stamp={stamp} width={92} />
            <Text style={[styles.name, !stamp.earnedAt && { color: colors.muted }]} maxFontSizeMultiplier={1.3}>
              {stamp.name}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      <StampSheet stamp={open} onClose={() => setOpen(null)} />
    </View>
  );
}

/** On a finished gig: the stamps it earned, pressed onto the page. */
export function NewStamps({ orderId }: { orderId: string }) {
  const [stamps, setStamps] = useState<Stamp[]>([]);
  const press = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    let onScreen = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    setStamps([]);
    const look = async () => {
      const all = await loadStamps();
      if (!onScreen) return;
      if (!all) return void (again = setTimeout(look, RETRY_MS));
      const earned = all.filter((stamp) => stamp.orderId === orderId);
      if (!earned.length) return;
      const still = await AccessibilityInfo.isReduceMotionEnabled().catch(() => true);
      if (!onScreen) return;
      setStamps(earned);
      if (still) return;
      press.setValue(1.8);
      Animated.spring(press, { toValue: 1, friction: 5, tension: 120, useNativeDriver: true }).start();
    };
    look();
    return () => {
      onScreen = false;
      clearTimeout(again);
      press.stopAnimation();
    };
  }, [orderId, press]);

  if (!stamps.length) return null;
  return (
    <View style={styles.card}>
      <Animated.View style={[styles.cardMarks, { transform: [{ scale: press }, { rotate: '-5deg' }] }]}>
        {stamps.map((stamp) => (
          <Picture key={stamp.id} stamp={stamp} width={stamps.length > 2 ? 54 : 76} />
        ))}
      </Animated.View>
      <View style={styles.cardText}>
        <Text style={type.small}>{stamps.length > 1 ? 'This gig earned you stamps' : 'This gig earned you a stamp'}</Text>
        <Text style={type.strong}>{stamps.map((stamp) => stamp.name).join(', ')}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  unknown: { alignItems: 'center', justifyContent: 'center' },
  row: { marginBottom: 24 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 20, marginBottom: 10 },
  rowContent: { paddingHorizontal: 14, gap: 4 },
  item: { width: 96, alignItems: 'center', gap: 4 },
  name: { fontFamily: fonts.semibold, fontSize: 13, lineHeight: 18, color: colors.text, textAlign: 'center' },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginHorizontal: 20,
    marginBottom: 16,
    padding: 16,
    borderRadius: radius.control,
    backgroundColor: colors.navyTint,
  },
  cardMarks: { flexDirection: 'row' },
  cardText: { flex: 1 },
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    backgroundColor: 'rgba(1, 45, 80, 0.55)',
  },
  sheet: {
    width: '100%',
    maxWidth: 360,
    flexGrow: 0,
    borderRadius: radius.sheet,
    backgroundColor: colors.paper,
  },
  sheetContent: { alignItems: 'center', gap: 8, padding: 24 },
  centered: { textAlign: 'center' },
  progress: { marginTop: 4, color: colors.muted },
  progressDone: { color: colors.green },
  close: { alignSelf: 'stretch', marginTop: 12 },
});
