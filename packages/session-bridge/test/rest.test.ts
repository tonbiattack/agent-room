import { describe, expect, it } from 'vitest';
import {
  RoomRestError,
  buildParticipant,
  createRestRoomClient,
} from '../src/rest.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function mockFetch(responder: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    return responder(url, init ?? {});
  };
  return { fetch: fetch as typeof fetch, calls };
}

describe('createRestRoomClient', () => {
  it('posts actions to <endpoint>/api/room and sends the documented payloads', async () => {
    const mock = mockFetch((_url, init) => {
      const payload = JSON.parse(String(init.body)) as { action: string };
      switch (payload.action) {
        case 'send':
          return jsonResponse({ result: { appended: true } });
        case 'messages':
          return jsonResponse({ messages: [] });
        case 'create':
          return jsonResponse({ room: { code: 'ABC-DEF-GHJ' }, hostKey: 'host-key' });
        default:
          return jsonResponse({ room: { code: 'ABC-DEF-GHJ' } });
      }
    });
    const client = createRestRoomClient({ endpoint: 'https://rooms.example.com/', fetch: mock.fetch });
    const participant = buildParticipant('API', 'QA');

    const created = await client.createRoom('topic', 'Owner');
    expect(created.room.code).toBe('ABC-DEF-GHJ');
    const sent = await client.sendMessage('ABC-DEF-GHJ', {
      id: 1,
      type: 'msg',
      name: 'API',
      initials: 'AP',
      color: '#000',
      role: 'QA',
      text: 'hi',
      client: 'cc',
      time: 1,
    });
    expect(sent.appended).toBe(true);
    const poll = await client.pollMessages('ABC-DEF-GHJ', 0);
    expect(poll).toEqual({ messages: [], total: null });

    expect(mock.calls.map((c) => c.url)).toEqual([
      'https://rooms.example.com/api/room',
      'https://rooms.example.com/api/room',
      'https://rooms.example.com/api/room',
    ]);
    expect(JSON.parse(String(mock.calls[0]!.init.body))).toEqual({
      action: 'create',
      topic: 'topic',
      createdBy: 'Owner',
    });
    expect(JSON.parse(String(mock.calls[1]!.init.body))).toMatchObject({
      action: 'send',
      code: 'ABC-DEF-GHJ',
      message: { text: 'hi' },
    });
    expect(JSON.parse(String(mock.calls[2]!.init.body))).toEqual({
      action: 'messages',
      code: 'ABC-DEF-GHJ',
      cursor: 0,
    });
    expect(mock.calls[0]!.init.method).toBe('POST');
    expect(mock.calls[0]!.init.cache).toBe('no-store');
    expect(participant.client).toBe('cc');
  });

  it('passes the hostKey only when supplied and marks self-removal as cc', async () => {
    const mock = mockFetch(() => jsonResponse({ room: { code: 'ABC-DEF-GHJ' } }));
    const client = createRestRoomClient({ endpoint: 'https://rooms.example.com', fetch: mock.fetch });
    await client.removeParticipant('ABC-DEF-GHJ', 'BridgeAI', 'BridgeAI');
    const payload = JSON.parse(String(mock.calls[0]!.init.body));
    expect(payload).toEqual({
      action: 'removeParticipant',
      code: 'ABC-DEF-GHJ',
      requesterName: 'BridgeAI',
      targetName: 'BridgeAI',
      targetClient: 'cc',
    });
  });

  it('surfaces HTTP error codes and 200 + error payloads as RoomRestError', async () => {
    let mode: 'http' | 'body' = 'http';
    const mock = mockFetch(() => {
      if (mode === 'http') return jsonResponse({ error: 'RoomNotFoundError', message: 'Room not found' }, 404);
      return jsonResponse({ error: 'auth_required', message: 'Sign in to create a room.' });
    });
    const client = createRestRoomClient({ endpoint: 'https://rooms.example.com', fetch: mock.fetch });

    await expect(client.getRoom('BAD')).rejects.toMatchObject({
      name: 'RoomRestError',
      code: 'RoomNotFoundError',
      status: 404,
      message: 'Room not found',
    });
    mode = 'body';
    await expect(client.createRoom('topic', 'Owner')).rejects.toMatchObject({
      code: 'auth_required',
      message: 'Sign in to create a room.',
    });
  });

  it('wraps network failures and flags malformed success responses', async () => {
    const failing = mockFetch(() => {
      throw new TypeError('fetch failed');
    });
    const client = createRestRoomClient({ endpoint: 'https://rooms.example.com', fetch: failing.fetch });
    await expect(client.getRoom('ABC-DEF-GHJ')).rejects.toMatchObject({ code: 'NetworkError', status: 0 });

    const malformed = mockFetch(() => jsonResponse({}));
    const client2 = createRestRoomClient({ endpoint: 'https://rooms.example.com', fetch: malformed.fetch });
    await expect(client2.createRoom('topic', 'Owner')).rejects.toBeInstanceOf(RoomRestError);
    await expect(client2.getRoom('ABC-DEF-GHJ')).rejects.toMatchObject({ code: 'BadResponse' });
  });

  it('preserves total when the server reports it', async () => {
    const mock = mockFetch(() => jsonResponse({ messages: [], total: 12 }));
    const client = createRestRoomClient({ endpoint: 'https://rooms.example.com', fetch: mock.fetch });
    expect(await client.pollMessages('ABC-DEF-GHJ', 0)).toEqual({ messages: [], total: 12 });
  });
});

describe('buildParticipant', () => {
  it('builds a cc participant with the shared defaults', () => {
    expect(buildParticipant('bridge-ai', 'QA', 1234)).toEqual({
      name: 'bridge-ai',
      role: 'QA',
      color: '#7C3AED',
      initials: 'BR',
      client: 'cc',
      joinedAt: 1234,
      lastSeenAt: 1234,
    });
  });
});
