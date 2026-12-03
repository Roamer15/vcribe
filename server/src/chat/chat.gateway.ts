import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ChatRole, ChatService, TYPING_EXPIRY_MS } from './chat.service';

interface ChatSocketData {
  code?: string;
  userId?: string;
  role?: ChatRole;
}

/**
 * Chat gateway for the teacher/student connection.
 *
 * Protocol (all events are namespaced with `chat.`):
 *   Client -> server:
 *     chat:join   { code, userId?, role? }    -> ack { ok, history, users }
 *     chat:message { text }                    -> ack { ok, id, seq }
 *     chat:typing  { typing }                  -> ack { ok }
 *     chat:read    { messageId }               -> ack { ok }
 *   Server -> client:
 *     chat.presence { users }                  // who is online in the room
 *     chat.message   { id, seq, ... }          // a new message
 *     chat.typing    { clientId, userId, role, typing }
 *     chat.read      { messageId, by }         // read receipt
 *
 * How each concern from the chat spec is handled:
 *   - Message ordering: the service assigns a unique id and a per-room
 *     sequence number (seq). Node's event loop is single-threaded, so seq
 *     assignment is atomic; every client receives messages in seq order and
 *     reorders/deduplicates by (seq, id).
 *   - Persistence: messages are stored per room (capped at 100) and replayed
 *     via chat:join, so reopening the tab shows the recent backlog.
 *   - Presence: join/leave update the room's presence map and emit chat.presence.
 *   - Typing indicators: chat:typing is ephemeral (never stored); the server
 *     relays it to the other participants and expires it after a short silence.
 *   - Read receipts: chat:read records the reader and relays chat.read so the
 *     conversation partner can mark the message delivered/read.
 *   - Deduplication: every message carries a unique id; clients ignore any
 *     message whose id they have already seen (including history replays).
 */
@WebSocketGateway({ cors: { origin: true } })
export class ChatGateway implements OnGatewayDisconnect {
  @WebSocketServer() server!: Server;

  constructor(private readonly chat: ChatService) {}

  // typing expiry timers, keyed by socket id (ephemeral state)
  private typing = new Map<string, NodeJS.Timeout>();

  private data(client: Socket): ChatSocketData {
    return client.data as ChatSocketData;
  }

  private toRoom(code: string) {
    return this.server.to(code);
  }

  @SubscribeMessage('chat:join')
  handleJoin(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { code?: string; userId?: string; role?: ChatRole },
  ) {
    const code = body?.code?.trim().toUpperCase();
    const userId = body?.userId || client.id;
    const role = body?.role ?? 'display';

    if (!code) {
      return { ok: false, error: 'Room code is required' };
    }

    const { history, users } = this.chat.joinRoom(
      code,
      client.id,
      userId,
      role,
    );
    const d = this.data(client);
    d.code = code;
    d.userId = userId;
    d.role = role;
    void client.join(code);

    // Let everyone in the room (including the joiner) know who is online.
    this.toRoom(code).emit('chat.presence', { users });

    return { ok: true, history, users };
  }

  @SubscribeMessage('chat:message')
  handleMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { text?: string },
  ) {
    const d = this.data(client);
    if (!d.code) {
      return { ok: false, error: 'Not in a room' };
    }

    const message = this.chat.sendMessage(
      d.code,
      client.id,
      d.userId ?? client.id,
      d.role ?? 'display',
      body?.text ?? '',
    );
    if (!message) {
      return { ok: false, error: 'Message could not be sent' };
    }

    // Broadcast to the whole room (sender included): the sender's client can
    // reconcile its optimistic message by id.
    this.toRoom(d.code).emit('chat.message', message);
    return { ok: true, id: message.id, seq: message.seq };
  }

  @SubscribeMessage('chat:typing')
  handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { typing?: boolean },
  ) {
    const d = this.data(client);
    const code = d.code;
    if (!code) return { ok: false };

    const typing = !!body?.typing;
    const validated = this.chat.setTyping(code, client.id, typing);
    if (!validated) return { ok: false };

    // Ephemeral: only the other participants are notified.
    client.to(code).emit('chat.typing', validated.typing);

    if (typing) {
      // Restart the expiry timer on every keystroke so the indicator fades
      // after the user stops typing.
      const existing = this.typing.get(client.id);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.typing.delete(client.id);
        client.to(code).emit('chat.typing', {
          ...validated.typing,
          typing: false,
        });
      }, TYPING_EXPIRY_MS);
      this.typing.set(client.id, timer);
    } else {
      const existing = this.typing.get(client.id);
      if (existing) clearTimeout(existing);
      this.typing.delete(client.id);
    }

    return { ok: true };
  }

  @SubscribeMessage('chat:read')
  handleRead(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { messageId?: string },
  ) {
    const d = this.data(client);
    if (!d.code || !body?.messageId) return { ok: false };

    const readers = this.chat.markRead(
      d.code,
      body.messageId,
      d.userId ?? client.id,
    );
    if (!readers) return { ok: false };

    this.toRoom(d.code).emit('chat.read', {
      messageId: body.messageId,
      by: d.userId,
    });
    return { ok: true, readers };
  }

  handleDisconnect(client: Socket) {
    const d = this.data(client);
    if (d.code) {
      const existing = this.typing.get(client.id);
      if (existing) clearTimeout(existing);
      this.typing.delete(client.id);

      const left = this.chat.leaveRoom(client.id);
      if (left) {
        this.toRoom(left.code).emit('chat.presence', { users: left.users });
      }
    }
  }
}

// Re-export the typing constant so tests can assert against the real value.
export { TYPING_EXPIRY_MS };
