'worklet';
/**
 * Where every part of the loading scene is at a given second. The scene is
 * drawn on a 390 x 844 stage and repeats every 15 seconds: the coin hops out of
 * the logo, walks a dog, bounces on a couch, delivers two boxes and hops back.
 *
 * Everything runs on the UI thread and only moves, turns, scales and fades.
 */

/** x, y, scale across, scale down, degrees, opacity */
export type Part = [number, number, number, number, number, number];
export type Pose = Record<string, Part>;
type Point = [number, number];
/** [second, value], eased in between */
type Keys = Point[];

export const LOOP_SECONDS = 15;
export const STAGE = { width: 390, height: 844 };
/** The coin is on the street from here on: for screens that don't open with the logo. */
export const ON_THE_STREET = 2.35;
/** Limbs and the leash are drawn as rows of short bars of this length. */
export const BAR = 10;
export const LIMB_BARS = 4;
export const LEASH_BARS = 6;
export const SKY_TILE = 560;
export const TREE_TILE = 640;

const GROUND = 560;
const RUNNER_X = 150;
const HIDDEN: Part = [0, 0, 0, 0, 0, 0];

const between = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
/** How far t is from a to b, 0 to 1 */
const part = (t: number, a: number, b: number) => between((t - a) / (b - a), 0, 1);
const mix = (a: number, b: number, k: number) => a + (b - a) * k;
const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const easeOut = (k: number) => 1 - Math.pow(1 - k, 3);
const easeIn = (k: number) => k * k * k;
/** Overshoots a little before settling */
const pop = (k: number) => 1 + 2.7 * Math.pow(k - 1, 3) + 1.7 * Math.pow(k - 1, 2);
const hump = (t: number, a: number, b: number) => {
  const k = part(t, a, b);
  return 4 * k * (1 - k);
};
/** A bump that starts at a and dies out, for landings */
const thud = (t: number, a: number, length: number) => {
  if (t < a || t > a + length) return 0;
  const k = (t - a) / length;
  return Math.sin(k * Math.PI) * (1 - k);
};
const follow = (t: number, keys: Keys) => {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [a, from] = keys[i - 1];
    const [b, to] = keys[i];
    if (t <= b) return mix(from, to, easeInOut((t - a) / (b - a)));
  }
  return keys[keys.length - 1][1];
};

/** How fast the street passes by */
const SPEED: Keys = [
  [2.1, 0], [2.6, 220], [3.6, 220], [4.2, 320], [5.8, 320], [6.4, 215], [7.0, 215],
  [7.25, 70], [8.0, 70], [8.2, 240], [11.7, 220], [12.4, 0],
];
const STEPS = 60;
/** How far it has passed by, for every 1/60 second of the loop */
const PASSED: number[] = (() => {
  const passed = [0];
  for (let i = 1; i <= LOOP_SECONDS * STEPS + 1; i++) {
    let step = 0;
    for (let j = 1; j <= 4; j++) step += follow((i - 1 + j / 4) / STEPS, SPEED) / STEPS / 4;
    passed.push(passed[i - 1] + step);
  }
  return passed;
})();
const passedBy = (t: number) => {
  const at = between(t, 0, LOOP_SECONDS) * STEPS;
  const i = Math.floor(at);
  return mix(PASSED[i], PASSED[i + 1], at - i);
};
/** Where a thing on the street is, if the coin reaches it at second `reached` */
const onStreet = (reached: number, t: number) => RUNNER_X + passedBy(reached) - passedBy(t);

/** A jump from one height to another, `rise` above the straight line */
const jump = (t: number, a: number, b: number, from: number, to: number, rise: number) => {
  const k = part(t, a, b);
  return mix(from, to, k) - rise * 4 * k * (1 - k);
};

/** Lays bars along a curve from a to b that bends towards c */
const curve = (pose: Pose, name: string, bars: number, a: Point, c: Point, b: Point, opacity: number) => {
  let [x, y] = a;
  for (let i = 1; i <= bars; i++) {
    const k = i / bars;
    const nextX = (1 - k) * (1 - k) * a[0] + 2 * k * (1 - k) * c[0] + k * k * b[0];
    const nextY = (1 - k) * (1 - k) * a[1] + 2 * k * (1 - k) * c[1] + k * k * b[1];
    const length = Math.hypot(nextX - x, nextY - y) + 0.7;
    const angle = (Math.atan2(nextY - y, nextX - x) * 180) / Math.PI;
    pose[`${name}${i - 1}`] = [x, y, length / BAR, 1, angle, opacity];
    x = nextX;
    y = nextY;
  }
};

/** `leaving` goes from 0 to 1 as the app gets ready: the coin jumps out of the picture. */
export function poseAt(total: number, leaving = 0): Pose {
  const t = total % LOOP_SECONDS;
  const passed = passedBy(t);
  const up = easeIn(leaving) * 760;
  const pose: Pose = {};

  // The logo: starts like the system's splash screen, comes closer, and is gone while the coin is out
  const near = easeInOut(part(t, 0.15, 0.95)) * (1 - easeInOut(part(t, 14.1, 14.8)));
  const logoScale = mix(0.19, 0.3, near);
  const shown = t < 7 ? 1 - easeIn(part(t, 1.75, 2.15)) : pop(part(t, 12.7, 13.1));
  const dip = 8 * (thud(t, 1.45, 0.35) + 1.6 * thud(t, 13.5, 0.45));
  const scale = logoScale * Math.max(0, shown);
  const logoX = 195 - 512 * scale;
  const logoY = 422 - 512 * scale + dip;
  const coinInFront = t > 1.72 && t < 13.24;
  const logo = (visible: boolean): Part =>
    visible && scale > 0 ? [logoX, logoY, scale, scale, 0, 1] : HIDDEN;
  pose.fingers = logo(t > 1.5 && t < 13.5);
  pose.handsBehind = logo(coinInFront);
  pose.handsInFront = logo(!coinInFront);
  const handX = 195 - 1.5 * logoScale;
  const handY = 422 - 73.5 * logoScale + dip;

  // The street
  const arrived = easeOut(part(t, 1.55, 2.15));
  const left = easeIn(part(t, 12.4, 12.85));
  const streetOpacity = arrived * (1 - left);
  const streetY = (1 - arrived) * 60 + left * 60;
  pose.street = [0, streetY, 1, 1, 0, streetOpacity];
  pose.skyRise = [0, GROUND, 1, Math.max(0, pop(part(t, 1.7, 2.35))), 0, 1];
  pose.sky = [-((passed * 0.22) % SKY_TILE), 0, 1, 1, 0, 1];
  pose.treesRise = [0, GROUND, 1, Math.max(0, pop(part(t, 1.85, 2.5))), 0, 1];
  pose.trees = [-((passed * 0.62) % TREE_TILE), 0, 1, 1, 0, 1];
  pose.dashes = [-(passed % 70), GROUND, 1, 1, 0, 1];
  const sofaX = onStreet(7.72, t);
  pose.sofaLegs = [sofaX, GROUND, 1, 1, 0, 1];
  pose.sofa = [sofaX, GROUND, 1, 1 - 0.14 * (thud(t, 7.25, 0.34) + thud(t, 8.0, 0.3)), 0, 1];
  const doorX = onStreet(11.95, t) + 10;
  pose.door = [doorX, GROUND, 1, 1, 0, 1];

  // The coin
  const running = part(t, 2.2, 2.4) * (1 - part(t, 12.45, 12.6));
  const standing = GROUND - 67;
  const seat = GROUND - 42 - 60;
  let x = RUNNER_X;
  let y = standing;
  let inAir = false;
  let turn = 0;
  if (t < 1.55) {
    x = handX;
    y = handY + 5 * part(t, 1.35, 1.5);
  } else if (t < 2.2) {
    const k = part(t, 1.55, 2.2);
    x = mix(handX, RUNNER_X, k);
    y = jump(t, 1.55, 2.2, handY, standing, 95);
    inAir = true;
    turn = 360 * easeInOut(k);
  } else if (t >= 6.85 && t < 7.25) {
    y = jump(t, 6.85, 7.25, standing, seat, 62);
    inAir = true;
  } else if (t >= 7.25 && t < 8.0) {
    y = jump(t, 7.25, 8.0, seat, seat, 150);
    inAir = true;
    turn = 360 * easeInOut(part(t, 7.32, 7.94));
  } else if (t >= 8.0 && t < 8.45) {
    y = jump(t, 8.0, 8.45, seat, standing, 50);
    inAir = true;
  } else if (t >= 12.8 && t < 13.5) {
    const k = part(t, 12.8, 13.5);
    x = mix(RUNNER_X, handX, k);
    y = jump(t, 12.8, 13.5, standing, handY, 120);
    inAir = true;
    turn = 360 * easeInOut(k);
  } else if (t >= 13.5) {
    x = handX;
    y = handY;
  }
  const stride = (passed / 84) % 1;
  const onFoot = inAir ? 0 : running;
  y -= onFoot * 4.5 * Math.abs(Math.sin(stride * 2 * Math.PI));
  const pulled = part(t, 3.75, 4.05) * (1 - part(t, 5.75, 6.0));
  const carrying = part(t, 9.5, 9.7) * (1 - part(t, 11.45, 11.6));
  turn += onFoot * mix(mix(9, -15, pulled), 2, carrying);
  const crouch =
    thud(t, 2.2, 0.28) + thud(t, 8.45, 0.26) + 0.8 * thud(t, 7.25, 0.2) + 0.8 * thud(t, 8.0, 0.2) +
    0.7 * part(t, 1.35, 1.5) * (1 - part(t, 1.5, 1.56)) +
    part(t, 12.6, 12.75) * (1 - part(t, 12.75, 12.83)) + 0.8 * thud(t, 13.5, 0.3);
  y += 8 * crouch;
  const paid = 0.12 * (thud(t, 6.35, 0.3) + thud(t, 9.05, 0.3) + thud(t, 12.3, 0.3));
  const wobble = t < 1.5 ? 7 * Math.sin(t * 22) * hump(t, 0.25, 0.8) : 0;
  pose.coin = [
    x, y - up, logoScale * (1 + 0.1 * crouch + paid), logoScale * (1 - 0.13 * crouch + paid), turn + wobble, 1,
  ];
  const awake = part(t, 0.5, 0.68) * (1 - part(t, 13.85, 14.0));
  let blink = 0;
  for (const at of [1.1, 3.2, 5.1, 8.8, 10.9, 13.7]) blink = Math.max(blink, hump(t, at, at + 0.16));
  const open = awake * (1 - blink);
  // Eyes close towards their own middle, 34 above the coin's
  pose.eyes = [0, -34 * (1 - open), 1, open, 0, open > 0.02 ? 1 : 0];
  pose.pupils = [
    t < 1.35 ? mix(-9, 9, easeInOut(part(t, 0.85, 1.1))) : 8,
    mix(0, -9, Math.max(carrying, part(t, 12.4, 12.6) * (1 - part(t, 13.4, 13.5)))) +
      8 * part(t, 1.2, 1.35) * (1 - part(t, 1.5, 1.6)),
    1, 1, 0, 1,
  ];
  const dollar = mix(1, 0.8, awake);
  pose.dollar = [0, 14 * awake, dollar, dollar, 0, 1];
  const isAloft = t > 6.95 && t < 8.35;
  const shadow = Math.max(0.3, 1 - (standing - y) / 260);
  pose.shadow = [x, GROUND + 8, shadow, shadow, 0, t > 1.8 && t < 12.9 && !isAloft ? 1 : 0];

  // Its arms and legs
  const limbs = pop(part(t, 1.5, 1.7)) * (1 - part(t, 13.25, 13.48));
  const limbOpacity = limbs > 0.05 ? 1 : 0;
  const cos = Math.cos((turn * Math.PI) / 180);
  const sin = Math.sin((turn * Math.PI) / 180);
  const onCoin = (u: number, v: number): Point => [x + u * cos - v * sin, y + u * sin + v * cos];

  for (const isBack of [true, false]) {
    const phase = (stride + (isBack ? 0.5 : 0)) % 1;
    const isDown = phase < 0.5;
    const swing = isDown ? 0 : Math.sin((phase * 2 - 1) * Math.PI);
    const stepX = isDown ? mix(20, -20, phase * 2) : mix(-20, 20, easeInOut(phase * 2 - 1));
    let hip: Point = [x + (isBack ? 5 : -5), y + 36];
    let foot: Point = [x + mix(isBack ? 9 : -9, stepX, running), standing + 67 - 17 * swing * running];
    if (inAir) {
      hip = onCoin(isBack ? 5 : -5, 36);
      foot = onCoin(isBack ? 16 : -14, isBack ? 60 : 55);
    }
    foot = [mix(hip[0], foot[0], limbs), mix(hip[1] - 14, foot[1], limbs)];
    const reach = Math.hypot(foot[0] - hip[0], foot[1] - hip[1]) || 1;
    const bend = reach < 40 ? Math.sqrt(400 - (reach * reach) / 4) * Math.min(1, limbs) * 1.5 : 0;
    const knee: Point = [
      (hip[0] + foot[0]) / 2 + ((foot[1] - hip[1]) / reach) * bend,
      (hip[1] + foot[1]) / 2 - ((foot[0] - hip[0]) / reach) * bend - up,
    ];
    const name = isBack ? 'Back' : 'Front';
    curve(pose, `leg${name}`, LIMB_BARS, [hip[0], hip[1] - up], knee, [foot[0], foot[1] - up - 4], limbOpacity);
    const shoe = Math.max(0.001, limbs);
    pose[`shoe${name}`] = [foot[0], foot[1] - up - 1, shoe, shoe, inAir ? turn : 22 * swing * running, limbOpacity];
  }

  let leashHand: Point = [x, y];
  for (const side of [-1, 1]) {
    const swing = Math.sin(stride * 2 * Math.PI) * onFoot;
    let elbow: Point = inAir ? [side * 52, -4] : [side * 50, 22];
    let hand: Point = inAir
      ? [side * 62, -24]
      : [side * 48 + 4 * swing, mix(30, 8, 0.5 + side * 0.5 * swing)];
    if (side > 0) {
      elbow = [mix(elbow[0], 54, pulled), mix(elbow[1], 8, pulled)];
      hand = [mix(hand[0], 66, pulled), mix(hand[1], 8, pulled)];
    }
    elbow = [mix(elbow[0], side * 58, carrying), mix(elbow[1], -18, carrying)];
    hand = [mix(hand[0], side * 27, carrying), mix(hand[1], -47, carrying)];
    const shoulder = onCoin(side * 38, 8);
    elbow = onCoin(mix(side * 30, elbow[0], limbs), mix(8, elbow[1], limbs));
    hand = onCoin(mix(side * 30, hand[0], limbs), mix(8, hand[1], limbs));
    if (side > 0) leashHand = hand;
    curve(
      pose, side > 0 ? 'armFront' : 'armBack', LIMB_BARS,
      [shoulder[0], shoulder[1] - up], [elbow[0], elbow[1] - up], [hand[0], hand[1] - up], limbOpacity,
    );
  }

  // $15: walk the dog, or be walked by it
  const dogOpacity = t > 2.9 && t < 6.6 ? 1 : 0;
  const dogX = t < 5 ? follow(t, [[2.9, -90], [4.0, 300]]) : follow(t, [[5.75, 300], [6.6, 500]]);
  const trot = (passed / 92 + t * 1.1) * 2 * Math.PI;
  const hop = -5 * Math.abs(Math.sin(trot / 2));
  pose.dog = [dogX, GROUND + hop, 1, 1, 2.5 * Math.sin(trot), dogOpacity];
  pose.dogShadow = [dogX, GROUND + 8, 1.15, 1, 0, dogOpacity];
  pose.paw1 = [-21, -27, 1, 1, 34 * Math.sin(trot + 0.5), 1];
  pose.paw2 = [25, -27, 1, 1, 34 * Math.sin(trot + 2.6), 1];
  pose.paw3 = [-24, -27, 1, 1, 34 * Math.sin(trot), 1];
  pose.paw4 = [22, -27, 1, 1, 34 * Math.sin(trot + 3.1), 1];
  pose.tail = [-33, -44, 1, 1, 18 * Math.sin(t * 26), 1];
  pose.dogHead = [32, -50, 1, 1, 3 * Math.sin(trot + 0.8), 1];
  pose.dogEar = [-2, -28, 1, 1, 14 + 12 * Math.sin(trot + 1), 1];
  const held = part(t, 3.68, 3.8) * (1 - part(t, 5.75, 5.85));
  const collar: Point = [dogX + 30, GROUND - 46 + hop];
  const leashEnd: Point = [mix(dogX - 74, leashHand[0], held), mix(GROUND - 4, leashHand[1], held)];
  const slack = mix(GROUND - 14, (leashEnd[1] + collar[1]) / 2 + 6, held);
  curve(pose, 'leash', LEASH_BARS, leashEnd, [(leashEnd[0] + collar[0]) / 2, slack], collar, dogOpacity * (1 - leaving));

  // $20: two boxes, from the pavement onto its head and to the doorstep
  for (const isBig of [true, false]) {
    const taken = isBig ? 9.35 : 9.9;
    const thrown = isBig ? 11.42 : 11.32;
    const onHead = taken + 0.36;
    const below = isBig ? 0 : 32; // the small one rides on the big one
    const lie = onStreet(isBig ? 9.6 : 10.15, t);
    const sway = Math.sin(t * 9 + below) * 2.2 * carrying;
    const headX = x + sway * (1 + below / 30);
    const headY = y - 39 - below;
    let boxX = lie;
    let boxY = GROUND;
    let boxTurn = 0;
    if (t >= thrown) {
      const k = part(t, thrown, thrown + 0.42);
      boxX = mix(headX, doorX - (isBig ? 38 : 34), k);
      boxY = mix(headY, GROUND - 24 - below, k) - 50 * 4 * k * (1 - k);
      boxTurn = 360 * easeInOut(k) + sway * (1 - k);
    } else if (t >= onHead) {
      boxX = headX;
      boxY = headY;
      boxTurn = sway * 1.4;
    } else if (t >= taken) {
      const k = part(t, taken, onHead);
      boxX = mix(lie, headX, k);
      boxY = mix(GROUND, headY, k) - 56 * 4 * k * (1 - k);
      boxTurn = -360 * easeInOut(k);
    }
    pose[isBig ? 'boxBig' : 'boxSmall'] = [
      boxX, boxY + streetY, 1, 1, boxTurn, t > 8 && t < 13 ? streetOpacity : 0,
    ];
  }

  // Prices: up with the job, into the coin once it is done
  const pin = (from: number, done: number, pinX: number, pinY: number): Part => {
    if (t <= from || t >= done + 0.38) return HIDDEN;
    const k = easeIn(part(t, done, done + 0.38));
    const size = Math.max(0.001, pop(part(t, from, from + 0.4)) * (1 - 0.72 * k));
    return [mix(pinX, x, k), mix(pinY, y + 12, k) - 46 * 4 * k * (1 - k) + 3 * Math.sin(t * 5), size, size, 0, 1];
  };
  pose.pin15 = pin(3.7, 6.0, 232, 430);
  pose.pin40 = pin(6.55, 8.7, 250, 352);
  pose.pin20 = pin(9.3, 11.95, 250, 430);
  return pose;
}
