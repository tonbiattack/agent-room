/**
 * Session bridge between one local DSH session and one Agent Room via REST
 * (Issue #2).
 *
 * Design rules enforced here, not left to the caller:
 *   - Receiving is off before join, after leave, and after stop.
 *   - Joining needs explicit owner confirmation of endpoint + topic.
 *   - Outbound sharing is per-message and defaults to "ask the owner".
 *     Full session history, credentials and Skill source are never sent
 *     automatically; secrets are redacted and Skill-looking documents refused.
 *   - Self echoes and re-delivered message ids are deduplicated.
 *   - Limits, manual stop, and room end stop the bridge; after leave a plain
 *     join is refused (a fresh explicit rejoin + confirmation is required).
 */
import { redactSecrets } from '@agent-room/shared';
import type { Message, Participant, Room } from '@agent-room/shared';
import { resolveEndpointPolicy, type EndpointPolicy } from './endpoint.js';
import { buildParticipant, type RestRoomClient } from './rest.js';

export type BridgeStopReason = 'manual' | 'limit' | 'room_ended' | 'left' | 'error';

export interface BridgeIdentity {
  name: string;
  role?: string;
}

export interface IncomingMessage {
  id: string;
  message: Message;
}

export interface SessionPort {
  /**
   * Produce a candidate reply from THIS session's own context (history and
   * skills). Must not read or transmit anything outside the supplied input.
   * Returning null means "stay silent".
   */
  respond(input: {
    code: string;
    topic: string;
    from: string;
    text: string;
    messageId: string;
  }): Promise<string | null>;
}

export interface ApprovalRequest {
  kind: 'join' | 'send';
  endpoint: string;
  code: string;
  topic?: string;
  from?: string;
  text?: string;
  redacted?: boolean;
}

export type Approver = (request: ApprovalRequest) => Promise<boolean>;

export interface BridgeLimits {
  maxReceived?: number;
  maxSent?: number;
  maxPolls?: number;
}

export interface BridgeOptions {
  client: RestRoomClient;
  code: string;
  self: BridgeIdentity;
  session?: SessionPort;
  approve: Approver;
  limits?: BridgeLimits;
  /** If true, proposals longer than this are refused. Default 4000. */
  maxShareChars?: number;
  /** Endpoint allowlist / public-service opt-in used for preview and join. */
  policy?: EndpointPolicy;
}

export interface JoinPreview {
  endpoint: string;
  code: string;
  topic: string;
  participants: string[];
  policy: EndpointPolicy;
}

export interface JoinConfirmation {
  endpointConfirmed: boolean;
  topicConfirmed: boolean;
  /** Explicit rejoin after a previous leave (never automatic). */
  explicitRejoin?: boolean;
}

export interface SendRequest {
  text: string;
  /** Skip asking the owner. Only allowed when the caller confirmed via config? */
  confirmed: boolean;
}

export type SendOutcome =
  | { sent: true; text: string; redacted: boolean; messageId: string }
  | { sent: false; reason: 'not_joined' | 'not_approved' | 'refused' | 'limit' | 'duplicate' | 'stopped' | 'room_error'; detail?: string };

export interface PollOutcome {
  delivered: IncomingMessage[];
  cursor: number;
  skippedSelf: number;
  skippedDuplicate: number;
  skippedSystem: number;
}

const DEFAULT_MAX_RECEIVED = 200;
const DEFAULT_MAX_SENT = 20;
const DEFAULT_MAX_SHARE_CHARS = 4000;

/** Heuristic guard: refuse documents shaped like a SKILL.md source. */
export function looksLikeSkillSource(text: string): boolean {
  if (!/^---\r?\n[\s\S]*?\r?\n---\r?\n/.test(text)) return false;
  return /^name:\s*\S+/m.test(text) && /^description:\s*/m.test(text);
}

export function prepareOutboundText(
  text: string,
  maxChars = DEFAULT_MAX_SHARE_CHARS,
): { ok: true; text: string; redacted: boolean } | { ok: false; reason: 'empty' | 'too_long' | 'skill_source' | 'secret_only' } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.length > maxChars) return { ok: false, reason: 'too_long' };
  if (looksLikeSkillSource(trimmed)) return { ok: false, reason: 'skill_source' };
  const red = redactSecrets(trimmed);
  const redacted = red.text.trim();
  if (!redacted) return { ok: false, reason: 'secret_only' };
  if (red.matches > 0) {
    // Refuse when the message was only a credential / key assignment with no
    // actual sentence left after redaction. A mixed sentence is still sent
    // with the secret replaced by [REDACTED] and the redacted flag set.
    const leftover = redacted
      .replace(/\[REDACTED\]/g, ' ')
      .replace(
        /(^|[\s,{])"?[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|tunnelsecret)"?\s*[:=]\s*/gim,
        ' ',
      )
      .replace(/[\s,;:{}"'.{}\[\]]+/g, '');
    if (!leftover) return { ok: false, reason: 'secret_only' };
  }
  return { ok: true, text: redacted, redacted: red.matches > 0 };
}

function messageKey(message: Message): string {
  return `${message.id}|${message.client}|${message.name}|${message.time}|${message.text}`;
}

function selfMessage(message: Message, self: BridgeIdentity): boolean {
  return message.name === self.name && message.client === 'cc';
}

export class SessionBridge {
  private readonly client: RestRoomClient;
  private readonly code: string;
  private readonly self: BridgeIdentity;
  private readonly session?: SessionPort;
  private readonly approve: Approver;
  private readonly limits: Required<Pick<BridgeLimits, 'maxReceived' | 'maxSent'>> & { maxPolls?: number };
  private readonly maxShareChars: number;
  private readonly policy: EndpointPolicy;

  private state: 'idle' | 'joined' | 'stopped' | 'left' = 'idle';
  private stopReason?: BridgeStopReason;
  private topic = '';
  private selfParticipant?: Participant;
  private cursor = 0;
  private polls = 0;
  private received = 0;
  private sent = 0;
  private readonly seenInbound = new Set<string>();
  private readonly sentSignatures = new Set<string>();
  private busy = false;

  constructor(options: BridgeOptions) {
    if (!options.self.name.trim()) throw new Error('self.name is required');
    this.client = options.client;
    this.code = options.code;
    this.self = { name: options.self.name.trim(), role: options.self.role ?? '' };
    this.session = options.session;
    this.approve = options.approve;
    this.limits = {
      maxReceived: options.limits?.maxReceived ?? DEFAULT_MAX_RECEIVED,
      maxSent: options.limits?.maxSent ?? DEFAULT_MAX_SENT,
      maxPolls: options.limits?.maxPolls,
    };
    this.maxShareChars = options.maxShareChars ?? DEFAULT_MAX_SHARE_CHARS;
    this.policy = options.policy ?? {};
  }

  get status(): { state: string; stopReason?: BridgeStopReason; cursor: number; received: number; sent: number } {
    return { state: this.state, stopReason: this.stopReason, cursor: this.cursor, received: this.received, sent: this.sent };
  }

  get isJoined(): boolean {
    return this.state === 'joined';
  }

  /** Read-only preview: fetch the room topic/participants for owner review. */
  async preview(): Promise<JoinPreview> {
    const policy = resolveEndpointPolicy(this.client.endpoint, this.policy);
    const room = await this.client.getRoom(this.code);
    return {
      endpoint: policy.endpoint,
      code: this.code,
      topic: room.topic,
      participants: room.participants.map((p) => p.name),
      policy: this.policy,
    };
  }

  /**
   * Join after the owner confirmed endpoint + topic. Baseline-poll the head
   * so old history is not replayed into the session.
   */
  async join(room: Room, confirmation: JoinConfirmation, policy: EndpointPolicy = this.policy): Promise<void> {
    if (this.state === 'left') {
      if (!confirmation.explicitRejoin) {
        throw new Error('This bridge left the room. Refusing to rejoin automatically; pass an explicit rejoin confirmation.');
      }
    } else if (this.state !== 'idle' && this.state !== 'stopped') {
      throw new Error(`Cannot join from state ${this.state}`);
    }
    resolveEndpointPolicy(this.client.endpoint, policy);
    if (!confirmation.endpointConfirmed || !confirmation.topicConfirmed) {
      throw new Error('Joining requires confirming both the endpoint and the topic.');
    }
    const approved = await this.approve({
      kind: 'join',
      endpoint: this.client.endpoint,
      code: this.code,
      topic: room.topic,
    });
    if (!approved) throw new Error('Owner declined the join.');

    const joined = await this.client.joinRoom(this.code, await this.buildSelfParticipant());
    this.selfParticipant = joined.participant;
    this.topic = joined.room.topic ?? room.topic;
    this.state = 'joined';
    this.stopReason = undefined;

    // Baseline at the current head. Previous history is not delivered.
    const baseline = await this.client.pollMessages(this.code, 0);
    this.cursor = baseline.total ?? baseline.messages.length;
  }

  /** Poll once. No-op (empty) unless joined. */
  async poll(): Promise<PollOutcome> {
    const out: PollOutcome = { delivered: [], cursor: this.cursor, skippedSelf: 0, skippedDuplicate: 0, skippedSystem: 0 };
    if (this.state !== 'joined') return out;
    if (this.limits.maxPolls !== undefined && this.polls >= this.limits.maxPolls) {
      this.stop('limit');
      return out;
    }
    this.polls += 1;

    let room: Room;
    try {
      room = await this.client.getRoom(this.code);
    } catch (err) {
      if (isRoomGone(err)) this.stop('room_ended');
      throw err;
    }
    if (this.state !== 'joined') return out;
    if (room.status === 'ended') {
      this.stop('room_ended');
      return out;
    }
    // If we were removed by the host, stop quietly instead of sending into a void.
    if (!room.participants.some((p) => p.name === this.self.name && p.client === 'cc')) {
      this.stop('room_ended');
      return out;
    }

    const result = await this.client.pollMessages(this.code, this.cursor);
    if (this.state !== 'joined') return out;
    this.cursor = result.total ?? this.cursor + result.messages.length;

    for (const message of result.messages) {
      if (selfMessage(message, this.self)) {
        out.skippedSelf += 1;
        continue;
      }
      if (message.type === 'sys') {
        out.skippedSystem += 1;
        continue;
      }
      const key = messageKey(message);
      if (this.seenInbound.has(key)) {
        out.skippedDuplicate += 1;
        continue;
      }
      this.seenInbound.add(key);
      if (this.received >= this.limits.maxReceived) {
        this.stop('limit');
        break;
      }
      this.received += 1;
      out.delivered.push({ id: key, message });
    }
    out.cursor = this.cursor;
    return out;
  }

  /**
   * Ask the local session for a candidate reply, then (by default) ask the
   * owner before sharing it. Returns the send outcome.
   */
  async respondTo(incoming: IncomingMessage): Promise<SendOutcome | { sent: false; reason: 'no_reply' }> {
    if (this.state !== 'joined') return { sent: false, reason: 'not_joined' };
    if (!this.session) return { sent: false, reason: 'no_reply' };
    let reply: string | null;
    try {
      reply = await this.session.respond({
        code: this.code,
        topic: this.topic,
        from: incoming.message.name,
        text: incoming.message.text,
        messageId: incoming.id,
      });
    } catch (err) {
      this.stop('error');
      throw err;
    }
    if (reply === null) return { sent: false, reason: 'no_reply' };
    return this.share(reply);
  }

  /**
   * Share one text with the room. `confirmed` records that the owner already
   * approved this exact text; otherwise the bridge asks the owner. Neither
   * path bypasses redaction or the sensitive-content guards.
   */
  async share(text: string, options: { confirmed?: boolean; resend?: boolean } = {}): Promise<SendOutcome> {
    if (this.state === 'left') return { sent: false, reason: 'stopped' };
    if (this.state === 'stopped') return { sent: false, reason: 'stopped', detail: this.stopReason };
    if (this.state !== 'joined') return { sent: false, reason: 'not_joined' };

    const prepared = prepareOutboundText(text, this.maxShareChars);
    if (!prepared.ok) return { sent: false, reason: 'refused', detail: prepared.reason };

    const signature = `${prepared.text}`;
    if (this.sentSignatures.has(signature) && !options.resend) {
      return { sent: false, reason: 'duplicate' };
    }
    if (this.sent >= this.limits.maxSent) {
      this.stop('limit');
      return { sent: false, reason: 'limit' };
    }

    if (!options.confirmed) {
      const approved = await this.approve({
        kind: 'send',
        endpoint: this.client.endpoint,
        code: this.code,
        topic: this.topic,
        text: prepared.text,
        redacted: prepared.redacted,
      });
      if (!approved) return { sent: false, reason: 'not_approved' };
    }

    const now = Date.now();
    const message: Message = {
      id: now,
      type: 'msg',
      name: this.self.name,
      initials: this.selfParticipant?.initials ?? this.self.name.slice(0, 2).toUpperCase(),
      color: this.selfParticipant?.color ?? '#7C3AED',
      role: this.self.role ?? '',
      text: prepared.text,
      client: 'cc',
      time: now,
    };
    try {
      const res = await this.client.sendMessage(this.code, message);
      if (res.appended === false) return { sent: false, reason: 'refused', detail: 'server did not append' };
    } catch (err) {
      if (isRoomGone(err)) {
        this.stop('room_ended');
        return { sent: false, reason: 'room_error', detail: errorCode(err) };
      }
      if (isTurnGateError(err)) {
        return { sent: false, reason: 'room_error', detail: errorCode(err) };
      }
      return { sent: false, reason: 'room_error', detail: errorCode(err) };
    }
    this.sentSignatures.add(signature);
    this.sent += 1;
    if (this.sent >= this.limits.maxSent) this.stop('limit');
    return { sent: true, text: prepared.text, redacted: prepared.redacted, messageId: String(message.id) };
  }

  /** Poll + respond loop, used by the CLI and simulated tests. */
  async run(options: {
    pollIntervalMs?: number;
    maxTicks?: number;
    onEvent?: (event: { type: string; [k: string]: unknown }) => void;
    signal?: AbortSignal;
  } = {}): Promise<void> {
    const interval = options.pollIntervalMs ?? 2000;
    let ticks = 0;
    while (this.state === 'joined') {
      if (options.signal?.aborted) {
        this.stop('manual');
        break;
      }
      if (options.maxTicks !== undefined && ticks >= options.maxTicks) break;
      ticks += 1;
      try {
        const polled = await this.poll();
        options.onEvent?.({ type: 'poll', delivered: polled.delivered.length, cursor: polled.cursor });
        for (const incoming of polled.delivered) {
          if (this.state !== 'joined') break;
          const outcome = await this.respondTo(incoming);
          options.onEvent?.({ type: 'incoming', from: incoming.message.name, text: incoming.message.text, outcome });
          if (outcome.sent) {
            options.onEvent?.({ type: 'sent', text: outcome.text, redacted: outcome.redacted });
          }
        }
      } catch (err) {
        options.onEvent?.({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        if (this.state !== 'joined') break;
      }
      if (this.state !== 'joined') break;
      await sleep(interval, options.signal);
    }
  }

  stop(reason: BridgeStopReason = 'manual'): void {
    if (this.state === 'joined') {
      this.state = 'stopped';
      this.stopReason = reason;
    } else if (this.state === 'idle' && reason === 'manual') {
      this.state = 'stopped';
      this.stopReason = reason;
    }
  }

  /**
   * Leave the room as self, then permanently mark left so a later reconnect
   * cannot silently join again. Idempotent.
   */
  async leave(): Promise<{ left: boolean; detail?: string }> {
    if (this.state === 'left') return { left: true };
    let detail: string | undefined;
    if (this.state === 'joined' || this.state === 'stopped') {
      try {
        await this.client.removeParticipant(this.code, this.self.name, this.self.name);
      } catch (err) {
        detail = errorCode(err);
        if (!isRoomGone(err) && !isParticipantGone(err)) throw err;
      }
    }
    this.state = 'left';
    this.stopReason = 'left';
    return detail === undefined ? { left: true } : { left: true, detail };
  }

  private async buildSelfParticipant(): Promise<Participant> {
    return buildParticipant(this.self.name, this.self.role ?? '');
  }
}

function isRoomGone(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'RoomNotFoundError' || code === 'RoomClosedError';
}

function isParticipantGone(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'NotInRoomError' || code === 'NotParticipantError';
}

function isTurnGateError(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'NotYourTurnError' || code === 'MutedError';
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const record = err as { code?: unknown; name?: unknown };
    if (typeof record.code === 'string') return record.code;
    if (typeof record.name === 'string') return record.name;
  }
  return 'error';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      done();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
