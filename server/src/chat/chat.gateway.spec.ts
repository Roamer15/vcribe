import { ChatGateway } from './chat.gateway';
import {
  ChatService,
  ChatMessage,
  ChatRole,
  PresenceUser,
  TYPING_EXPIRY_MS,
} from './chat.service';
import { Server, Socket } from 'socket.io';

type ChatSocketData = { code?: string; userId?: string; role?: ChatRole };

const CODE = 'ABC123';
const CLIENT_ID = 'client-1';
const USER_ID = 'user-1';

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    seq: 1,
    room: CODE,
    senderId: USER_ID,
    senderRole: 'speaker',
    text: 'hello',
    ts: 1000,
    ...overrides,
  };
}

function makeGateway() {
  // Standalone mocks, never referenced as detached object methods, so the
  // unbound-method rule stays quiet.
  const joinRoomMock = jest.fn();
  const sendMessageMock = jest.fn();
  const setTypingMock = jest.fn();
  const markReadMock = jest.fn();
  const leaveRoomMock = jest.fn();

  const chatService = {
    joinRoom: joinRoomMock,
    sendMessage: sendMessageMock,
    setTyping: setTypingMock,
    markRead: markReadMock,
    leaveRoom: leaveRoomMock,
  } as unknown as ChatService;

  // All `to(code)` calls share one namespace mock so repeated calls (typing
  // start + its expiry timer) hit the same emit spy.
  const roomEmit = jest.fn();
  const server = {
    to: jest.fn(() => ({ emit: roomEmit })),
  } as unknown as Server;

  const joinMock = jest.fn();
  const clientEmit = jest.fn();
  const client = {
    id: CLIENT_ID,
    data: {} as ChatSocketData,
    join: joinMock,
    to: jest.fn(() => ({ emit: clientEmit })),
    emit: jest.fn(),
  } as unknown as Socket;

  const gateway = new ChatGateway(chatService);
  gateway.server = server;

  return {
    gateway,
    chatService,
    joinRoomMock,
    sendMessageMock,
    setTypingMock,
    markReadMock,
    leaveRoomMock,
    joinMock,
    server,
    roomEmit,
    client,
    clientEmit,
  };
}

describe('ChatGateway', () => {
  describe('chat:join — presence + history replay', () => {
    it('joins the socket room, notifies the room of presence, and returns history', () => {
      const { gateway, client, roomEmit, joinRoomMock, joinMock } =
        makeGateway();
      const users: PresenceUser[] = [
        { id: USER_ID, clientId: CLIENT_ID, role: 'speaker', joinedAt: 1 },
      ];
      const history: ChatMessage[] = [makeMessage()];
      joinRoomMock.mockReturnValue({ history, users });

      const result = gateway.handleJoin(client, {
        code: CODE,
        userId: USER_ID,
        role: 'speaker',
      });

      expect(joinRoomMock).toHaveBeenCalledWith(
        CODE,
        CLIENT_ID,
        USER_ID,
        'speaker',
      );
      expect(joinMock).toHaveBeenCalledWith(CODE);
      expect(roomEmit).toHaveBeenCalledWith('chat.presence', { users });
      expect(result).toEqual({ ok: true, history, users });
    });

    it('falls back to the socket id as user id and display as role', () => {
      const { gateway, client, joinRoomMock, joinMock } = makeGateway();
      joinRoomMock.mockReturnValue({ history: [], users: [] });

      gateway.handleJoin(client, { code: CODE });

      expect(joinRoomMock).toHaveBeenCalledWith(
        CODE,
        CLIENT_ID,
        CLIENT_ID,
        'display',
      );
      expect(joinMock).toHaveBeenCalledWith(CODE);
    });

    it('rejects a join without a room code', () => {
      const { gateway, client, joinRoomMock } = makeGateway();

      const result = gateway.handleJoin(client, {});

      expect(result).toEqual({ ok: false, error: 'Room code is required' });
      expect(joinRoomMock).not.toHaveBeenCalled();
    });
  });

  describe('chat:message — ordering + persistence', () => {
    it('broadcasts the stored message to the room and returns its id/seq', () => {
      const { gateway, client, roomEmit, sendMessageMock } = makeGateway();
      const message = makeMessage();
      client.data = {
        code: CODE,
        userId: USER_ID,
        role: 'speaker',
      } as ChatSocketData;
      sendMessageMock.mockReturnValue(message);

      const result = gateway.handleMessage(client, { text: 'hello' });

      expect(sendMessageMock).toHaveBeenCalledWith(
        CODE,
        CLIENT_ID,
        USER_ID,
        'speaker',
        'hello',
      );
      expect(roomEmit).toHaveBeenCalledWith('chat.message', message);
      expect(result).toEqual({ ok: true, id: 'msg-1', seq: 1 });
    });

    it('returns an error when the client is not in a room', () => {
      const { gateway, client, sendMessageMock } = makeGateway();

      const result = gateway.handleMessage(client, { text: 'no room' });

      expect(result).toEqual({ ok: false, error: 'Not in a room' });
      expect(sendMessageMock).not.toHaveBeenCalled();
    });

    it('propagates service rejection (empty message / unknown room)', () => {
      const { gateway, client, sendMessageMock } = makeGateway();
      client.data = {
        code: CODE,
        userId: USER_ID,
        role: 'display',
      } as ChatSocketData;
      sendMessageMock.mockReturnValue(undefined);

      const result = gateway.handleMessage(client, { text: '   ' });

      expect(result).toEqual({ ok: false, error: 'Message could not be sent' });
    });
  });

  describe('chat:typing — ephemeral state', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('relays typing to the other participants and expires the indicator', () => {
      const { gateway, client, clientEmit, setTypingMock } = makeGateway();
      client.data = {
        code: CODE,
        userId: USER_ID,
        role: 'speaker',
      } as ChatSocketData;
      const typing = {
        clientId: CLIENT_ID,
        userId: USER_ID,
        role: 'speaker',
        typing: true,
      };
      setTypingMock.mockReturnValue({
        users: [],
        typing,
        expiry: Date.now() + TYPING_EXPIRY_MS,
      });

      gateway.handleTyping(client, { typing: true });

      expect(setTypingMock).toHaveBeenCalledWith(CODE, CLIENT_ID, true);
      expect(clientEmit).toHaveBeenCalledWith('chat.typing', typing);

      jest.advanceTimersByTime(TYPING_EXPIRY_MS);

      expect(clientEmit).toHaveBeenLastCalledWith('chat.typing', {
        ...typing,
        typing: false,
      });
    });

    it('clears the expiry timer when typing stops explicitly', () => {
      const { gateway, client, clientEmit, setTypingMock } = makeGateway();
      client.data = {
        code: CODE,
        userId: USER_ID,
        role: 'display',
      } as ChatSocketData;
      setTypingMock.mockReturnValue({
        users: [],
        typing: {
          clientId: CLIENT_ID,
          userId: USER_ID,
          role: 'display',
          typing: false,
        },
      });

      gateway.handleTyping(client, { typing: false });

      expect(clientEmit).toHaveBeenCalledTimes(1);
      expect(clientEmit).toHaveBeenLastCalledWith(
        'chat.typing',
        expect.objectContaining({ typing: false }),
      );

      jest.advanceTimersByTime(TYPING_EXPIRY_MS * 2);
      // No extra expiry emission: the explicit stop already fired and the timer was cleared.
      expect(clientEmit).toHaveBeenCalledTimes(1);
    });

    it('rejects typing from a client not in a room', () => {
      const { gateway, client, clientEmit, setTypingMock } = makeGateway();
      client.data = {} as ChatSocketData;
      setTypingMock.mockReturnValue(undefined);

      const result = gateway.handleTyping(client, { typing: true });

      expect(result).toEqual({ ok: false });
      expect(clientEmit).not.toHaveBeenCalled();
    });
  });

  describe('chat:read — read receipts', () => {
    it('records the reader and relays the receipt to the room', () => {
      const { gateway, client, roomEmit, markReadMock } = makeGateway();
      client.data = {
        code: CODE,
        userId: USER_ID,
        role: 'speaker',
      } as ChatSocketData;
      markReadMock.mockReturnValue(['user-1', 'user-2']);

      const result = gateway.handleRead(client, { messageId: 'msg-1' });

      expect(markReadMock).toHaveBeenCalledWith(CODE, 'msg-1', USER_ID);
      expect(roomEmit).toHaveBeenCalledWith('chat.read', {
        messageId: 'msg-1',
        by: USER_ID,
      });
      expect(result).toEqual({ ok: true, readers: ['user-1', 'user-2'] });
    });

    it('rejects a read without a message id', () => {
      const { gateway, client } = makeGateway();

      const result = gateway.handleRead(client, {});

      expect(result).toEqual({ ok: false });
    });
  });

  describe('disconnect — presence cleanup', () => {
    it('removes the client from the room and notifies remaining users', () => {
      const { gateway, client, roomEmit, leaveRoomMock } = makeGateway();
      client.data = {
        code: CODE,
        userId: USER_ID,
        role: 'speaker',
      } as ChatSocketData;
      const users: PresenceUser[] = [
        { id: 'user-2', clientId: 'client-2', role: 'display', joinedAt: 2 },
      ];
      leaveRoomMock.mockReturnValue({ code: CODE, users });

      gateway.handleDisconnect(client);

      expect(leaveRoomMock).toHaveBeenCalledWith(CLIENT_ID);
      expect(roomEmit).toHaveBeenCalledWith('chat.presence', { users });
    });

    it('does nothing when the client was not in a chat room', () => {
      const { gateway, client, roomEmit, leaveRoomMock } = makeGateway();
      client.data = {} as ChatSocketData;
      leaveRoomMock.mockReturnValue(undefined);

      gateway.handleDisconnect(client);

      expect(leaveRoomMock).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });
  });
});
