import React, { useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, type } from '../theme';
import { formSheet } from '../utils/formSheet';
import { parseReward } from '../utils/reward';
import { Button, Field, FormError } from './ui';

export interface GigDraft {
  title: string;
  description: string;
  rewardAmount: number;
}

interface Props {
  visible: boolean;
  heading: string;
  submitLabel: string;
  busy: boolean;
  /** Filled in when the sheet opens, for editing an existing gig. */
  initial?: { title: string; description?: string; rewardAmount: number | string };
  rewardPlaceholder?: string;
  rewardHint?: string;
  /** Card-paid gigs keep the reward they were posted with. */
  rewardLocked?: boolean;
  note?: string;
  /** Resolve true once saved, so the next new gig starts empty. */
  onSubmit: (draft: GigDraft, changed: Partial<GigDraft>) => Promise<boolean>;
  onClose: () => void;
  /** iOS only: the closing animation has finished. */
  onDismiss?: () => void;
}

/** Bottom sheet for posting a new gig or editing one. */
export default function GigFormSheet({
  visible,
  heading,
  submitLabel,
  busy,
  initial,
  rewardPlaceholder = '20',
  rewardHint,
  rewardLocked = false,
  note,
  onSubmit,
  onClose,
  onDismiss,
}: Props) {
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [reward, setReward] = useState('');
  const [error, setError] = useState<string | null>(null);
  const opened = useRef<Partial<GigDraft>>({});
  /** Fields sent without a clear answer: the server may have them, so they are always sent again. */
  const unsure = useRef(new Set<string>());

  useEffect(() => {
    if (!visible) return;
    setError(null);
    if (initial) {
      setTitle(initial.title);
      setDescription(initial.description ?? '');
      setReward(String(Number(initial.rewardAmount)));
      opened.current = {
        title: initial.title,
        description: initial.description ?? '',
        rewardAmount: Number(initial.rewardAmount),
      };
    }
    // Only when the sheet opens: later changes must not overwrite typing
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    formSheet.opened();
    return formSheet.closed;
  }, [visible]);

  const submit = async () => {
    const rewardAmount = parseReward(reward);
    if (!title.trim()) return setError('Give your gig a title.');
    if (rewardAmount === null) return setError('Enter a reward in dollars.');
    setError(null);
    const draft: GigDraft = { title: title.trim(), description: description.trim(), rewardAmount };
    // The rest may have been changed on another phone meanwhile
    const changed: Partial<GigDraft> = Object.fromEntries(
      Object.entries(draft).filter(
        ([field, value]) => unsure.current.has(field) || value !== opened.current[field as keyof GigDraft],
      ),
    );
    const saved = await onSubmit(draft, changed);
    if (!saved) Object.keys(changed).forEach((field) => unsure.current.add(field));
    if (saved) {
      unsure.current.clear();
      setTitle('');
      setDescription('');
      setReward('');
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
      onDismiss={() => {
        formSheet.dismissed();
        onDismiss?.();
      }}
    >
      <KeyboardAvoidingView style={styles.overlay} behavior="padding">
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={[type.title, styles.heading]}>{heading}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              style={styles.close}
            >
              <Ionicons name="close" size={24} color={colors.navy} />
            </Pressable>
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
          >
            <Field
              label="What do you need done?"
              placeholder="Carry a couch up two floors"
              value={title}
              onChangeText={setTitle}
              maxLength={100}
            />
            <Field
              label="Details (optional)"
              placeholder="Size, timing, where to meet"
              value={description}
              onChangeText={setDescription}
              multiline
              maxLength={500}
            />
            <Field
              label="Reward in dollars"
              placeholder={rewardPlaceholder}
              hint={rewardLocked ? "The reward can't be changed after posting." : rewardHint}
              editable={!rewardLocked}
              value={reward}
              onChangeText={setReward}
              keyboardType="decimal-pad"
            />
            {!!note && (
              <View style={styles.note}>
                <Ionicons name="information-circle-outline" size={20} color={colors.navy} />
                <Text style={[type.small, styles.noteText]}>{note}</Text>
              </View>
            )}
            <FormError message={error} />
            <Button label={submitLabel} onPress={submit} loading={busy} />
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(1, 45, 80, 0.55)' },
  sheet: {
    maxHeight: '90%',
    backgroundColor: colors.white,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    paddingHorizontal: 20,
    paddingTop: 20,
  },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 16 },
  heading: { flex: 1, fontSize: 24, lineHeight: 30 },
  close: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.navyTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  note: {
    flexDirection: 'row',
    gap: 8,
    backgroundColor: colors.navyTint,
    borderRadius: radius.control,
    padding: 12,
    marginBottom: 16,
  },
  noteText: { flex: 1, color: colors.navy },
});
