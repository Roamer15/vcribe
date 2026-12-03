import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';

export type ChatRole = 'speaker' | 'display';

export interface ChatMessage {
  /** Unique id. Clients dedupe by id so a reconnect never shows a message twice. */
  id: string;
  /** Per-room sequence number. Clients reorder by seq so simultaneous sends
   *  arrive in the same order on every client. */
  seq: number;
  room: string;
  /** Client-generated user id, persisted by the client so identity survives a reload. */
  senderId: string;
  senderRole: ChatRole;
  text: string;
  ts: number;
}

export interface PresenceUser {
  id: string;
  clientId: string;
  role: ChatRole;
  joinedAt: number;
}

/** How many messages per room are kept in memory and replayed on (re)join. */
const HISTORY_LIMIT = 100;

/** How long a typing indicator stays visible after the last typing event. */
const TYPING_EXPIRY_MS = 3000;

interface RoomState {
  messages: ChatMessage[]; // newest last; capped at HISTORY_LIMIT
  seq: number; // monotonically increasing per room
  presence: Map<string, PresenceUser>; // clientId -> user
  readBy: Map<string, Set<string>>; // messageId -> userIds that marked it read
  typingTimers: Map<string, NodeJS.Timeout>; // clientId -> expiry timer
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly rooms = new Map<string, RoomState>();

  private roomState(code: string): RoomState {
    let state = this.rooms.get(code);
    if (!state) {
      state = {
        messages: [],
        seq: 0,
        presence: new Map(),
        readBy: new Map(),
        typingTimers: new Map(),
      };
      this.rooms.set(code, state);
    }
    return state;
  }

  /** A client joins the chat for a room.
   * Returns the message history to replay and the users currently online.
   * Called on connect and after every reconnect/reload (persistence). */
  joinRoom(
    code: string,
    clientId: string,
    userId: string,
    role: ChatRole,
  ): { history: ChatMessage[]; users: PresenceUser[] } {
    const state = this.roomState(code);
    state.presence.set(clientId, {
      id: userId,
      clientId,
      role,
      joinedAt: Date.now(),
    });

    // Copy so the caller cannot mutate the store; replay the recent backlog.
    const history = state.messages.slice(-HISTORY_LIMIT);
    const users = Array.from(state.presence.values());
    return { history, users };
  }

  /** A client leaves (disconnect). Returns the room code and remaining users,
   * or undefined if the client was not in a chat room. */
  leaveRoom(clientId: string):
    | { code: string; users: PresenceUser[] }
    | undefined {
    for (const [code, state] of this.rooms) {
      if (!state.presence.has(clientId)) continue;

      state.presence.delete(clientId);
      this.stopTypingTimer(state, clientId);

      // Never delete the room when it empties: message history must survive
      // so a client that reopens the tab can still replay it (persistence).
      const users = Array.from(state.presence.values());
      return { code, users };
    }
    return undefined;
  }

  /** Broadcast a chat message. Assigns id + seq so every client sees the same
   *  ordering, and stores it for history replay (persistence). */
  sendMessage(
    code: string,
    clientId: string,
    userId: string,
    role: ChatRole,
    text: string,
  ): ChatMessage | undefined {
    const state = this.rooms.get(code);
    if (!state || !state.presence.has(clientId)) return undefined;

    const cleaned = text.trim();
    if (!cleaned) return undefined;

    const message: ChatMessage = {
      id: randomUUID(),
      seq: ++state.seq,
      room: code,
      senderId: userId,
      senderRole: role,
      text: cleaned,
      ts: Date.now(),
    };

    state.messages.push(message);
    if (state.messages.length > HISTORY_LIMIT) state.messages.shift();
    return message;
  }

  /** Typing indicator protocol (ephemeral state, never stored).
   * Returns an object the gateway uses to notify the other participants.
   * `until` is set when typing starts and cleared when it stops. */
  setTyping(
    code: string,
    clientId: string,
    typing: boolean,
  ): {
    users: PresenceUser[];
    typing: { clientId: string; userId: string; role: ChatRole; typing: boolean };
    expiry?: number;
  } | undefined {
    const state = this.rooms.get(code);
    const user = state?.presence.get(clientId);
    if (!state || !user) return undefined;

    const payload = {
      clientId,
      userId: user.id,
      role: user.role,
      typing,
    };

    if (typing) {
      // Restart the expiry timer on every keystroke.
      clearTimeout(state.typingTimers.get(clientId));
      const timer = setTimeout(() => {
        state.typingTimers.delete(clientId);
        // The gateway emits the 'typing: false' expiry to the room.
      }, TYPING_EXPIRY_MS);
      state.typingTimers.set(clientId, timer);
    } else {
      clearTimeout(state.typingTimers.get(clientId));
      state.typingTimers.delete(clientId);
    }

    return {
      users: Array.from(state.presence.values()),
      typing: payload,
      expiry: typing ? Date.now() + TYPING_EXPIRY_MS : undefined,
    };
  }

  stopTypingTimer(state: RoomState, clientId: string) {
    clearTimeout(state.typingTimers.get(clientId));
    state.typingTimers.delete(clientId);
  }

  /** Mark a message as read by a user (read receipt). Returns the readers. */
  markRead(code: string, messageId: string, userId: string): string[] | undefined {
    const state = this.rooms.get(code);
    if (!state) return undefined;

    let readers = state.readBy.get(messageId);
    if (!readers) {
      readers = new Set();
      state.readBy.set(messageId, readers);
    }
    readers.add(userId);
    return Array.from(readers);
  }

  /** All rooms with at least one connected client (for debugging/health). */
  roomCodes(): string[] {
    return Array.from(this.rooms.keys());
  }
}
