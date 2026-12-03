import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Send, User, Clock, CheckCheck } from 'lucide-react';
import { socket } from '../services/socket';

type Role = 'speaker' | 'display';

type ChatMessage = {
  id: string;
  seq: number;
  room: string;
  senderId: string;
  senderRole: Role;
  text: string;
  ts: number;
};

type PresenceUser = {
  id: string;
  clientId: string;
  role: Role;
  joinedAt: number;
};

type TypingEvent = { clientId: string; userId: string; role: Role; typing: boolean };
type TypingUser = { clientId: string; userId: string; role: Role; until: number };

// Same expiry the server uses for typing indicators.
const TYPING_EXPIRY_MS = 3000;

function myUserId() {
  let id = sessionStorage.getItem('vcribeUserId');
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem('vcribeUserId', id);
  }
  return id;
}

function readCheck(read: boolean) {
  return read ? <CheckCheck size={14} strokeWidth={1.5} /> : <Check size={14} strokeWidth={1.5} />;
}

interface ChatProps {
  /** Room code – chat only activates once the room is joined. */
  code: string | null;
  role: Role;
  /** Called when the unread count changes (speaker shows a notification). */
  onUnreadChange?: (count: number) => void;
}

export default function Chat({ code, role, onUnreadChange }: ChatProps) {
  const me = myUserId();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Ids of messages already rendered – dedupes history replays and reconnects.
  const seenIdsRef = useRef<Set<string>>(new Set());
  // Ids of messages from the other party that the user has not marked read yet.
  const unreadIdsRef = useRef<Set<string>>(new Set());
  const [online, setOnline] = useState<PresenceUser[]>([]);
  const [typing, setTyping] = useState<TypingUser[]>([]);
  const [input, setInput] = useState('');
  const [chatOpen, setChatOpen] = useState(false);
  const typingTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const sorted = useCallback(
    () => [...messages].sort((a, b) => a.seq - b.seq || a.ts - b.ts),
    [messages],
  );

  const emitReadReceipt = useCallback(
    (messageId: string) => {
      socket.emit('chat:read', { messageId });
    },
    [],
  );

  const [unreadCount, setUnreadCountState] = useState(0);

  const setUnreadCount = useCallback(
    (count: number) => {
      setUnreadCountState(count);
      onUnreadChange?.(count);
    },
    [onUnreadChange],
  );

  const markUnreadRead = useCallback(() => {
    if (unreadIdsRef.current.size === 0) return;
    for (const messageId of unreadIdsRef.current) emitReadReceipt(messageId);
    unreadIdsRef.current = new Set();
    setUnreadCount(0);
  }, [emitReadReceipt, setUnreadCount]);

  useEffect(() => {
    if (!code) return;

    // Join the chat for this room. Replayed history gives persistence across
    // tab reloads; the server keeps messages ordered by seq.
    socket.emit(
      'chat:join',
      { code, userId: me, role },
      (ack: { ok?: boolean; history?: ChatMessage[]; users?: PresenceUser[] }) => {
        if (!ack?.ok) return;
        const next = new Set(seenIdsRef.current);
        const fresh = (ack.history ?? []).filter((m) => {
          if (next.has(m.id)) return false;
          next.add(m.id);
          return true;
        });
        seenIdsRef.current = next;
        setMessages(fresh.sort((a, b) => a.seq - b.seq));
        setOnline(ack.users ?? []);
      },
    );

    const onMessage = (message: ChatMessage) => {
      // Deduplication: ignore anything we already rendered (reconnect replay).
      if (seenIdsRef.current.has(message.id)) return;
      seenIdsRef.current.add(message.id);

      setMessages((current) => {
        const updated = [...current, message].sort((a, b) => a.seq - b.seq || a.ts - b.ts);
        return updated;
      });

      if (message.senderId !== me) {
        // The other party said something. Mark it read once it is visible,
        // and count it as unread until the teacher looks at the chat.
        unreadIdsRef.current.add(message.id);
        if (chatOpen) {
          emitReadReceipt(message.id);
          unreadIdsRef.current.delete(message.id);
        } else {
          setUnreadCountState((n) => n + 1);
          onUnreadChange?.(unreadIdsRef.current.size);
        }
      }
    };

    const onPresence = ({ users }: { users: PresenceUser[] }) => setOnline(users);

    const onTyping = (payload: TypingEvent) => {
      const existing = typingTimersRef.current.get(payload.clientId);
      if (existing) clearTimeout(existing);
      setTyping((current) => {
        const next = current.filter((t) => t.clientId !== payload.clientId);
        if (payload.typing) {
          next.push({ ...payload, until: Date.now() + TYPING_EXPIRY_MS });
          const timer = setTimeout(() => {
            typingTimersRef.current.delete(payload.clientId);
            setTyping((t) => t.filter((x) => x.clientId !== payload.clientId));
          }, TYPING_EXPIRY_MS);
          typingTimersRef.current.set(payload.clientId, timer);
        }
        return next;
      });
    };

    const onRead = ({ messageId, by }: { messageId: string; by: string }) => {
      setMessages((current) =>
        current.map((m) =>
          m.senderId === me && m.id === messageId ? { ...m, read: true } : m,
        ),
      );
      if (by !== me) unreadIdsRef.current.delete(messageId);
      if (unreadIdsRef.current.size === 0) setUnreadCountState(0);
    };

    socket.on('chat.message', onMessage);
    socket.on('chat.presence', onPresence);
    socket.on('chat.typing', onTyping);
    socket.on('chat.read', onRead);

    return () => {
      socket.off('chat.message', onMessage);
      socket.off('chat.presence', onPresence);
      socket.off('chat.typing', onTyping);
      socket.off('chat.read', onRead);
      typingTimersRef.current.forEach((t) => clearTimeout(t as unknown as number));
      typingTimersRef.current = new Map();
    };
  }, [code, role, me, chatOpen, emitReadReceipt, onUnreadChange]);

  const sendMessage = (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || !code) return;
    socket.emit('chat:message', { text }, (ack: { ok?: boolean }) => {
      if (ack?.ok) setInput('');
    });
  };

  const sendTyping = (typing: boolean) => {
    socket.emit('chat:typing', { typing });
  };

  const partnerRole = role === 'speaker' ? 'student' : 'teacher';
  const onlinePartner = online.some((u) => u.role !== role);

  const activeTyping = useMemo(() => {
    const now = Date.now();
    return typing.filter((t) => t.until > now && t.role !== role);
  }, [typing, role]);

  const header = (
    <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-(--material) backdrop-blur-(--blur) border-b border-(--hairline) text-[0.75rem] font-medium text-(--text-2)">
      <span className="flex items-center gap-1">
        <span
          className={onlinePartner ? 'h-1.5 w-1.5 rounded-full bg-(--ok)' : 'h-1.5 w-1.5 rounded-full bg-(--text-2)/40'}
          aria-hidden="true"
        />
        {onlinePartner ? `${partnerRole} online` : `Waiting for ${partnerRole}…`}
      </span>
      <span>{online.length} online</span>
    </div>
  );

  const typingBanner = activeTyping.length > 0 ? (
    <div className="px-4 py-1 text-[0.78rem] text-(--text-2) italic">
      {activeTyping.map((t) => (
        <span key={t.clientId}>{t.userId === me ? 'You' : partnerRole} is typing…</span>
      ))}
      <Clock size={13} className="ml-1 opacity-60" aria-hidden="true" />
    </div>
  ) : null;

  const unreadBanner = role === 'speaker' && unreadCount > 0 && !chatOpen ? (
    <button
      onClick={() => {
        setChatOpen(true);
        markUnreadRead();
      }}
      className="flex items-center justify-between w-full px-3 py-2 bg-(--live) text-white text-[0.85rem] font-semibold"
    >
      <span>New question from student ({unreadCount} unread)</span>
      <User size={16} className="ml-2" />
    </button>
  ) : null;

  const bubbleClass = (mine: boolean, read: boolean) =>
    `rounded-[12px] px-3 py-2 text-[0.9rem] leading-[1.4] ${
      mine
        ? 'bg-(--accent) text-white self-end'
        : 'bg-(--surface) border border-(--hairline) text-(--text) self-start'
    } ${read ? '' : 'opacity-90'}`;

  return (
    <div className="flex flex-col h-full border border-(--hairline) rounded-[16px] bg-(--surface) shadow-lg text-(--text)">
      {header}
      {unreadBanner}

      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {typingBanner}

        {sorted().length === 0 ? (
          <div className="text-center py-6 text-(--text-2)">
            No messages yet. {role === 'speaker' ? 'Wait for the student to ask something.' : 'Ask the teacher a question.'}
          </div>
        ) : (
          <>
            {sorted().map((message) => {
              const mine = message.senderId === me;
              const read = !!(message as ChatMessage & { read?: boolean }).read;
              return (
                <div
                  key={message.id}
                  className={`flex flex-col ${
                    mine ? 'items-end' : 'items-start'
                  } sm:max-w-[80%]`}
                >
                  <div className={bubbleClass(mine, read)} title={new Date(message.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}>
                    {message.text}
                  </div>
                  {mine && (
                    <div className="pt-0.5 self-end">
                      {readCheck(read)}
                    </div>
                  )}
                  {!mine && (
                    <p className="pt-0.5 text-[0.7rem] text-(--text-2) self-start">
                      {role === 'speaker' ? 'Student' : 'Teacher'} ·{' '}
                      {new Date(message.ts).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </p>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>

      {chatOpen ? (
        <form onSubmit={sendMessage} className="p-3 border-t border-(--hairline) bg-(--surface) gap-2">
          <div className="flex gap-2">
            <input
              className="flex-1 rounded-[10px] border border-(--hairline) bg-(--canvas) px-3 py-2 text-(--text) focus:border-(--accent) focus:outline-none"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={() => sendTyping(true)}
              onBlur={() => sendTyping(false)}
              placeholder="Type a question…"
              disabled={!code}
            />
            <button
              type="submit"
              disabled={!textEnabled() || !code}
              className="btn disabled:opacity-40"
              aria-label="Send message"
            >
              <Send size={18} />
            </button>
          </div>
        </form>
      ) : (
        <div className="px-3 py-2 border-t border-(--hairline)">
          <button
            onClick={() => setChatOpen(true)}
            className="w-full text-left py-2 text-[0.85rem] font-medium text-(--accent) hover:bg-(--hairline) rounded-[8px]"
          >
            {role === 'speaker' ? 'Show questions' : 'Ask a question'}
          </button>
        </div>
      )}
    </div>
  );

  function textEnabled() {
    return input.length > 0;
  }
}
