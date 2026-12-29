import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Bubble, GiftedChat, IMessage, Send } from 'react-native-gifted-chat';
import { io, Socket } from 'socket.io-client';
import { API_BASE_URL } from '../../config/api.config';
import api from '../services/api';
import { socketAuth } from '../services/websocket.service';
import { showSafetyMenu } from '../utils/safety';
import { Button, Loading, Message } from '../components/ui';
import { colors, fonts, radius } from '../theme';

const SEND_TIMEOUT_MS = 10000;
const CONNECT_TIMEOUT_MS = 5000;

interface ChatScreenProps {
  route: {
    params: {
      orderId: string;
      orderTitle: string;
    };
  };
  navigation: any;
}

export default function ChatScreen({ route, navigation }: ChatScreenProps) {
  const { orderId, orderTitle } = route.params;
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const [messages, setMessages] = useState<IMessage[]>([]);
  const [userId, setUserId] = useState<string>('');
  const [userName, setUserName] = useState<string>('');
  const [socket, setSocket] = useState<Socket | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState('');
  const unanswered = useRef(0);
  const leaveWhenSent = useRef<(() => void) | null>(null);

  const [otherUser, setOtherUser] = useState<{ id: string; name: string } | null>(null);

  // Set navigation title and the report / block menu
  useEffect(() => {
    navigation.setOptions({
      title: orderTitle,
      headerRight: () => (
        <Pressable
          onPress={() =>
            showSafetyMenu({
              userId: otherUser?.id,
              userName: otherUser?.name,
              orderId,
              onBlocked: () => navigation.goBack(),
            })
          }
          accessibilityLabel="Report or block"
          accessibilityRole="button"
          style={styles.more}
        >
          <Ionicons name="ellipsis-horizontal" size={22} color={colors.navy} />
        </Pressable>
      ),
    });
  }, [navigation, orderTitle, orderId, otherUser]);

  /** Add messages, newest first, each one once. */
  const addMessages = useCallback((added: any[]) => {
    setMessages((previous) => {
      const byId = new Map(previous.map((message) => [message._id, message]));
      for (const item of added) {
        byId.set(item.id, {
          _id: item.id,
          text: item.message,
          createdAt: new Date(item.createdAt),
          user: { _id: item.senderId, name: item.senderName || 'Unknown' },
        });
      }
      return [...byId.values()].sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    });
  }, []);

  // Who is talking, then the messages so far, then the live connection
  useEffect(() => {
    let chatSocket: Socket | null = null;
    let closed = false;

    const loadHistory = async () => {
      const response = await api.get(`/chat/${orderId}/messages`);
      if (!closed) addMessages(response.data.messages);
    };

    const initialize = async () => {
      setLoading(true);
      setFailed(false);
      try {
        const userResponse = await api.get('/users/me');
        const currentUser = userResponse.data.user;
        if (closed) return;
        setUserId(currentUser.id);
        setUserName(currentUser.name);
        await loadHistory();

        // Find the other person in this chat for the report / block menu
        try {
          const orderResponse = await api.get(`/orders/${orderId}`);
          const order = orderResponse.data.order ?? orderResponse.data;
          const other = order.requester?.id === currentUser.id ? order.helper : order.requester;
          if (other?.id) setOtherUser({ id: other.id, name: other.name });
        } catch (e) {
          console.warn('Could not load order for chat menu', e);
        }
        if (closed) return;

        chatSocket = io(`${API_BASE_URL}/chat`, {
          auth: socketAuth,
          transports: ['websocket', 'polling'],
          tryAllTransports: true,
        });

        // Also after every reconnection: join again and catch up on what was missed
        chatSocket.on('connect', () => {
          chatSocket?.emit('join_chat', { orderId }, (response: any) => {
            if (response.error) {
              console.error('Failed to join chat:', response.error);
              return;
            }
            loadHistory().catch((error) => console.error('Failed to catch up:', error));
          });
        });
        chatSocket.on('new_message', (message: any) => {
          addMessages([message]);
          // A new helper may have taken over since this chat was opened
          if (message.senderId !== currentUser.id) {
            setOtherUser({ id: message.senderId, name: message.senderName });
          }
        });
        chatSocket.on('connect_error', (error) => {
          console.error('Chat connection error:', error.message);
        });

        setSocket(chatSocket);
      } catch (error) {
        console.error('Failed to initialize chat:', error);
        if (!closed) setFailed(true);
      } finally {
        if (!closed) setLoading(false);
      }
    };

    initialize();

    // Cleanup on unmount
    return () => {
      closed = true;
      // Messages on their way still get there, and still report a failure
      const leave = () => {
        chatSocket?.disconnect();
        leaveWhenSent.current = null;
      };
      if (unanswered.current) leaveWhenSent.current = leave;
      else leave();
    };
  }, [orderId, attempt, addMessages]);

  // Send message
  const onSend = useCallback(
    (newMessages: IMessage[] = []) => {
      const text = newMessages[0]?.text;
      if (!text) return;
      // The field is already empty: put the text back unless there is a new one
      const notSent = (reason: string) => {
        setDraft((current) => current || text);
        Alert.alert('Message not sent', reason);
      };
      if (!socket) return;

      // While the chat is still connecting, the socket holds the message back
      // and drops it when the time is up
      const connected = socket.connected;
      unanswered.current += 1;
      socket
        .timeout(connected ? SEND_TIMEOUT_MS : CONNECT_TIMEOUT_MS)
        .emit('send_message', { orderId, message: text }, (timedOut: Error | null, response: any) => {
          const offline = !connected && !socket.connected;
          unanswered.current -= 1;
          if (!unanswered.current) leaveWhenSent.current?.();
          if (timedOut && offline) {
            notSent('No connection. Please try again in a moment.');
          } else if (timedOut) {
            // It may have arrived, so don't invite sending it twice
            Alert.alert(
              'Slow connection',
              "We couldn't confirm that your message was sent. Check the chat before you send it again.",
            );
          } else if (response.error) {
            // e.g. blocked user or content filter: say so, or it looks sent
            notSent(response.error);
          }
        });
    },
    [socket, orderId],
  );

  if (loading) {
    return (
      <View style={styles.screen}>
        <Loading />
      </View>
    );
  }

  if (failed) {
    return (
      <View style={styles.screen}>
        <Message
          icon="cloud-offline-outline"
          title="Couldn't open this chat"
          body="Check your connection and try again."
        >
          <Button label="Try again" onPress={() => setAttempt((n) => n + 1)} />
        </Message>
      </View>
    );
  }

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <GiftedChat
        messages={messages}
        onSend={(messages) => onSend(messages)}
        user={{
          _id: userId,
          name: userName,
        }}
        text={draft}
        colorScheme="light"
        textInputProps={{
          placeholder: 'Type a message',
          placeholderTextColor: colors.muted,
          maxLength: 2000,
          onChangeText: setDraft,
          style: styles.input,
        }}
        keyboardAvoidingViewProps={{ keyboardVerticalOffset: headerHeight }}
        isSendButtonAlwaysVisible
        isUsernameVisible
        renderAvatar={null}
        renderBubble={(props) => (
          <Bubble
            {...props}
            wrapperStyle={{ left: styles.theirs, right: styles.mine }}
            textStyle={{ left: styles.theirText, right: styles.myText }}
          />
        )}
        renderSend={(props) => (
          <Send {...props} containerStyle={styles.send}>
            <View style={styles.sendButton}>
              <Ionicons name="arrow-up" size={20} color={colors.white} />
            </View>
          </Send>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  more: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  theirs: { backgroundColor: colors.white, borderRadius: radius.control, padding: 2 },
  mine: { backgroundColor: colors.navy, borderRadius: radius.control, padding: 2 },
  theirText: { fontFamily: fonts.regular, fontSize: 16, lineHeight: 22, color: colors.text },
  myText: { fontFamily: fonts.regular, fontSize: 16, lineHeight: 22, color: colors.white },
  input: { fontFamily: fonts.regular, fontSize: 16, color: colors.text },
  send: { justifyContent: 'center', paddingHorizontal: 8, paddingVertical: 4 },
  sendButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.navy,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
