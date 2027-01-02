import React, { useState, useEffect, useCallback, useRef } from 'react';
import { AccessibilityInfo, Alert, AppState, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Bubble, Day, GiftedChat, IMessage, LinkMatcher, Send } from 'react-native-gifted-chat';
import { io, Socket } from 'socket.io-client';
import { API_BASE_URL } from '../../config/api.config';
import api, { authApi } from '../services/api';
import websocketService, { COME_BACK_MS, RECONNECT_MS, socketAuth } from '../services/websocket.service';
import {
  chatDrafts,
  chattingWith,
  draftArrived,
  draftKey,
  keepText,
  idToSendAgain,
  onDraftReturned,
  returnToDraft,
  returnUnconfirmed,
} from '../services/chat-drafts';
import { uuid } from '../utils/uuid';
import { useFocusEffect } from '@react-navigation/native';
import { openChat } from '../services/open-chat';
import notificationService from '../services/notification.service';
import { ChatOutbox, Sending, SendResult, watchSending } from '../services/chat-outbox';
import { currentLogin } from '../services/login';
import { isLoginExpired, inWords } from '../utils/showError';
import { openLink } from '../utils/links';
import { Person, showSafetyMenu } from '../utils/safety';
import { Button, Loading, Message, useAnnounce } from '../components/ui';
import { colors, fonts, radius, type } from '../theme';

const CATCH_UP_AGAIN_MS = 1500;
/** A notification this long after a message that arrived by itself is about that one. */
const NEWS_COUNTS_MS = 10_000;
const CHATTING_RECONNECT_MS = 2000;
/** The server refuses longer ones. */

/**
 * Unlike the library's own, leaves out what follows a link: "see x.com/menu，thanks".
 * Letters with accents, Greek and Cyrillic belong to it (a part of "münchen.de" is
 * another website), Hebrew and Arabic where a page is named; "I am done.See you" is no website.
 */
const URL_MATCHER: LinkMatcher = {
  type: 'url',
  pattern:
    /(?:[Hh][Tt][Tt][Pp][Ss]?:\/\/|[Ww]{3}\.)[\w\u00C0-\u052F\u05D0-\u05EA\u0620-\u064A\u0660-\u0669\u066E-\u06D3\u1E00-\u1EFF.~:/?#[\]@!$&'()*+,;=%-]*[\w\u00C0-\u052F\u05D0-\u05EA\u0620-\u064A\u0660-\u0669\u066E-\u06D3\u1E00-\u1EFF~/#=&%+$-](?:(?<=\([\w\u00C0-\u052F\u05D0-\u05EA\u0620-\u064A\u0660-\u0669\u066E-\u06D3\u1E00-\u1EFF.~%-]+)\))?|(?<![\w\u00C0-\u052F\u1E00-\u1EFF.@+-])(?:[A-Za-z0-9\u00C0-\u052F\u1E00-\u1EFF][A-Za-z0-9\u00C0-\u052F\u1E00-\u1EFF-]*\.)+(?:[a-z]{2,}|[A-Z]{2,})(?![\w\u00C0-\u052F\u1E00-\u1EFF.%+-]*@)(?![\w\u00C0-\u052F\u1E00-\u1EFF])(?:\/(?:[\w\u00C0-\u052F\u05D0-\u05EA\u0620-\u064A\u0660-\u0669\u066E-\u06D3\u1E00-\u1EFF.~:/?#[\]@!$&'()*+,;=%-]*[\w\u00C0-\u052F\u05D0-\u05EA\u0620-\u064A\u0660-\u0669\u066E-\u06D3\u1E00-\u1EFF~/#=&%+$-](?:(?<=\([\w\u00C0-\u052F\u05D0-\u05EA\u0620-\u064A\u0660-\u0669\u066E-\u06D3\u1E00-\u1EFF.~%-]+)\))?)?)?/g,
  getLinkUrl: (text) => (/^https?:\/\//i.test(text) ? text : `http://${text}`),
};

/** The server's limit too. */
const LONGEST_MESSAGE = 2000;

/** What can be tapped in a message, for who can't reach a part of it with a screen reader. */
const linksIn = (text: string) => [
  ...[...text.matchAll(URL_MATCHER.pattern as RegExp)].map(([link]) => ({ link, url: URL_MATCHER.getLinkUrl!(link) })),
  ...[...text.matchAll(/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g)].map(([link]) => ({ link, url: `mailto:${link}` })),
];

/** The phone's own sheet has Copy on it. */
const copyOrShare = (text: string) => void Share.share({ message: text }).catch(() => undefined);

// Gifted Chat uses what it is given as components. Written within the screen they would be new
// ones on every letter typed: Send would fade in again, and a tap on it at that moment be lost
type BubbleProps = React.ComponentProps<typeof Bubble<IMessage>>;

const Ticks = ({ pending }: Partial<IMessage>) => (pending ? <Text style={styles.sending}>Sending…</Text> : null);

function ChatBubble(props: BubbleProps & { user?: { _id: string | number } }) {
  const { user, text, createdAt, pending } = props.currentMessage;
  const who = user._id === props.user?._id ? 'You' : user.name;
  const time = new Date(createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return (
    <Bubble
      {...props}
      renderTicks={Ticks}
      wrapperStyle={{ left: styles.theirs, right: styles.mine }}
      textStyle={{ left: styles.theirText, right: styles.myText }}
      // Its own grey can hardly be read on white
      usernameStyle={styles.theirSmallText}
      // It would take "$150" and "1200 Main St" for phone numbers, and a tap would call them
      messageTextProps={{ matchers: [URL_MATCHER], phone: false, onPress: (_message, url) => openLink(url) }}
      onLongPressMessage={() => copyOrShare(text)}
      // Read as one, with who said it: the side it is on can't be heard
      touchableProps={{
        accessibilityRole: 'text',
        accessibilityLabel: `${who}: ${text}, ${pending ? 'sending' : time}`,
        accessibilityActions: [
          ...linksIn(text).map(({ link, url }) => ({ name: url, label: `Open ${link}` })),
          { name: 'copy', label: 'Copy or share' },
        ],
        onAccessibilityAction: ({ nativeEvent: { actionName } }) =>
          actionName === 'copy' ? copyOrShare(text) : openLink(actionName),
      }}
    />
  );
}

/** It works out "Today" once, and would keep saying so after midnight. */
const ChatDay = (props: React.ComponentProps<typeof Day>) => <Day key={new Date().toDateString()} {...props} />;

const SendButton = (props: React.ComponentProps<typeof Send<IMessage>>) => (
  // The circle is 36 points across
  <Send {...props} containerStyle={styles.send} sendButtonProps={{ hitSlop: 4 }}>
    <View style={styles.sendButton}>
      <Ionicons name="arrow-up" size={20} color={colors.white} />
    </View>
  </Send>
);

/** In place of the field, once nobody can write any more. */
const ChatOver = ({ notice, draft }: { notice: string; draft: string }) => (
  <View>
    <Text style={styles.over} accessibilityLiveRegion="polite">
      {notice}
    </Text>
    {/* What they had typed, or what was not sent, is still theirs */}
    {!!draft.trim() && (
      <Pressable
        accessibilityRole="button"
        accessibilityHint="Copy or share"
        style={styles.unsent}
        onPress={() => copyOrShare(draft)}
      >
        <Text style={type.small} numberOfLines={4}>{`Not sent: ${draft}`}</Text>
      </Pressable>
    )}
  </View>
);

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
  const [sending, setSending] = useState<Sending[]>([]);
  useEffect(() => watchSending(orderId, setSending), [orderId]);
  const [userId, setUserId] = useState<string>('');
  const [userName, setUserName] = useState<string>('');
  const outbox = useRef<ChatOutbox | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** Whom the field is for. */
  const person = useRef(chattingWith.get(orderId) ?? '');
  const [personId, setPersonId] = useState(person.current);
  const [draft, setDraft] = useState(chatDrafts.get(draftKey(orderId, person.current)) ?? '');
  const writeTo = useCallback(
    (id: string) => {
      chattingWith.set(orderId, id);
      if (id === person.current) return;
      const before = draftKey(orderId, person.current);
      const key = draftKey(orderId, id);
      // Written before it was known who is here
      const early = !person.current && chatDrafts.get(before);
      if (early) {
        keepText(before, '');
        returnToDraft(key, early);
      }
      person.current = id;
      setPersonId(id);
      setDraft(chatDrafts.get(key) ?? '');
    },
    [orderId],
  );
  /** The chat component empties its field once, when it first appears. */
  const appearing = useRef(true);
  const keepDraft = (text: string) => {
    const first = appearing.current;
    appearing.current = false;
    if (first && !text) return;
    keepText(draftKey(orderId, person.current), text);
    setDraft(text);
  };
  const missed = useRef<() => void>(undefined);
  useFocusEffect(
    useCallback(() => {
      // One that could not open shows none of its messages, so their news is welcome
      if (failed) return;
      openChat.orderId = orderId;
      openChat.missed = () => missed.current?.();
      return () => {
        if (openChat.orderId === orderId) openChat.orderId = '';
      };
    }, [orderId, failed]),
  );
  // It may have been sent from here before the chat was left and opened again
  useEffect(() => {
    const key = draftKey(orderId, personId);
    // Something may have come back before this was listening
    setDraft(chatDrafts.get(key) ?? '');
    return onDraftReturned(key, setDraft);
  }, [orderId, personId]);
  /** Asks again who is in this chat. */
  const lookAgain = useRef(() => {});
  /** Cancelled, before this chat was opened or since: only to read. */
  const [isOver, setIsOver] = useState(false);
  /** The server's words for why nothing can be sent: blocked, or the account deleted. */
  const [closedWhy, setClosedWhy] = useState<string | null>(null);
  const unanswered = useRef(0);
  const leaveWhenSent = useRef<(() => void) | null>(null);

  const [otherUser, setOtherUser] = useState<Person | null>(null);
  /** For the requester: whose messages are here too, though they dropped out. */
  const [earlier, setEarlier] = useState<Person[]>([]);

  // Set navigation title and the report / block menu
  useEffect(() => {
    navigation.setOptions({
      title: orderTitle,
      // Not before it is known who is in this chat, or there would be nobody to block
      headerRight: loading || (failed && !otherUser && !earlier.length) ? undefined : () => (
        <Pressable
          onPress={() =>
            showSafetyMenu({
              people: [...(otherUser ? [otherUser] : []), ...earlier.filter(({ id }) => id !== otherUser?.id)],
              orderId,
              onBlocked: () => navigation.isFocused() && navigation.goBack(),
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
  }, [navigation, orderTitle, orderId, otherUser, earlier, loading, failed]);

  /** Add messages, newest first, each one once. */
  const addMessages = useCallback((added: any[]) => {
    added.forEach((item) => {
      outbox.current?.arrived(item.id);
      draftArrived(item.id);
    });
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
    let stayBehind: (() => void) | undefined;
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    const login = currentLogin();
    /** Couldn't be opened: once there is a sign of a connection, try again without being asked. */
    let broken = false;
    const tryAgain = () => {
      if (!broken || closed) return;
      broken = false;
      setAttempt((n) => n + 1);
    };

    /** Others' messages that a listener has been told of, or found here on opening. */
    const heard = new Set<string>();
    const canBeHeard = () => navigation.isFocused() && AppState.currentState !== 'background';
    /** Those that came by catching up, say after being away, are read out too: several as one. */
    const tellOfMissed = (history: Array<{ id: string; senderId: string; senderName?: string; message: string }>) => {
      // Not on opening, when nothing here is news
      if (myId && !canBeHeard()) return;
      const news = history.filter((message) => message.senderId !== myId && !heard.has(message.id));
      news.forEach((message) => heard.add(message.id));
      if (!myId || !news.length) return;
      const from = news.every((message) => message.senderId === news[0].senderId) ? ` from ${news[0].senderName}` : '';
      AccessibilityInfo.announceForAccessibility(
        news.length === 1 ? `${news[0].senderName}: ${news[0].message}` : `${news.length} new messages${from}`,
      );
    };

    // An answer that took longer must not replace a newer one
    let historyAsked = 0;
    let historyShown = 0;
    const loadHistory = async () => {
      const request = ++historyAsked;
      const response = await api.get(`/chat/${orderId}/messages`);
      if (!closed) {
        addMessages(response.data.messages);
        tellOfMissed(response.data.messages);
        if (request > historyShown) {
          historyShown = request;
          setClosedWhy(response.data.closed ?? null);
        }
      }
      return response.data.messages as Array<{ id: string; senderId: string }>;
    };

    /** The other person in this chat, for the report / block menu. */
    let myId = '';
    let isMine = true;
    // An answer that took longer must not replace a newer one
    let asked = 0;
    let shown = 0;
    const findOther = async () => {
      const request = ++asked;
      try {
        const orderResponse = await api.get(`/orders/${orderId}`);
        const order = orderResponse.data.order ?? orderResponse.data;
        const other = order.requester?.id === myId ? order.helper : order.requester;
        if (closed || request < shown) return;
        shown = request;
        setEarlier(order.earlierHelpers ?? []);
        if (other?.id) setOtherUser({ id: other.id, name: other.name });
        isMine = order.requester?.id === myId;
        const last = person.current || order.earlierHelpers?.[0]?.id;
        if (other?.id || last) writeTo(other?.id ?? last);
        setIsOver(order.status === 'CANCELLED');
      } catch (e) {
        console.warn('Could not load order for chat menu', e);
      }
    };
    /** First who is here now, or an answer to a new helper's message would go out as if to the one before. */
    const clearNews = () => void (canBeHeard() && notificationService.clearShownAbout(orderId, 'chat'));
    const catchUp = () => findOther().then(loadHistory).then(clearNews);
    // A connection can look fine while the server can't pass messages on
    let lastNews = 0;
    missed.current = () => {
      if (myId && Math.abs(Date.now() - lastNews) > NEWS_COUNTS_MS) catchUp().catch(() => {});
    };
    lookAgain.current = () => void (myId && findOther());
    // The gig may be cancelled, or someone else take over, while this chat is open
    const handleOrderUpdate = (data: any) => {
      if (myId && data?.orderId === orderId) findOther();
    };
    const handleConnect = () => {
      if (myId) findOther();
      tryAgain();
    };
    websocketService.on('order_accepted', handleOrderUpdate);
    websocketService.on('connect', handleConnect);
    // The connection may have died unnoticed while the phone was in a pocket
    const appState = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      if (myId) {
        catchUp().catch(() => {});
      }
      tryAgain();
    });

    const initialize = async () => {
      setLoading(true);
      setFailed(null);
      appearing.current = true;
      setDraft(chatDrafts.get(draftKey(orderId, person.current)) ?? '');
      try {
        const userResponse = await api.get('/users/me');
        const currentUser = userResponse.data.user;
        if (closed) return;
        setUserId(currentUser.id);
        setUserName(currentUser.name);
        const history = await loadHistory();
        clearNews();

        myId = currentUser.id;
        await findOther();
        if (closed) return;
        // It can't be told who is here now: then it is an answer to whoever wrote last, and not to a new helper
        const writer = [...history].reverse().find(({ senderId }) => senderId !== myId);
        if (!person.current && writer) writeTo(writer.senderId);

        chatSocket = io(`${API_BASE_URL}/chat`, {
          // Not with the login of whoever uses this phone next
          auth: (callback) => (login === currentLogin() ? socketAuth(callback) : callback({})),
          transports: ['websocket', 'polling'],
          tryAllTransports: true,
        });
        stayBehind = websocketService.bringAlong(chatSocket);
        // It can share its connection with websocketService, whose pauses between
        // tries are too long for someone who is waiting to talk
        chatSocket.io.reconnectionDelayMax(CHATTING_RECONNECT_MS);
        outbox.current = new ChatOutbox(chatSocket, orderId);
        // The app was closed before these got through: theirs to send again, or not
        outbox.current.leftBehind().then((left) => {
          if (login !== currentLogin()) return;
          /** For a helper who has left since, whose field nobody sees, or kept by an older version, without saying to whom. */
          const forWhom: string[] = [];
          for (const { id, text, to } of left) {
            if (history.some((message) => message.id === id)) continue;
            // A helper only ever writes to the requester. A requester may have had several helpers
            const meant = to || (!isMine && person.current);
            const hasLeft = isMine && !!person.current && !!to && to !== person.current;
            if (meant && !hasLeft) returnUnconfirmed(draftKey(orderId, meant), id, text);
            else forWhom.push(text);
          }
          if (forWhom.length) {
            Alert.alert(
              'Message not sent',
              `About "${orderTitle}": this was not sent before the app closed. Write it again if it is still needed:\n\n${forWhom.join('\n')}`,
            );
          }
        });

        // Also after every reconnection: join again and catch up on what was missed
        const join = () => {
          clearTimeout(retry);
          const again = () => {
            clearTimeout(retry);
            if (!closed) retry = setTimeout(join, CATCH_UP_AGAIN_MS);
          };
          if (!chatSocket?.connected) return;
          chatSocket.emit('join_chat', { orderId }, (response: any) => {
            if (response.error) {
              console.error('Failed to join chat:', response.error);
              if (response.error === 'Failed to join chat') again();
              return;
            }
            catchUp().catch((error) => {
              console.error('Failed to catch up:', error);
              // Without it, there would be a gap that nobody can see
              if (!(error.response?.status < 500)) again();
            });
          });
        };
        chatSocket.on('connect', join);
        chatSocket.on('new_message', (message: any) => {
          addMessages([message]);
          // A new helper may have taken over since this chat was opened
          if (message.senderId !== currentUser.id) {
            lastNews = Date.now();
            setOtherUser({ id: message.senderId, name: message.senderName });
            writeTo(message.senderId);
            // They could write, so it is open again, e.g. after an unblock
            setClosedWhy(null);
            // It appears at the far end from the field, where nobody listening would know
            if (canBeHeard()) {
              heard.add(message.id);
              AccessibilityInfo.announceForAccessibility(`${message.senderName}: ${message.message}`);
            }
          }
        });
        chatSocket.on('disconnect', (reason) => {
          // The server hung up, most likely because this login has ended, which
          // any request finds out. Otherwise connect again: it isn't automatic here.
          if (reason !== 'io server disconnect') return;
          api
            .get('/users/me')
            .then(() => false)
            .catch(isLoginExpired)
            .then((ended) => {
              if (!ended) setTimeout(() => !closed && chatSocket?.connect(), COME_BACK_MS);
            });
        });
        chatSocket.on('connect_error', (error) => {
          console.error('Chat connection error:', error.message);
        });
      } catch (error: any) {
        console.error('Failed to initialize chat:', error);
        // They dropped out on another phone, or came from an old notification
        const refused = [403, 404].includes(error.response?.status);
        if (!closed) setFailed(refused ? 'refused' : inWords(error));
        broken = !refused;
      } finally {
        if (!closed) setLoading(false);
      }
    };

    initialize();

    // Cleanup on unmount
    return () => {
      closed = true;
      clearTimeout(retry);
      missed.current = undefined;
      websocketService.off('order_accepted', handleOrderUpdate);
      websocketService.off('connect', handleConnect);
      appState.remove();
      // Messages on their way still get there, and still report a failure
      const leave = () => {
        stayBehind?.();
        chatSocket?.io.reconnectionDelayMax(RECONNECT_MS);
        chatSocket?.disconnect();
        leaveWhenSent.current = null;
      };
      if (unanswered.current) leaveWhenSent.current = leave;
      else leave();
    };
  }, [orderId, attempt, addMessages, writeTo]);

  // Send message
  const onSend = useCallback(
    async (newMessages: IMessage[] = []) => {
      const text = newMessages[0]?.text;
      if (!text || !outbox.current) return;
      const login = currentLogin();
      unanswered.current += 1;
      const to = person.current;
      const key = draftKey(orderId, to);
      const id = idToSendAgain(key, text) ?? uuid();
      // Not even sent: the server hangs up on a megabyte, and this would come back and try again for ever
      const result: SendResult =
        text.length > LONGEST_MESSAGE
          ? { status: 'refused', reason: `Messages can have up to ${LONGEST_MESSAGE} characters. This one has ${text.length}.` }
          : await outbox.current.send(text, to, id);
      unanswered.current -= 1;
      if (!unanswered.current) leaveWhenSent.current?.();
      if (result.status === 'sent') {
        setClosedWhy(null);
        return;
      }
      const loggedOut = login !== currentLogin();
      // Not something to tell the next person on this phone
      if (loggedOut && (await authApi.getToken())) return;
      // They may be looking at something else by now
      const about = openChat.orderId === orderId ? '' : `About "${orderTitle}": `;
      if (result.status === 'unknown') {
        // It may have arrived or not: the words are kept, under the same id
        if (!loggedOut) returnUnconfirmed(key, id, text);
        Alert.alert(
          'Slow connection',
          `${about}We couldn't confirm that your message was sent. It is back in the field: send it again if it isn't in the chat.`,
        );
        return;
      }
      // Put the text back in the field, after anything that is there already. A try before
      // this one may have arrived, so only what was refused gets a new id
      if (!loggedOut) {
        if (result.status === 'offline') returnUnconfirmed(key, id, text);
        else returnToDraft(key, text);
      }
      // Refused, e.g. by a block or the content filter: say so, or it looks sent
      let why = result.status === 'refused' ? result.reason : 'No connection. Please try again in a moment.';
      if (result.status === 'refused' && result.gone) {
        // The field turns to whoever is here now, so the words are shown here too
        why += `\n\n${text}`;
        lookAgain.current();
      }
      Alert.alert('Message not sent', about + why);
    },
    [],
  );

  // Words they have typed stay in the field, so that they can copy them, or send them after an unblock
  const overNotice = isOver ? 'This gig was cancelled, so nobody can write here anymore.' : draft ? null : closedWhy;
  useAnnounce(overNotice);

  if (loading) {
    return (
      <View style={styles.screen}>
        <Loading />
      </View>
    );
  }

  if (failed === 'refused') {
    return (
      <View style={styles.screen}>
        <Message
          icon="chatbubble-ellipses-outline"
          title="This chat isn't yours any more"
          problem
          body="This chat is for the two people in the gig, and you are no longer one of them."
        />
      </View>
    );
  }
  if (failed) {
    return (
      <View style={styles.screen}>
        <Message
          icon="cloud-offline-outline"
          title="Couldn't open this chat"
          problem
          body={failed}
        >
          <Button label="Try again" onPress={() => setAttempt((n) => n + 1)} />
        </Message>
      </View>
    );
  }

  const onTheirWay = sending
    .filter(({ id }) => !messages.some((message) => message._id === id))
    .map(({ id, text, since }): IMessage => ({ _id: id, text, createdAt: new Date(since), user: { _id: userId }, pending: true }));

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <GiftedChat
        messages={onTheirWay.length ? [...onTheirWay, ...messages] : messages}
        // Old messages stay where they are being read when a new one comes in below
        listProps={{ maintainVisibleContentPosition: { minIndexForVisible: 0, autoscrollToTopThreshold: 40 } }}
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
          // No maxLength: it would cut the end off a long paste without a word. Sending says what is too long
          onChangeText: keepDraft,
          style: styles.input,
        }}
        keyboardAvoidingViewProps={{ keyboardVerticalOffset: headerHeight }}
        isSendButtonAlwaysVisible
        timeTextStyle={{ left: styles.theirSmallText, right: styles.mySmallText }}
        renderDay={ChatDay}
        isUsernameVisible
        renderAvatar={null}
        renderBubble={ChatBubble}
        renderSend={SendButton}
        {...(!!overNotice && { renderInputToolbar: <ChatOver notice={overNotice} draft={draft} /> })}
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
  theirSmallText: { fontFamily: fonts.regular, fontSize: 12, color: colors.muted },
  mySmallText: { fontFamily: fonts.regular, fontSize: 12, color: colors.white },
  sending: { fontFamily: fonts.regular, fontSize: 12, color: colors.white, paddingHorizontal: 8 },
  unsent: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 20, paddingBottom: 8 },
  // Without an end it would push the words being typed, and Send, under the keyboard
  input: { fontFamily: fonts.regular, fontSize: 16, color: colors.text, maxHeight: 130 },
  over: { ...type.small, padding: 16, textAlign: 'center' },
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
