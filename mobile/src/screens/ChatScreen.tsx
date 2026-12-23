import React, { useState, useEffect, useCallback } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Bubble, GiftedChat, IMessage, Send } from 'react-native-gifted-chat';
import * as SecureStore from 'expo-secure-store';
import { io, Socket } from 'socket.io-client';
import { API_BASE_URL } from '../../config/api.config';
import api from '../services/api';
import { showSafetyMenu } from '../utils/safety';
import { Loading } from '../components/ui';
import { colors, fonts, radius } from '../theme';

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

  // Initialize: Get user info and connect to chat
  useEffect(() => {
    let chatSocket: Socket | null = null;

    const initialize = async () => {
      try {
        // Get user info
        const userResponse = await api.get('/users/me');
        const currentUserId = userResponse.data.user.id;
        const currentUserName = userResponse.data.user.name;
        setUserId(currentUserId);
        setUserName(currentUserName);

        // Find the other person in this chat for the report / block menu
        try {
          const orderResponse = await api.get(`/orders/${orderId}`);
          const order = orderResponse.data.order ?? orderResponse.data;
          const other = order.requester?.id === currentUserId ? order.helper : order.requester;
          if (other?.id) setOtherUser({ id: other.id, name: other.name });
        } catch (e) {
          console.warn('Could not load order for chat menu', e);
        }

        // Get JWT token for Socket.io authentication
        // The token lives in SecureStore (see services/api.ts), not AsyncStorage
        const token = await SecureStore.getItemAsync('token');
        if (!token) {
          console.error('No token found');
          return;
        }

        // Connect to chat namespace
        chatSocket = io(`${API_BASE_URL}/chat`, {
          auth: { token },
          transports: ['websocket'],
        });

        chatSocket.on('connect', () => {
          console.log('✅ Connected to chat namespace');

          // Join the chat room
          chatSocket?.emit('join_chat', { orderId }, (response: any) => {
            if (response.error) {
              console.error('Failed to join chat:', response.error);
            } else {
              console.log('✅ Joined chat room successfully');
            }
          });
        });

        // Listen for new messages
        chatSocket.on('new_message', (data: any) => {
          console.log('📨 New message received:', data);

          const newMessage: IMessage = {
            _id: data.id,
            text: data.message,
            createdAt: new Date(data.createdAt),
            user: {
              _id: data.senderId,
              name: data.senderName || 'Unknown',
            },
          };

          setMessages((previousMessages) =>
            GiftedChat.append(previousMessages, [newMessage])
          );
        });

        chatSocket.on('connect_error', (error) => {
          console.error('Chat connection error:', error);
        });

        setSocket(chatSocket);

        // Load message history
        await loadMessageHistory(currentUserId);
      } catch (error) {
        console.error('Failed to initialize chat:', error);
      } finally {
        setLoading(false);
      }
    };

    initialize();

    // Cleanup on unmount
    return () => {
      if (chatSocket) {
        chatSocket.emit('leave_chat', { orderId });
        chatSocket.disconnect();
        console.log('👋 Disconnected from chat');
      }
    };
  }, [orderId]);

  // Load message history from API
  const loadMessageHistory = async (currentUserId: string) => {
    try {
      const response = await api.get(`/chat/${orderId}/messages`);
      const historyMessages = response.data.messages.map((msg: any) => ({
        _id: msg.id,
        text: msg.message,
        createdAt: new Date(msg.createdAt),
        user: {
          _id: msg.senderId,
          name: msg.senderName,
        },
      }));

      // GiftedChat expects messages in reverse chronological order
      setMessages(historyMessages.reverse());
      console.log(`📜 Loaded ${historyMessages.length} messages from history`);
    } catch (error) {
      console.error('Failed to load message history:', error);
    }
  };

  // Send message
  const onSend = useCallback(
    (newMessages: IMessage[] = []) => {
      const message = newMessages[0];
      if (!message) return;
      if (!socket?.connected) {
        Alert.alert('Message not sent', 'No connection. Please try again in a moment.');
        return;
      }

      // Send message via Socket.io
      socket.emit(
        'send_message',
        { orderId, message: message.text },
        (response: any) => {
          if (response.error) {
            // e.g. blocked user or content filter: say so, or it looks sent
            Alert.alert('Message not sent', response.error);
          } else {
            console.log('✅ Message sent successfully');
          }
        }
      );
    },
    [socket, orderId]
  );

  if (loading) {
    return (
      <View style={styles.screen}>
        <Loading />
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
        colorScheme="light"
        textInputProps={{
          placeholder: 'Type a message',
          placeholderTextColor: colors.muted,
          maxLength: 2000,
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
