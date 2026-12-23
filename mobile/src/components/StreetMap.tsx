import React, { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, StyleSheet, View } from 'react-native';
import { colors } from '../theme';
import { Coin } from './ui';

/** Reward pins, positioned in percent of the map. */
const PINS = [
  { amount: 15, left: '58%', top: '20%', size: 44 },
  { amount: 40, left: '80%', top: '37%', size: 54 },
  { amount: 25, left: '70%', top: '60%', size: 46 },
] as const;

const STREETS = ['8%', '30%', '52%', '74%', '94%'] as const;

/** The sign-in backdrop: a few city blocks with gigs dropping onto them. */
export default function StreetMap() {
  const drops = useRef(PINS.map(() => new Animated.Value(0))).current;

  useEffect(() => {
    let cancelled = false;
    AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => true)
      .then((reduceMotion) => {
        if (cancelled) return;
        if (reduceMotion) return drops.forEach((drop) => drop.setValue(1));
        Animated.stagger(
          140,
          drops.map((drop) =>
            Animated.spring(drop, { toValue: 1, friction: 6, tension: 70, useNativeDriver: true }),
          ),
        ).start();
      });
    return () => {
      cancelled = true;
    };
  }, [drops]);

  return (
    <View
      style={styles.map}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={styles.grid}>
        {STREETS.map((offset, i) => (
          <React.Fragment key={offset}>
            <View style={[styles.street, { top: offset, height: i === 2 ? 16 : 7 }]} />
            <View style={[styles.avenue, { left: offset, width: i === 3 ? 16 : 7 }]} />
          </React.Fragment>
        ))}
      </View>
      {PINS.map((pin, i) => (
        <Animated.View
          key={pin.amount}
          style={[
            styles.pin,
            {
              left: pin.left,
              top: pin.top,
              opacity: drops[i],
              transform: [
                { translateY: drops[i].interpolate({ inputRange: [0, 1], outputRange: [-60, 0] }) },
              ],
            },
          ]}
        >
          <View
            style={[
              styles.tail,
              { width: pin.size * 0.5, height: pin.size * 0.5, top: pin.size * 0.62 },
            ]}
          />
          <Coin amount={pin.amount} size={pin.size} />
        </Animated.View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  map: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.navy, overflow: 'hidden' },
  grid: {
    position: 'absolute',
    left: '-30%',
    right: '-30%',
    top: '-50%',
    bottom: '-50%',
    transform: [{ rotate: '-18deg' }],
  },
  street: { position: 'absolute', left: 0, right: 0, backgroundColor: colors.navyLight },
  avenue: { position: 'absolute', top: 0, bottom: 0, backgroundColor: colors.navyLight },
  pin: { position: 'absolute', alignItems: 'center' },
  tail: {
    position: 'absolute',
    backgroundColor: colors.gold,
    borderBottomRightRadius: 3,
    transform: [{ rotate: '45deg' }],
  },
});
