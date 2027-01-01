import React, { Ref, RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  Pressable,
  StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TextInputProps,
  View,
  ViewStyle,
  useWindowDimensions,
} from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, fonts, radius, type } from '../theme';
import { formatMoney } from '../utils/format';

export type IconName = React.ComponentProps<typeof Ionicons>['name'];

type ButtonKind = 'primary' | 'money' | 'secondary' | 'danger' | 'link';

const BUTTON_COLORS: Record<ButtonKind, { background: string; text: string }> = {
  primary: { background: colors.navy, text: colors.white },
  money: { background: colors.gold, text: colors.navy },
  secondary: { background: colors.navyTint, text: colors.navy },
  danger: { background: colors.redTint, text: colors.red },
  link: { background: 'transparent', text: colors.navy },
};

export function Button({
  label,
  onPress,
  kind = 'primary',
  icon,
  loading = false,
  disabled = false,
  style,
  accessibilityLabel = label,
}: {
  label: string;
  onPress: () => void;
  kind?: ButtonKind;
  icon?: IconName;
  loading?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  /** Where the label alone doesn't say what it is about. */
  accessibilityLabel?: string;
}) {
  const { background, text } = BUTTON_COLORS[kind];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: disabled || loading, busy: loading }}
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: background },
        kind === 'link' && styles.buttonLink,
        pressed && styles.pressed,
        disabled && styles.disabled,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={text} />
      ) : (
        <>
          {icon && <Ionicons name={icon} size={20} color={text} />}
          <Text style={[type.strong, styles.buttonText, { color: text }]}>{label}</Text>
        </>
      )}
    </Pressable>
  );
}

export function Field({
  label,
  hint,
  secret = false,
  style,
  multiline,
  editable = true,
  ...input
}: TextInputProps & { label: string; hint?: string; secret?: boolean; ref?: Ref<TextInput> }) {
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <View
        style={[
          styles.inputBox,
          focused && styles.inputBoxFocused,
          !editable && styles.inputBoxLocked,
        ]}
      >
        <TextInput
          accessibilityLabel={label}
          // Before they type, not after the field
          accessibilityHint={hint}
          placeholderTextColor={colors.muted}
          // Shown, a password is ordinary text to the keyboard, which would make it "Sunshine1"
          {...(secret && { autoCapitalize: 'none', autoCorrect: false })}
          {...input}
          // iOS refuses to shorten what is over the limit, e.g. emoji from elsewhere, which count as one
          // on the server. Then the server is the one to say that it is too long
          maxLength={input.maxLength && (input.value?.length ?? 0) > input.maxLength ? undefined : input.maxLength}
          editable={editable}
          multiline={multiline}
          secureTextEntry={secret && !revealed}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={[
            styles.input,
            multiline && styles.inputMultiline,
            !editable && { color: colors.muted },
            style,
          ]}
        />
        {secret && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${revealed ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
            onPress={() => setRevealed(!revealed)}
            style={styles.reveal}
          >
            <Ionicons name={revealed ? 'eye-off-outline' : 'eye-outline'} size={22} color={colors.muted} />
          </Pressable>
        )}
      </View>
      {!!hint && <Text style={[type.small, styles.hint]}>{hint}</Text>}
    </View>
  );
}

/**
 * Text so large (Android's largest is 2, the iPhone's 3.6) that what stands still around
 * a list would leave it no room, so it has to scroll along.
 */
export const useLargeText = () => useWindowDimensions().fontScale > 1.7;

/** VoiceOver doesn't read what appears by itself. Android has accessibilityLiveRegion for that. */
export function useAnnounce(message: string | false | null | undefined) {
  useEffect(() => {
    if (message && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
}

/** VoiceOver or TalkBack is on. */
export function useScreenReader(): boolean {
  const [isOn, setIsOn] = useState(false);
  useEffect(() => {
    AccessibilityInfo.isScreenReaderEnabled().then(setIsOn, () => undefined);
    const changes = AccessibilityInfo.addEventListener('screenReaderChanged', setIsOn);
    return () => changes.remove();
  }, []);
  return isOn;
}

/** The keyboard's return key leads to the next field. */
export const goOn = (next: RefObject<TextInput | null>) => ({
  returnKeyType: 'next' as const,
  submitBehavior: 'submit' as const,
  onSubmitEditing: () => next.current?.focus(),
});

/** The text for FormError. Pressing the button again without a change says it again, or it seems dead by ear. */
export function useFormError() {
  const [error, show] = useState<string | null>(null);
  const shown = useRef<string | null>(null);
  const setError = useCallback((message: string | null) => {
    if (message && message === shown.current) AccessibilityInfo.announceForAccessibility(message);
    shown.current = message;
    show(message);
  }, []);
  return [error, setError] as const;
}

/** What went wrong, shown right above the button that caused it. */
export function FormError({ message }: { message: string | null }) {
  useAnnounce(message);
  if (!message) return null;
  return (
    <View style={styles.formError} accessibilityRole="alert" accessibilityLiveRegion="polite">
      <Ionicons name="alert-circle" size={20} color={colors.red} />
      <Text style={[type.small, { color: colors.red, flex: 1 }]}>{message}</Text>
    </View>
  );
}

/** Larger text would push the title off a row. */
const MAX_COIN_SCALE = 1.6;

/** The gold coin from the logo, stamped with a gig's reward. Grows with the phone's text size. */
export function Coin({ amount, size: normalSize = 54 }: { amount: number | string; size?: number }) {
  const size = normalSize * Math.min(Math.max(useWindowDimensions().fontScale, 1), MAX_COIN_SCALE);
  const label = formatMoney(amount);
  // "$12.50" needs smaller type than "$20"
  const fontSize = normalSize * 0.3 * Math.min(1, 4.4 / label.length);
  return (
    <View style={[styles.coin, { width: size, height: size, borderRadius: size / 2 }]}>
      <View style={[styles.coinRing, { borderRadius: size / 2 }]}>
        <Text
          style={[styles.coinText, { fontSize, lineHeight: fontSize * 1.2 }]}
          numberOfLines={1}
          maxFontSizeMultiplier={MAX_COIN_SCALE}
        >
          {label}
        </Text>
      </View>
    </View>
  );
}

const STATUS: Record<string, { label: string; background: string; text: string }> = {
  PENDING: { label: 'Open', background: colors.goldTint, text: '#6B4E00' },
  ACCEPTED: { label: 'In progress', background: colors.navyTint, text: colors.navy },
  COMPLETED: { label: 'Completed', background: colors.greenTint, text: colors.green },
  CANCELLED: { label: 'Cancelled', background: '#E8ECF0', text: colors.muted },
};

export function StatusPill({
  status,
  paymentStatus,
  confirming,
}: {
  status: string;
  paymentStatus?: string;
  /** Paid just now, but the server hasn't heard so yet */
  confirming?: boolean;
}) {
  const unpaid = status === 'PENDING' && paymentStatus === 'REQUIRES_PAYMENT';
  const look = unpaid
    ? confirming
      ? { label: 'Confirming payment', background: colors.navyTint, text: colors.navy }
      : { label: 'Payment needed', background: colors.redTint, text: colors.red }
    : (STATUS[status] ?? { ...STATUS.CANCELLED, label: status });
  return (
    <View style={[styles.pill, { backgroundColor: look.background }]}>
      <Text style={[styles.pillText, { color: look.text }]}>{look.label}</Text>
    </View>
  );
}

/** Pick exactly one of a few short options. */
export function Choices<T extends string | number>({
  options,
  value,
  onChange,
  floating = false,
}: {
  options: Array<{ label: string; value: T }>;
  value: T;
  onChange: (value: T) => void;
  /** White background, for use on top of the map */
  floating?: boolean;
}) {
  return (
    <View style={[styles.choices, floating && styles.choicesFloating]} accessibilityRole="radiogroup">
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            onPress={() => onChange(option.value)}
            // 40 points high, in a frame with 3 to spare
            hitSlop={{ top: 2, bottom: 2 }}
            style={[styles.choice, selected && styles.choiceSelected]}
          >
            <Text
              style={[styles.choiceText, selected && { color: colors.white }]}
              numberOfLines={1}
              // Several share one row, so they can only grow a little
              adjustsFontSizeToFit
              maxFontSizeMultiplier={1.2}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Full-width message for empty, offline and permission states. */
export function Message({
  icon,
  title,
  body,
  problem = false,
  children,
}: {
  icon: IconName;
  title: string;
  body: string;
  /** Something went wrong, so it is read out when it appears. */
  problem?: boolean;
  children?: React.ReactNode;
}) {
  useAnnounce(problem && `${title}. ${body}`);
  return (
    <View style={styles.message} accessibilityLiveRegion={problem ? 'polite' : 'none'}>
      <View style={styles.messageIcon}>
        <Ionicons name={icon} size={30} color={colors.navy} />
      </View>
      <Text accessibilityRole="header" style={[type.heading, styles.centered]}>{title}</Text>
      <Text style={[type.body, styles.centered, { color: colors.muted }]}>{body}</Text>
      {children && <View style={styles.messageActions}>{children}</View>}
    </View>
  );
}

export function Loading({ label }: { label?: string }) {
  return (
    <View style={styles.loading}>
      <ActivityIndicator size="large" color={colors.navy} />
      {!!label && <Text style={type.small}>{label}</Text>}
    </View>
  );
}

/** One gig in a list. The coin says what it pays. */
export function GigRow({
  gig,
  meta,
  onPress,
  isToDo = false,
  showStatus = false,
  confirming,
}: {
  gig: {
    title: string;
    description?: string;
    rewardAmount: number | string;
    status: string;
    paymentStatus?: string;
  };
  meta: string;
  /** `meta` asks for something, and its end says what: never cut off. */
  isToDo?: boolean;
  onPress: () => void;
  showStatus?: boolean;
  confirming?: boolean;
}) {
  // Two lines of large text end before the time or the name does
  const isLarge = useLargeText();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.navyTint }]}
    >
      <Coin amount={gig.rewardAmount} />
      <View style={styles.rowText}>
        <Text style={type.strong} numberOfLines={2}>
          {gig.title}
        </Text>
        {!!gig.description && (
          <Text style={type.small} numberOfLines={1}>
            {gig.description}
          </Text>
        )}
        <Text style={[type.small, styles.rowMeta]} numberOfLines={isToDo || isLarge ? undefined : 2}>
          {meta}
        </Text>
        {showStatus && <StatusPill status={gig.status} paymentStatus={gig.paymentStatus} confirming={confirming} />}
      </View>
      <Ionicons name="chevron-forward" size={18} color={colors.muted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 52,
    borderRadius: radius.control,
    paddingHorizontal: 20,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  // On two lines with large text or a long name, and then beside the icon
  buttonText: { flexShrink: 1, textAlign: 'center' },
  buttonLink: { minHeight: 44, paddingVertical: 8 },
  pressed: { opacity: 0.8 },
  disabled: { opacity: 0.45 },
  field: { marginBottom: 16 },
  label: { ...type.small, fontFamily: fonts.semibold, color: colors.text, marginBottom: 6 },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.inputLine,
    borderRadius: radius.control,
    // Room for the thicker focus border, so nothing shifts
    padding: 1,
  },
  inputBoxFocused: { borderWidth: 2, borderColor: colors.navy, padding: 0 },
  inputBoxLocked: { backgroundColor: colors.paper, borderColor: colors.line },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 50,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontFamily: fonts.regular,
    fontSize: 16,
    color: colors.text,
  },
  inputMultiline: { minHeight: 104, textAlignVertical: 'top' },
  reveal: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  hint: { marginTop: 6 },
  formError: {
    flexDirection: 'row',
    gap: 8,
    backgroundColor: colors.redTint,
    borderRadius: radius.control,
    padding: 12,
    marginBottom: 16,
  },
  coin: { backgroundColor: colors.gold, padding: 3 },
  coinRing: {
    flex: 1,
    borderWidth: 1.5,
    borderColor: colors.navy,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  coinText: { fontFamily: fonts.bold, color: colors.navy, textAlign: 'center' },
  pill: {
    alignSelf: 'flex-start',
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  pillText: { fontFamily: fonts.semibold, fontSize: 13, lineHeight: 18 },
  choices: {
    flexDirection: 'row',
    backgroundColor: colors.navyTint,
    borderRadius: radius.control,
    padding: 3,
  },
  choicesFloating: { backgroundColor: colors.white },
  choice: {
    flex: 1,
    minHeight: 40,
    borderRadius: radius.control - 3,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  choiceSelected: { backgroundColor: colors.navy },
  choiceText: { fontFamily: fonts.semibold, fontSize: 14, lineHeight: 20, color: colors.navy },
  message: { alignItems: 'center', paddingHorizontal: 32, paddingVertical: 40, gap: 6 },
  messageIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: colors.navyTint,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  messageActions: { marginTop: 16, alignSelf: 'stretch', gap: 8 },
  centered: { textAlign: 'center' },
  loading: { flex: 1, minHeight: 200, alignItems: 'center', justifyContent: 'center', gap: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    backgroundColor: colors.white,
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  rowText: { flex: 1, gap: 2 },
  rowMeta: { marginBottom: 2 },
});
