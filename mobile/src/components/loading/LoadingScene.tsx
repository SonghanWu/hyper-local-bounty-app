import React, { createContext, useContext, useEffect, useState } from 'react';
import { Image, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
  Easing,
  SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { colors, type } from '../../theme';
import { BAR, LEASH_BARS, LIMB_BARS, LOOP_SECONDS, ON_THE_STREET, Pose, poseAt, SKY_TILE, STAGE, TREE_TILE } from './pose';
import { SpriteName, sprites } from './sprites';

const LEAVE_MS = 350;
/** What is seen of the stage inside a list: from the highest jump to the road. */
const STREET_TOP = 235;
const STREET_BOTTOM = 610;

const PoseContext = createContext<SharedValue<Pose> | null>(null);

function usePart(name: string) {
  const pose = useContext(PoseContext)!;
  return useAnimatedStyle(() => {
    const [x, y, scaleX, scaleY, turn, opacity] = pose.value[name];
    return {
      opacity,
      transform: [{ translateX: x }, { translateY: y }, { rotate: `${turn}deg` }, { scaleX }, { scaleY }],
    };
  });
}

/** A drawing that stays where it is within its group. */
function Still({ sprite, x = 0 }: { sprite: SpriteName; x?: number }) {
  const { source, box } = sprites[sprite];
  return (
    <Image
      source={source}
      fadeDuration={0}
      style={{ position: 'absolute', left: box[0] + x, top: box[1], width: box[2], height: box[3] }}
    />
  );
}

/** Things that move together, around the group's top left corner. */
function Group({ name, children }: { name: string; children: React.ReactNode }) {
  return <Animated.View style={[styles.group, usePart(name)]}>{children}</Animated.View>;
}

function Sprite({ sprite, name = sprite }: { sprite: SpriteName; name?: string }) {
  return (
    <Group name={name}>
      <Still sprite={sprite} />
    </Group>
  );
}

function Bar({ name, thickness }: { name: string; thickness: number }) {
  return (
    <Animated.View
      style={[styles.bar, { height: thickness, top: -thickness / 2, transformOrigin: [0, thickness / 2, 0] }, usePart(name)]}
    />
  );
}

const Curve = ({ name, bars = LIMB_BARS, thickness = 5 }: { name: string; bars?: number; thickness?: number }) => (
  <>
    {Array.from({ length: bars }, (_, i) => (
      <Bar key={i} name={`${name}${i}`} thickness={thickness} />
    ))}
  </>
);

/** Everything on the 390 x 844 stage, back to front. */
const Stage = React.memo(function Stage({ from, leaving }: { from: number; leaving?: SharedValue<number> }) {
  const seconds = useSharedValue(from);
  useEffect(() => {
    // With "Reduce motion" on, the phone skips to the end: the same picture, standing still
    seconds.value = withRepeat(
      withTiming(from + LOOP_SECONDS, { duration: LOOP_SECONDS * 1000, easing: Easing.linear }),
      -1,
    );
  }, []);
  const pose = useDerivedValue(() => poseAt(seconds.value, leaving?.value ?? 0));

  return (
    <PoseContext.Provider value={pose}>
      <Group name="street">
        <Group name="skyRise">
          <Group name="sky">
            <Still sprite="sky" />
            <Still sprite="sky" x={SKY_TILE} />
          </Group>
        </Group>
        <Group name="treesRise">
          <Group name="trees">
            <Still sprite="trees" />
            <Still sprite="trees" x={TREE_TILE} />
          </Group>
        </Group>
        <Sprite sprite="door" />
        <View style={styles.ground} />
        <Sprite sprite="dashes" />
        <Sprite sprite="sofaLegs" />
        <Sprite sprite="sofa" />
        <Sprite sprite="shadow" />
        <Sprite sprite="shadow" name="dogShadow" />
      </Group>
      <Sprite sprite="fingers" />
      <Curve name="leash" bars={LEASH_BARS} thickness={3} />
      <Group name="dog">
        <Sprite sprite="pawBack" name="paw1" />
        <Sprite sprite="pawBack" name="paw2" />
        <Sprite sprite="tail" />
        <Still sprite="dogBody" />
        <Sprite sprite="pawFront" name="paw3" />
        <Sprite sprite="pawFront" name="paw4" />
        <Group name="dogHead">
          <Still sprite="dogHead" />
          <Sprite sprite="dogEar" />
          <Still sprite="dogCollar" />
        </Group>
      </Group>
      <Sprite sprite="hands" name="handsBehind" />
      <Curve name="armBack" />
      <Curve name="legBack" />
      <Sprite sprite="shoe" name="shoeBack" />
      <Curve name="legFront" />
      <Sprite sprite="shoe" name="shoeFront" />
      <Group name="coin">
        <Still sprite="coin" />
        <Sprite sprite="dollar" />
        <Group name="eyes">
          <Still sprite="eyes" />
          <Sprite sprite="pupils" />
        </Group>
      </Group>
      <Curve name="armFront" />
      <Sprite sprite="boxBig" />
      <Sprite sprite="boxSmall" />
      <Sprite sprite="hands" name="handsInFront" />
      <Sprite sprite="pin15" />
      <Sprite sprite="pin40" />
      <Sprite sprite="pin20" />
    </PoseContext.Provider>
  );
});

/**
 * Covers the app while it starts, beginning with the logo as the system's splash
 * screen shows it. Once `ready`, the app below can be used at once, and this
 * fades away.
 */
export function StartScene({ ready }: { ready: boolean }) {
  const { width, height } = useWindowDimensions();
  const [gone, setGone] = useState(false);
  const leaving = useSharedValue(0);
  useEffect(() => {
    if (!ready) return;
    leaving.value = withTiming(1, { duration: LEAVE_MS, easing: Easing.linear });
    const timer = setTimeout(() => setGone(true), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [ready]);
  const fade = useAnimatedStyle(() => ({ opacity: 1 - leaving.value }));

  if (gone) return null;
  const scale = width / STAGE.width;
  return (
    <Animated.View
      style={[styles.cover, fade]}
      pointerEvents={ready ? 'none' : 'auto'}
      accessible={!ready}
      accessibilityRole="progressbar"
      accessibilityLabel="Starting PinGig"
      accessibilityElementsHidden={ready}
      importantForAccessibility={ready ? 'no-hide-descendants' : 'yes'}
    >
      <View style={[styles.stage, { top: (height - STAGE.height * scale) / 2, transform: [{ scale }] }]}>
        <Stage from={0} leaving={leaving} />
      </View>
    </Animated.View>
  );
}

/** The coin out on the street, for a list that is still being looked up. */
export function StreetScene({ label }: { label: string }) {
  const { width } = useWindowDimensions();
  const scale = width / STAGE.width;
  // Not a flash of a picture when the list comes at once
  const opacity = useSharedValue(0);
  useEffect(() => {
    opacity.value = withTiming(1, { duration: 250 });
  }, []);
  const fade = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <View style={styles.street} testID="loading">
      <Animated.View
        style={[styles.strip, { height: (STREET_BOTTOM - STREET_TOP) * scale }, fade]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <View style={[styles.stage, { top: -STREET_TOP * scale, transform: [{ scale }] }]}>
          <Stage from={ON_THE_STREET} />
        </View>
      </Animated.View>
      <Text style={type.small}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.white, overflow: 'hidden' },
  stage: { position: 'absolute', left: 0, width: STAGE.width, height: STAGE.height, transformOrigin: [0, 0, 0] },
  // As large as the stage: Android cuts off what sticks out of a fading group
  group: { position: 'absolute', left: 0, top: 0, width: STAGE.width, height: STAGE.height, transformOrigin: [0, 0, 0] },
  bar: { position: 'absolute', left: 0, width: BAR, backgroundColor: colors.navy },
  ground: { position: 'absolute', left: -20, right: -20, top: 560, height: 4, backgroundColor: colors.navy },
  street: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingBottom: 24 },
  strip: { alignSelf: 'stretch', overflow: 'hidden' },
});
