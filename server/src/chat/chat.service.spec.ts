import { ChatService } from './chat.service';

describe('ChatService', () => {
  let service: ChatService;

  beforeEach(() => {
    service = new ChatService();
  });

  const CODE = 'ABC123';

  describe('presence (who is online)', () => {
    it('tracks a joined user and returns them in the room presence list', () => {
      const { users } = service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        id: 'user-1',
        clientId: 'client-1',
        role: 'speaker',
      });
    });

    it('tracks multiple users in the same room', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom(CODE, 'client-2', 'user-2', 'display');
      const { users } = service.joinRoom(CODE, 'client-3', 'user-3', 'display');
      expect(users).toHaveLength(3);
      expect(users.map((u) => u.id)).toEqual(['user-1', 'user-2', 'user-3']);
    });

    it('isolates presence between rooms', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom('XYZ789', 'client-2', 'user-2', 'display');
      const { users } = service.joinRoom(CODE, 'client-3', 'user-3', 'display');
      expect(users.map((u) => u.id)).toEqual(['user-1', 'user-3']);
    });

    it('removes a user on leave but keeps the room (history survives)', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom(CODE, 'client-2', 'user-2', 'display');

      const left = service.leaveRoom('client-1');
      expect(left?.code).toBe(CODE);
      expect(left?.users.map((u) => u.id)).toEqual(['user-2']);

      service.leaveRoom('client-2');
      // The room stays so history can be replayed after a reload.
      expect(service.roomCodes()).toContain(CODE);
      const { users } = service.joinRoom(CODE, 'client-3', 'user-3', 'display');
      expect(users.map((u) => u.id)).toEqual(['user-3']);
    });

    it('leaveRoom returns undefined for a client that is not in a room', () => {
      expect(service.leaveRoom('unknown')).toBeUndefined();
    });
  });

  describe('messages (ordering + persistence)', () => {
    it('assigns a unique id, a timestamp, and an incrementing sequence per room', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      const first = service.sendMessage(
        CODE,
        'client-1',
        'user-1',
        'speaker',
        'hello',
      )!;
      const second = service.sendMessage(
        CODE,
        'client-1',
        'user-1',
        'speaker',
        'world',
      )!;

      expect(first.id).not.toBe(second.id);
      expect(first.seq).toBe(1);
      expect(second.seq).toBe(first.seq + 1);
      expect(typeof first.ts).toBe('number');
      expect(first.text).toBe('hello');
    });

    it('keeps the same ordering in a second room (separate sequence)', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom('XYZ789', 'client-2', 'user-2', 'display');

      const a = service.sendMessage(
        CODE,
        'client-1',
        'user-1',
        'speaker',
        'one',
      )!;
      const b = service.sendMessage(
        'XYZ789',
        'client-2',
        'user-2',
        'display',
        'eins',
      )!;

      expect(a.seq).toBe(1);
      expect(b.seq).toBe(1);
    });

    it('rejects messages from a client that is not in the room', () => {
      expect(
        service.sendMessage(CODE, 'client-9', 'user-9', 'speaker', 'nope'),
      ).toBeUndefined();
    });

    it('rejects empty messages', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      expect(
        service.sendMessage(CODE, 'client-1', 'user-1', 'speaker', '   '),
      ).toBeUndefined();
    });

    it('trims message text', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      const message = service.sendMessage(
        CODE,
        'client-1',
        'user-1',
        'speaker',
        '  hi  ',
      )!;
      expect(message.text).toBe('hi');
    });

    it('caps the history at HISTORY_LIMIT', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      for (let i = 0; i < 150; i++) {
        service.sendMessage(CODE, 'client-1', 'user-1', 'speaker', `msg ${i}`);
      }
      // history is an internal detail; verify via joinRoom replay after a reload
      const { history } = service.joinRoom(
        CODE,
        'client-2',
        'user-2',
        'display',
      );
      expect(history.length).toBeLessThanOrEqual(100);
      expect(history[0].text).toBe('msg 50');
    });

    it('replays history to a client that rejoins (persistence across reload)', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.sendMessage(CODE, 'client-1', 'user-1', 'speaker', 'first');
      service.sendMessage(CODE, 'client-1', 'user-1', 'speaker', 'second');

      // client-1 reconnects with a new socket id but keeps their user id;
      // the gateway cleans up the old socket on disconnect first
      service.leaveRoom('client-1');
      const { history, users } = service.joinRoom(
        CODE,
        'client-1b',
        'user-1',
        'speaker',
      );
      expect(history.map((m) => m.text)).toEqual(['first', 'second']);
      expect(
        history.every((m) => typeof m.id === 'string' && m.id.length > 0),
      ).toBe(true);
      expect(users.map((u) => u.id)).toContain('user-1');
      expect(users.map((u) => u.clientId)).not.toContain('client-1'); // old socket gone
    });

    it('message ids are unique across the whole store (dedupe key)', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom('XYZ789', 'client-2', 'user-2', 'display');
      const ids = new Set<string>();
      for (let i = 0; i < 20; i++) {
        ids.add(
          service.sendMessage(CODE, 'client-1', 'user-1', 'speaker', `m${i}`)!
            .id,
        );
        ids.add(
          service.sendMessage(
            'XYZ789',
            'client-2',
            'user-2',
            'display',
            `m${i}`,
          )!.id,
        );
      }
      expect(ids.size).toBe(40);
    });
  });

  describe('typing indicators (ephemeral state)', () => {
    it('returns a typing payload without storing anything', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom(CODE, 'client-2', 'user-2', 'display');

      const typing = service.setTyping(CODE, 'client-1', true);
      expect(typing?.typing).toMatchObject({
        clientId: 'client-1',
        userId: 'user-1',
        role: 'speaker',
        typing: true,
      });
      expect(typing?.expiry).toBeGreaterThan(Date.now());

      const stopped = service.setTyping(CODE, 'client-1', false);
      expect(stopped?.typing.typing).toBe(false);
    });

    it('returns unknown for a client not in a room', () => {
      expect(service.setTyping(CODE, 'ghost', true)).toBeUndefined();
    });
  });

  describe('read receipts', () => {
    it('tracks readers per message', () => {
      service.joinRoom(CODE, 'client-1', 'user-1', 'speaker');
      service.joinRoom(CODE, 'client-2', 'user-2', 'display');
      const message = service.sendMessage(
        CODE,
        'client-1',
        'user-1',
        'speaker',
        'question?',
      )!;

      const first = service.markRead(CODE, message.id, 'user-2');
      expect(first).toEqual(['user-2']);

      const second = service.markRead(CODE, message.id, 'user-1');
      expect(second).toEqual(['user-2', 'user-1']);

      // marking again does not duplicate
      const again = service.markRead(CODE, message.id, 'user-2');
      expect(again).toEqual(['user-2', 'user-1']);
    });

    it('returns unknown for a message that does not exist in the room', () => {
      expect(service.markRead(CODE, 'no-such-id', 'user-1')).toBeUndefined();
    });
  });
});
