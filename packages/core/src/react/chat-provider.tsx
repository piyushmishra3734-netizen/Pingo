/**
 * ChatProvider - the composition root for data.
 *
 * The app hands it the `ChatService` to use; screens receive it from here and
 * never import an implementation themselves.
 *
 * The provider owns the state that more than one screen needs - the signed-in
 * user, the conversation list, connection status - and keeps it current from the
 * push event stream. Per-thread message state is deliberately *not* here; it
 * lives in `useMessages` so that opening a conversation doesn't re-render the
 * whole app.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { ChatEvent, ChatService, ConnectionState } from '../chat-service.js';
import type { Conversation, CurrentUser, User } from '../types.js';

interface ChatContextValue {
  service: ChatService;
  currentUser: CurrentUser | undefined;
  /** Everyone the signed-in user knows. Needed to resolve names and presence. */
  users: User[];
  conversations: Conversation[];
  /**
   * PINGO AI side chats this session has seen (opened, created, or that a
   * message arrived in). Kept apart from `conversations` so no list, badge or
   * picker ever shows them; a thread route resolves its conversation from
   * either. The full Recents list comes from `service.listAiChats()`.
   */
  aiSideChats: Conversation[];
  connection: ConnectionState;
  /** False until the first load of user + conversations settles. */
  ready: boolean;
  /** Total unread across all conversations - drives the dock badge. */
  totalUnread: number;
  refresh: () => Promise<void>;
}

const ChatContext = createContext<ChatContextValue | undefined>(undefined);

/**
 * The shortest gap between two reconnect-driven list rebuilds.
 *
 * One rebuild is nine queries across the whole account, so this is the
 * difference between a socket that flaps and an account that runs out of
 * egress. See where it is applied.
 */
const RECOVERY_FLOOR_MS = 30_000;

interface ChatProviderProps {
  children: ReactNode;
  /**
   * The backend. Required: the in-memory `MockChatService` used to be the
   * fallback here, which put it and its seed data into every production bundle
   * although the app always passes the real one.
   */
  service: ChatService;
}

export function ChatProvider({ children, service: injected }: ChatProviderProps) {
  // Created once per provider lifetime. A ref rather than state because the
  // service is an identity, not a value that renders.
  const serviceRef = useRef<ChatService | undefined>(undefined);
  serviceRef.current ??= injected;
  const service = serviceRef.current;

  const [currentUser, setCurrentUser] = useState<CurrentUser | undefined>();
  const [users, setUsers] = useState<User[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [aiSideChats, setAiSideChats] = useState<Conversation[]>([]);
  const [connection, setConnection] = useState<ConnectionState>(() =>
    service.connectionState(),
  );
  const [ready, setReady] = useState(false);
  /** Whether the last thing we saw was a loss, so a `connected` means recovery. */
  const wasDisconnected = useRef(false);
  /** When the last reconnect-driven rebuild ran. See the floor below. */
  const lastRecovery = useRef(0);

  /**
   * Which of the three the network has already answered, so a cache read that
   * lands late cannot paint over it. Per field, because they now arrive apart.
   */
  const fresh = useRef({ user: false, users: false, list: false });

  const load = useCallback(async () => {
    /*
     * Each of the three paints the moment it lands, not when the slowest does.
     *
     * The list is what somebody is looking at after the splash, and it used to
     * wait behind the profile read and the whole contact roster - two
     * unrelated reads, the roster the heavier of them - before replacing the
     * cached one. Every millisecond either of them took past the list was a
     * millisecond of yesterday's unread counts on screen. The cached user and
     * roster are already painted by then, so nothing renders half-formed in
     * the meantime; they are simply corrected when their own answers arrive.
     */
    const [user, contacts, list] = await Promise.all([
      service.getCurrentUser().then((value) => {
        fresh.current.user = true;
        setCurrentUser(value);
        return value;
      }),
      service.listContacts().then((value) => {
        fresh.current.users = true;
        setUsers(value);
        return value;
      }),
      service.listConversations().then((all) => {
        // Side chats never belong in the list, whatever a service or an old cache returns.
        const value = all.filter((c) => !c.aiSide);
        fresh.current.list = true;
        setConversations(value);
        // The list is the screen; a current one is as ready as it gets.
        setReady(true);
        return value;
      }),
    ]);

    // Recorded for the next cold launch. Deliberately not awaited: the screen
    // is already correct by this point and writing to disk is not the user's
    // problem.
    void service.cacheStartup({ currentUser: user, users: contacts, conversations: list, at: Date.now() });
  }, [service]);

  useEffect(() => {
    let active = true;
    /*
     * Disk first, network second, and the network always wins.
     *
     * Measured before this change: the home screen waited 2311.8ms at the
     * median for three network calls to settle, and first-interaction landed
     * within 3ms of that - so the main thread was idle the whole time and the
     * wait was purely the network. Reading the same three things back from the
     * sealed cache is one decrypt.
     *
     * `settled` is what keeps it honest. The cache is far quicker so it lands
     * first essentially always, and essentially is not always: a stale
     * snapshot painted over a fresh load would show older conversations the
     * longer someone waited, which is the one outcome worse than a spinner.
     */
    let settled = false;

    void service
      .cachedStartup()
      .then((snapshot) => {
        if (!active || settled || !snapshot) return;
        if (!fresh.current.user) setCurrentUser(snapshot.currentUser);
        if (!fresh.current.users) setUsers(snapshot.users);
        if (!fresh.current.list) setConversations(snapshot.conversations.filter((c) => !c.aiSide));
        // Ready, because there is a usable screen. Whether it is the final one
        // is not something a spinner can usefully communicate.
        setReady(true);
      })
      // The cache is an optimisation and an optimisation may not take the app
      // down with it. This is the offline path, where the load below is *also*
      // failing, so an unhandled rejection here is the launch.
      .catch(() => undefined);

    void load()
      .then(() => {
        settled = true;
      })
      .catch(() => {
        // Offline, or the server is down. Whatever the cache painted stands,
        // and every screen surfaces its own failure - there is nothing useful
        // to do here except not become an unhandled rejection.
      })
      .finally(() => {
        if (active) setReady(true);
      });

    return () => {
      active = false;
    };
  }, [load, service]);

  // Live updates. Conversation-level events are applied in place so the list
  // never flickers or loses scroll position.
  useEffect(() => {
    const unsubscribe = service.subscribe((event: ChatEvent) => {
      switch (event.type) {
        case 'conversation:updated': {
          if (event.conversation.aiSide) {
            setAiSideChats((previous) =>
              previous.some((c) => c.id === event.conversation.id)
                ? previous.map((c) => (c.id === event.conversation.id ? event.conversation : c))
                : [...previous, event.conversation],
            );
            break;
          }
          setConversations((previous) => {
            const next = previous.some((c) => c.id === event.conversation.id)
              ? previous.map((c) =>
                  c.id === event.conversation.id ? event.conversation : c,
                )
              : [...previous, event.conversation];

            // Same ordering rule as the service: pinned first, then recency.
            return [...next].sort((a, b) => {
              if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
              return b.updatedAt - a.updatedAt;
            });
          });
          break;
        }

        case 'conversation:removed': {
          setConversations((previous) =>
            previous.filter((c) => c.id !== event.conversationId),
          );
          setAiSideChats((previous) => previous.filter((c) => c.id !== event.conversationId));
          break;
        }

        case 'presence:changed': {
          setUsers((previous) =>
            previous.map((u) =>
              u.id === event.userId ? { ...u, presence: event.presence } : u,
            ),
          );
          break;
        }

        case 'typing:changed': {
          const typing = (previous: Conversation[]) =>
            previous.map((c) =>
              c.id === event.conversationId
                ? { ...c, typingUserIds: event.userIds, typingActivity: event.activity }
                : c,
            );
          setConversations(typing);
          setAiSideChats(typing);
          break;
        }

        case 'connection:changed': {
          setConnection(event.state);

          /*
           * Back online means the list is behind by however long we were gone.
           *
           * `conversation:updated` events are the only thing that had kept it
           * current, and none of them arrive over a socket that is not there -
           * so a phone returning from another app showed the previews, unread
           * counts and ordering from the moment it left. Reading once on the
           * way back is what makes the chat list agree with the threads inside
           * it.
           *
           * Guarded on the transition rather than the state: `connected` is
           * emitted on the first subscribe too, and reloading there would
           * duplicate the initial load on every launch.
           */
          /*
           * And no more often than this, however often the socket flaps.
           *
           * The transition guard is correct and was not enough. A channel that
           * rejoins - a rate limit, a timeout, a phone changing networks -
           * passes through `connecting` and back to `connected` every time, and
           * every pass is a genuine transition. Measured on the live project:
           * 925 of these nine-query rebuilds in one hour from four clients, one
           * every eleven seconds each, which took the account to 96% of its
           * egress cap.
           *
           * Thirty seconds is well under how stale a list can get before
           * somebody notices, and it turns an unbounded loop into at most two
           * rebuilds a minute per client no matter what the socket does.
           */
          if (event.state === 'connected' && wasDisconnected.current) {
            if (Date.now() - lastRecovery.current > RECOVERY_FLOOR_MS) {
              lastRecovery.current = Date.now();
              void load().catch(() => undefined);
            }
          }
          wasDisconnected.current = event.state !== 'connected';
          break;
        }

        // message:* is handled by useMessages, which owns thread state.
        default:
          break;
      }
    });

    return unsubscribe;
  }, [service]);

  // Release the mock's pending timers when the tree unmounts.
  useEffect(() => {
    return () => {
      if ('dispose' in service && typeof service.dispose === 'function') {
        (service.dispose as () => void)();
      }
    };
  }, [service]);

  const totalUnread = useMemo(
    () =>
      conversations.reduce(
        (sum, c) => sum + (c.muted ? 0 : c.unreadCount),
        0,
      ),
    [conversations],
  );

  const value = useMemo<ChatContextValue>(
    () => ({
      service,
      currentUser,
      users,
      conversations,
      aiSideChats,
      connection,
      ready,
      totalUnread,
      refresh: load,
    }),
    [service, currentUser, users, conversations, aiSideChats, connection, ready, totalUnread, load],
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat(): ChatContextValue {
  const context = useContext(ChatContext);
  if (!context) throw new Error('useChat must be used inside a <ChatProvider>');
  return context;
}

/** The chat, where there is one: `undefined` outside a <ChatProvider> (a page open while signed out). */
export function useChatIfAny(): ChatContextValue | undefined {
  return useContext(ChatContext);
}
