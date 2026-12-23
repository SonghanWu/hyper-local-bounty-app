import React, { useState, useEffect, useCallback } from 'react';
import { View, StyleSheet, ActivityIndicator, Alert, TouchableOpacity, Text } from 'react-native';
import { GiftedChat, IMessage } from 'react-native-gifted-chat';
import * as SecureStore from 'expo-secure-store';
import { io, Socket } from 'socket.io-client';
import { API_BASE_URL } from '../../config/api.config';
import api from '../services/api';
import { showSafetyMenu } from '../utils/safety';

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
  const [messages, setMessages] = useState<IMessage[]>([]);
  const [userId, setUserId] = useState<string>('');
  const [userName, setUserName] = useState<string>('');
  const [socket, setSocket] = useState<Socket | null>(null);
  const [loading, setLoading] = useState(true);

  const [otherUser, setOtherUser] = useState<{ id: string; name: string } | null>(null);

  // Set navigation title and the report / block menu
  useEffect(() => {
    navigation.setOptions({
      title: `Chat: ${orderTitle}`,
      headerRight: () => (
        <TouchableOpacity
          onPress={() =>
            showSafetyMenu({
              userId: otherUser?.id,
              userName: otherUser?.name,
              orderId,
              onBlocked: () => navigation.goBack(),
            })
          }
          accessibilityLabel="Report or block"
          style={{ paddingHorizontal: 8 }}
        >
          <Text style={{ fontSize: 22, color: '#007AFF' }}>⋯</Text>
        </TouchableOpacity>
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
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#007AFF" />
      </View>
    );
  }

  return (
    <GiftedChat
      messages={messages}
      onSend={(messages) => onSend(messages)}
      user={{
        _id: userId,
        name: userName,
      }}
      textInputProps={{ placeholder: 'Type a message...', maxLength: 2000 }}
      isSendButtonAlwaysVisible
      isUserAvatarVisible
      isUsernameVisible
    />
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#fff',
  },
});
