import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Alert, Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import api from '../services/api';
import { colors, fonts, radius, type } from '../theme';
import type { IconName } from './ui';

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

const ICONS: Record<string, IconName> = {
  'first-favor': 'heart',
  'first-ask': 'megaphone',
  'quick-start': 'flash',
  'both-sides': 'swap-horizontal',
  'on-a-roll': 'flame',
  'high-five': 'hand-left',
  'new-faces': 'people',
  'local-legend': 'trophy',
};

/** Nothing depends on stamps, so without an answer there simply are none to see. */
async function loadStamps(): Promise<Stamp[]> {
  try {
    const { data } = await api.get('/users/me/stamps');
    return data?.stamps ?? [];
  } catch {
    return [];
  }
}

function StampMark({ stamp, size }: { stamp: Stamp; size: number }) {
  const earned = !!stamp.earnedAt;
  return (
    <View
      style={[
        styles.mark,
        { width: size, height: size, borderRadius: size / 2 },
        earned ? styles.markEarned : styles.markOpen,
      ]}
    >
      <Ionicons name={ICONS[stamp.id] ?? 'ribbon'} size={size * 0.46} color={earned ? colors.white : colors.muted} />
    </View>
  );
}

/** All stamps in one row, the earned ones first. */
export function StampRow() {
  const [stamps, setStamps] = useState<Stamp[]>([]);

  useFocusEffect(
    useCallback(() => {
      let onScreen = true;
      loadStamps().then((now) => {
        // Without signal, what was here stays
        if (onScreen && now.length) setStamps(now);
      });
      return () => {
        onScreen = false;
      };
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
        {ordered.map((stamp) => {
          const progress = stamp.earnedAt ? 'earned' : `${stamp.have} of ${stamp.need}`;
          return (
            <Pressable
              key={stamp.id}
              accessibilityRole="button"
              accessibilityLabel={`${stamp.name}, ${progress}`}
              onPress={() => Alert.alert(stamp.name, `${stamp.how} ${stamp.earnedAt ? 'Done!' : `So far: ${progress}.`}`)}
              style={({ pressed }) => [styles.item, pressed && { opacity: 0.7 }]}
            >
              <StampMark stamp={stamp} size={52} />
              <Text style={[styles.name, !stamp.earnedAt && { color: colors.muted }]} maxFontSizeMultiplier={1.3}>
                {stamp.name}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

/** On a finished gig: the stamps it earned, pressed onto the page. */
export function NewStamps({ orderId }: { orderId: string }) {
  const [stamps, setStamps] = useState<Stamp[]>([]);
  const press = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    let onScreen = true;
    setStamps([]);
    loadStamps().then(async (all) => {
      const earned = all.filter((stamp) => stamp.orderId === orderId);
      if (!earned.length) return;
      const still = await AccessibilityInfo.isReduceMotionEnabled().catch(() => true);
      if (!onScreen) return;
      setStamps(earned);
      if (still) return;
      press.setValue(1.8);
      Animated.spring(press, { toValue: 1, friction: 5, tension: 120, useNativeDriver: true }).start();
    });
    return () => {
      onScreen = false;
      press.stopAnimation();
    };
  }, [orderId, press]);

  if (!stamps.length) return null;
  return (
    <View style={styles.card}>
      <Animated.View style={[styles.cardMarks, { transform: [{ scale: press }, { rotate: '-8deg' }] }]}>
        {stamps.map((stamp) => (
          <StampMark key={stamp.id} stamp={stamp} size={44} />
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
  mark: { alignItems: 'center', justifyContent: 'center' },
  markEarned: { backgroundColor: colors.navy, borderWidth: 2, borderColor: colors.navy },
  markOpen: { borderWidth: 2, borderStyle: 'dashed', borderColor: colors.inputLine },
  row: { marginBottom: 24 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 20, marginBottom: 10 },
  rowContent: { paddingHorizontal: 12 },
  item: { width: 80, alignItems: 'center', gap: 6 },
  name: { fontFamily: fonts.semibold, fontSize: 12, lineHeight: 16, color: colors.text, textAlign: 'center' },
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
  cardMarks: { flexDirection: 'row', gap: 6 },
  cardText: { flex: 1 },
});
