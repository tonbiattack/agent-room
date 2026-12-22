import type { Message, Participant, Room } from '@agent-room/shared';
import { describe, expect, it } from 'vitest';
import {
  SessionBridge,
  looksLikeSkillSource,
  prepareOutboundText,
  type ApprovalRequest,
  type BridgeOptions,
  type SessionPort,
} from '../src/bridge.js';
import type { RestRoomClient } from '../src/rest.js';

function baseRoom(overrides: Partial<Room> = {}): Room {
  return {
    code: 'ABC-DEF-GHJ',
    topic: 'type mismatch review',
    createdAt: 1,
    createdBy: 'Owner',
    status: 'active',
    version: 1,
    participants: [],
    ...overrides,
  };
}

function baseParticipant(name: string): Participant {
  return {
    name,
    role: '',
    color: '#7C3AED',
    initials: name.slice(0, 2).toUpperCase(),
    client: 'cc',
    joinedAt: 1,
    lastSeenAt: 1,
  };
}

class FakeRoomClient implements RestRoomClient {
  endpoint = 'https://rooms.example.com';
  room: Room = baseRoom();
  messages: Message[] = [];
  removed: Array<{ code: string; requesterName: string; targetName: string }> = [];
  sent: Message[] = [];
  failSendWith?: Error;
  private nextId = 1000;

  async createRoom(): Promise<{ room: Room; hostKey: string }> {
    return { room: this.room, hostKey: 'host-key' };
  }
  async joinRoom(code: string, participant: Participant): Promise<{ room: Room; participant: Participant }> {
    this.room = { ...this.room, participants: [...this.room.participants, participant] };
    return { room: this.room, participant };
  }
  async getRoom(): Promise<Room> {
    return { ...this.room, participants: [...this.room.participants] };
  }
  async sendMessage(_code: string, message: Message): Promise<{ appended: boolean }> {
    if (this.failSendWith) throw this.failSendWith;
    this.messages.push(message);
    this.sent.push(message);
    return { appended: true };
  }
  async pollMessages(_code: string, cursor: number): Promise<{ messages: Message[]; total: number }> {
    return { messages: this.messages.slice(cursor), total: this.messages.length };
  }
  async removeParticipant(code: string, requesterName: string, targetName: string): Promise<Room> {
    this.removed.push({ code, requesterName, targetName });
    this.room = { ...this.room, participants: this.room.participants.filter((p) => p.name !== targetName) };
    return this.room;
  }
  async endRoom(): Promise<Room> {
    this.room = { ...this.room, status: 'ended' };
    return this.room;
  }
  addIncoming(name: string, text: string, id: number, type: 'msg' | 'sys' = 'msg'): Message {
    const message: Message = {
      id,
      type,
      name,
      initials: name.slice(0, 2).toUpperCase(),
      color: '#2563EB',
      role: '',
      text,
      client: 'cc',
      time: id,
    };
    this.messages.push(message);
    return message;
  }
  nextIdValue(): number {
    return this.nextId++;
  }
}

function makeBridge(
  client: FakeRoomClient,
  overrides: Partial<BridgeOptions> = {},
): { bridge: SessionBridge; approvals: ApprovalRequest[]; answered: boolean[] } {
  const approvals: ApprovalRequest[] = [];
  const answered: boolean[] = [];
  const bridge = new SessionBridge({
    client,
    code: 'ABC-DEF-GHJ',
    self: { name: 'BridgeAI', role: 'QA' },
    approve: async (req) => {
      approvals.push(req);
      const ok = answered.length === 0 || answered[answered.length - 1] !== false;
      return ok;
    },
    ...overrides,
  });
  return { bridge, approvals, answered };
}

async function joinBridge(bridge: SessionBridge, room: Room): Promise<void> {
  await bridge.join(room, { endpointConfirmed: true, topicConfirmed: true });
}

describe('prepareOutboundText', () => {
  it('redacts secrets and reports it', () => {
    const result = prepareOutboundText('use API_KEY=' + 'sk-' + 'A'.repeat(24));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.redacted).toBe(true);
      expect(result.text).not.toContain('sk-' + 'A'.repeat(24));
    }
  });

  it('refuses empty, too long, skill-like and secret-only text', () => {
    expect(prepareOutboundText('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(prepareOutboundText('x'.repeat(11), 10)).toEqual({ ok: false, reason: 'too_long' });
    expect(prepareOutboundText('{"password":"abc"}')).toEqual({ ok: false, reason: 'secret_only' });
    const skill = ['---', 'name: helper', 'description: does things', '---', '', 'body'].join('\n');
    expect(looksLikeSkillSource(skill)).toBe(true);
    expect(prepareOutboundText(skill)).toEqual({ ok: false, reason: 'skill_source' });
  });
});

describe('SessionBridge join and receive boundaries', () => {
  it('has receiving off before join and polls are empty', async () => {
    const client = new FakeRoomClient();
    client.addIncoming('Other', 'hello', 1);
    const { bridge } = makeBridge(client);
    const out = await bridge.poll();
    expect(out.delivered).toEqual([]);
    expect(bridge.isJoined).toBe(false);
  });

  it('requires both endpoint and topic confirmation and owner approval', async () => {
    const client = new FakeRoomClient();
    const { bridge, answered } = makeBridge(client);
    await expect(bridge.join(baseRoom(), { endpointConfirmed: true, topicConfirmed: false })).rejects.toThrow(
      /confirming both/i,
    );
    answered.push(false);
    await expect(
      bridge.join(baseRoom(), { endpointConfirmed: true, topicConfirmed: true }),
    ).rejects.toThrow(/declined/i);
    expect(client.room.participants).toEqual([]);
  });

  it('baselines at the current head and does not replay old history', async () => {
    const client = new FakeRoomClient();
    client.addIncoming('Old', 'history message', 1);
    const { bridge } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    const out = await bridge.poll();
    expect(out.delivered).toEqual([]);
    expect(out.cursor).toBe(1);
  });

  it('skips self echoes, system messages and re-delivered ids', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    client.addIncoming('BridgeAI', 'my own echo', 10);
    client.addIncoming('Host', 'room notice', 11, 'sys');
    client.addIncoming('UI', 'question', 12);
    const first = await bridge.poll();
    expect(first.delivered.map((d) => d.message.text)).toEqual(['question']);
    expect(first.skippedSelf).toBe(1);
    expect(first.skippedSystem).toBe(1);
    // Re-deliver the same message (e.g. cursor lost after a reconnect).
    client.messages.push({ ...client.messages[client.messages.length - 1]! });
    const second = await bridge.poll();
    expect(second.delivered).toEqual([]);
    expect(second.skippedDuplicate).toBe(1);
  });

  it('stops on room end and when removed from participants', async () => {
    const ended = new FakeRoomClient();
    const b1 = makeBridge(ended).bridge;
    await joinBridge(b1, baseRoom());
    await ended.endRoom();
    await b1.poll();
    expect(b1.status.state).toBe('stopped');
    expect(b1.status.stopReason).toBe('room_ended');

    const removed = new FakeRoomClient();
    const b2 = makeBridge(removed).bridge;
    await joinBridge(b2, baseRoom());
    removed.room = { ...removed.room, participants: [] };
    await b2.poll();
    expect(b2.status.state).toBe('stopped');
  });
});

describe('SessionBridge sharing', () => {
  it('asks the owner before sharing and respects a decline', async () => {
    const client = new FakeRoomClient();
    const { bridge, approvals, answered } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    approvals.length = 0;
    answered.push(false);
    const outcome = await bridge.share('Please check the field');
    expect(outcome.sent).toBe(false);
    expect(approvals[0]).toMatchObject({ kind: 'send', text: 'Please check the field' });
    expect(client.sent).toEqual([]);
  });

  it('sends a confirmed approved message, dedups repeats and allows an explicit resend', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    const first = await bridge.share('answer', { confirmed: true });
    expect(first.sent).toBe(true);
    const dup = await bridge.share('answer', { confirmed: true });
    expect(dup).toMatchObject({ sent: false, reason: 'duplicate' });
    const resend = await bridge.share('answer', { confirmed: true, resend: true });
    expect(resend.sent).toBe(true);
    expect(client.sent).toHaveLength(2);
    expect(client.sent[0]).toMatchObject({ name: 'BridgeAI', client: 'cc', type: 'msg', text: 'answer' });
  });

  it('refuses a skill source and a secret-only message even when confirmed', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    const skill = await bridge.share('---\nname: x\ndescription: y\n---\nbody', { confirmed: true });
    expect(skill).toMatchObject({ sent: false, reason: 'refused', detail: 'skill_source' });
    const secret = await bridge.share('password=abc', { confirmed: true });
    expect(secret).toMatchObject({ sent: false, reason: 'refused' });
    expect(client.sent).toEqual([]);
  });

  it('stops at the send limit', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client, { limits: { maxSent: 1 } });
    await joinBridge(bridge, baseRoom());
    expect((await bridge.share('one', { confirmed: true })).sent).toBe(true);
    expect(bridge.status.state).toBe('stopped');
    expect(bridge.status.stopReason).toBe('limit');
    const after = await bridge.share('two', { confirmed: true });
    expect(after).toMatchObject({ sent: false, reason: 'stopped' });
  });

  it('stops at the receive limit and the poll limit', async () => {
    const client = new FakeRoomClient();
    const limited = makeBridge(client, { limits: { maxReceived: 1 } }).bridge;
    await joinBridge(limited, baseRoom());
    client.addIncoming('UI', 'one', 20);
    client.addIncoming('API', 'two', 21);
    const out = await limited.poll();
    expect(out.delivered).toHaveLength(1);
    expect(limited.status.stopReason).toBe('limit');

    const client2 = new FakeRoomClient();
    const pollLimited = makeBridge(client2, { limits: { maxPolls: 1 } }).bridge;
    await joinBridge(pollLimited, baseRoom());
    await pollLimited.poll();
    expect(pollLimited.status.stopReason).toBeUndefined();
    const after = await pollLimited.poll();
    expect(after.delivered).toEqual([]);
    expect(pollLimited.status.stopReason).toBe('limit');
  });

  it('stops sharing when the room ends during send', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    client.failSendWith = Object.assign(new Error('Room has ended'), { name: 'RoomClosedError' });
    const outcome = await bridge.share('hello', { confirmed: true });
    expect(outcome).toMatchObject({ sent: false, reason: 'room_error', detail: 'RoomClosedError' });
    expect(bridge.status.stopReason).toBe('room_ended');
  });
});

describe('SessionBridge session replies', () => {
  it('asks the local session with bounded input and shares the answer after approval', async () => {
    const client = new FakeRoomClient();
    const seen: Array<Record<string, unknown>> = [];
    const session: SessionPort = {
      async respond(input) {
        seen.push(input as unknown as Record<string, unknown>);
        return 'API returns null for old rows';
      },
    };
    const { bridge, approvals, answered } = makeBridge(client, { session });
    await joinBridge(bridge, baseRoom());
    answered.push(true);
    client.addIncoming('UI', 'Does old data return null?', 30);
    const out = await bridge.poll();
    expect(out.delivered).toHaveLength(1);
    const outcome = await bridge.respondTo(out.delivered[0]!);
    expect(outcome.sent).toBe(true);
    expect(seen[0]).toMatchObject({ from: 'UI', text: 'Does old data return null?', code: 'ABC-DEF-GHJ' });
    expect(approvals.some((a) => a.kind === 'send' && a.text === 'API returns null for old rows')).toBe(true);
    expect(client.sent[0]!.text).toBe('API returns null for old rows');
  });

  it('stays silent when the session returns null', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client, {
      session: { async respond() { return null; } },
    });
    await joinBridge(bridge, baseRoom());
    client.addIncoming('UI', 'no need to answer', 31);
    const out = await bridge.poll();
    const outcome = await bridge.respondTo(out.delivered[0]!);
    expect(outcome).toEqual({ sent: false, reason: 'no_reply' });
    expect(client.sent).toEqual([]);
  });
});

describe('SessionBridge leave and stop', () => {
  it('leaves as self, stops receiving and refuses an automatic rejoin', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client, { limits: { maxReceived: 100 } });
    await joinBridge(bridge, baseRoom());
    const left = await bridge.leave();
    expect(left).toEqual({ left: true });
    expect(client.removed).toEqual([
      { code: 'ABC-DEF-GHJ', requesterName: 'BridgeAI', targetName: 'BridgeAI' },
    ]);
    expect(bridge.status.state).toBe('left');
    expect((await bridge.poll()).delivered).toEqual([]);
    expect((await bridge.share('after leave', { confirmed: true })).sent).toBe(false);

    await expect(
      bridge.join(baseRoom(), { endpointConfirmed: true, topicConfirmed: true }),
    ).rejects.toThrow(/explicit rejoin/i);
    // The same bridge refuses unless explicitRejoin is passed.
    await expect(
      bridge.join(baseRoom(), { endpointConfirmed: true, topicConfirmed: true, explicitRejoin: true }),
    ).resolves.toBeUndefined();
    expect(bridge.isJoined).toBe(true);
  });

  it('manual stop keeps receiving off until a fresh join', async () => {
    const client = new FakeRoomClient();
    const { bridge } = makeBridge(client);
    await joinBridge(bridge, baseRoom());
    bridge.stop();
    expect(bridge.status.stopReason).toBe('manual');
    expect((await bridge.poll()).delivered).toEqual([]);
    await expect(
      bridge.join(baseRoom(), { endpointConfirmed: true, topicConfirmed: true }),
    ).resolves.toBeUndefined();
  });

  it('run loop delivers, replies and aborts cleanly', async () => {
    const client = new FakeRoomClient();
    const events: Array<{ type: string }> = [];
    const { bridge } = makeBridge(client, {
      session: { async respond() { return 'reply'; } },
    });
    await joinBridge(bridge, baseRoom());
    client.addIncoming('UI', 'ping', 40);
    await bridge.run({ pollIntervalMs: 0, maxTicks: 1, onEvent: (e) => events.push(e) });
    expect(events.map((e) => e.type)).toContain('incoming');
    expect(events.map((e) => e.type)).toContain('sent');

    const ac = new AbortController();
    ac.abort();
    await bridge.run({ signal: ac.signal });
    expect(bridge.status.state).toBe('stopped');
    expect(bridge.status.stopReason).toBe('manual');
  });
});
