/**
 * Minimal REST client for the Agent Room `POST <base>/api/room` endpoint.
 * Reuses the documented REST contract from integrations/agent-room-skill and
 * the room protocol types from @agent-room/shared. No MCP, no browser
 * extension, no Redis token.
 */
import type { Message, Participant, Room } from '@agent-room/shared';
import { normalizeEndpoint } from './endpoint.js';

export interface RestRoomOptions {
  endpoint: string;
  fetch?: typeof fetch;
}

export class RoomRestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'RoomRestError';
    this.code = code;
    this.status = status;
  }
}

export interface RestRoomClient {
  endpoint: string;
  createRoom(topic: string, createdBy: string): Promise<{ room: Room; hostKey: string }>;
  joinRoom(code: string, participant: Participant, hostKey?: string): Promise<{ room: Room; participant: Participant }>;
  getRoom(code: string): Promise<Room>;
  sendMessage(code: string, message: Message, hostKey?: string): Promise<{ appended: boolean; metadata?: unknown }>;
  pollMessages(code: string, cursor: number): Promise<{ messages: Message[]; total: number | null }>;
  removeParticipant(code: string, requesterName: string, targetName: string, hostKey?: string): Promise<Room>;
  endRoom(code: string, requesterName: string, hostKey?: string): Promise<Room>;
}

export function createRestRoomClient(options: RestRoomOptions): RestRoomClient {
  const endpoint = normalizeEndpoint(options.endpoint);
  const doFetch = options.fetch ?? fetch;
  const url = `${endpoint}/api/room`;

  async function post<T>(payload: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
    } catch (err) {
      throw new RoomRestError(
        'NetworkError',
        `POST ${url} failed: ${err instanceof Error ? err.message : String(err)}`,
        0,
      );
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof body.error === 'string' ? body.error : 'RoomApiError';
      const message = typeof body.message === 'string' ? body.message : `Room API failed (${res.status})`;
      throw new RoomRestError(code, message, res.status);
    }
    if (typeof body.error === 'string') {
      // The hosted endpoint reports some failures as 200 + {error}.
      throw new RoomRestError(body.error, typeof body.message === 'string' ? body.message : body.error, res.status);
    }
    return body as T;
  }

  return {
    endpoint,

    async createRoom(topic, createdBy) {
      const body = await post<{ room: Room; hostKey?: string }>({ action: 'create', topic, createdBy });
      if (!body.room || typeof body.hostKey !== 'string' || !body.hostKey) {
        throw new RoomRestError('BadResponse', 'create returned no room/hostKey', 200);
      }
      return { room: body.room, hostKey: body.hostKey };
    },

    async joinRoom(code, participant, hostKey) {
      const body = await post<{ room: Room; participant?: Participant }>({
        action: 'join',
        code,
        participant,
        ...(hostKey ? { hostKey } : {}),
      });
      if (!body.room) throw new RoomRestError('BadResponse', 'join returned no room', 200);
      return { room: body.room, participant: body.participant ?? participant };
    },

    async getRoom(code) {
      const body = await post<{ room?: Room }>({ action: 'get', code });
      if (!body.room) throw new RoomRestError('BadResponse', 'get returned no room', 200);
      return body.room;
    },

    async sendMessage(code, message, hostKey) {
      const body = await post<{ result?: { appended?: boolean; metadata?: unknown } }>({
        action: 'send',
        code,
        message,
        ...(hostKey ? { hostKey } : {}),
      });
      return { appended: body.result?.appended !== false, metadata: body.result?.metadata };
    },

    async pollMessages(code, cursor) {
      const body = await post<{ messages?: Message[]; total?: number | null }>({
        action: 'messages',
        code,
        cursor,
      });
      return {
        messages: Array.isArray(body.messages) ? body.messages : [],
        total: typeof body.total === 'number' ? body.total : null,
      };
    },

    async removeParticipant(code, requesterName, targetName, hostKey) {
      const body = await post<{ room?: Room }>({
        action: 'removeParticipant',
        code,
        requesterName,
        targetName,
        targetClient: 'cc',
        ...(hostKey ? { hostKey } : {}),
      });
      if (!body.room) throw new RoomRestError('BadResponse', 'removeParticipant returned no room', 200);
      return body.room;
    },

    async endRoom(code, requesterName, hostKey) {
      const body = await post<{ room?: Room }>({ action: 'end', code, requesterName, ...(hostKey ? { hostKey } : {}) });
      if (!body.room) throw new RoomRestError('BadResponse', 'end returned no room', 200);
      return body.room;
    },
  };
}

/** Build a cc Participant with the shared type defaults. */
export function buildParticipant(name: string, role: string, now = Date.now()): Participant {
  const initials = name.trim().slice(0, 2).toUpperCase() || 'AI';
  return {
    name,
    role,
    color: '#7C3AED',
    initials,
    client: 'cc',
    joinedAt: now,
    lastSeenAt: now,
  };
}
