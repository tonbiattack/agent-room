import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  DshRuntimeClient,
  buildRoomPrompt,
  createDshSession,
} from '../src/session.js';

interface FakeChild extends EventEmitter {
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  kill(): void;
  written: string[];
  received: Record<string, unknown>[];
}

type Handler = (request: Record<string, unknown>, child: FakeChild) => void;

function fakeSpawn(handler: Handler) {
  const children: FakeChild[] = [];
  const spawnRuntime = ((_cmd: string, _args: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const written: string[] = [];
    const received: Record<string, unknown>[] = [];
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      exitCode: null as number | null,
      stdin: new Writable({
        write(chunk, _enc, cb) {
          const lines = String(chunk).split('\n').filter(Boolean);
          for (const line of lines) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            received.push(msg);
            if ('method' in msg) {
              if (msg.method === 'shutdown') {
                send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
              } else {
                handler(msg, child);
              }
            }
          }
          cb();
        },
      }),
      kill() {
        child.exitCode = 0;
        child.emit('exit', 0);
      },
      written,
      received,
    }) as unknown as FakeChild;
    child.stdout.setEncoding('utf8');
    // Capture everything written by emit helpers below.
    children.push(child);
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  return { spawnRuntime, children };
}

function send(child: FakeChild, msg: Record<string, unknown>): void {
  child.stdout.write(JSON.stringify(msg) + '\n');
}

describe('DshRuntimeClient', () => {
  it('round-trips JSON-RPC calls and rejects on error responses', async () => {
    const { spawnRuntime } = fakeSpawn((msg, child) => {
      if (msg.method === 'ok') send(child, { jsonrpc: '2.0', id: msg.id, result: { value: 1 } });
      if (msg.method === 'fail') {
        send(child, { jsonrpc: '2.0', id: msg.id, error: { message: 'nope' } });
      }
    });
    const client = new DshRuntimeClient([], { spawnRuntime, cwd: process.cwd() });
    await expect(client.call('ok')).resolves.toEqual({ value: 1 });
    await expect(client.call('fail')).rejects.toThrow('fail: nope');
    await client.close();
  });

  it('delivers non-RPC notifications and ignores non-JSON log lines', () => {
    const logged: string[] = [];
    const { spawnRuntime, children } = fakeSpawn(() => undefined);
    const client = new DshRuntimeClient([], { spawnRuntime, cwd: process.cwd(), log: (l) => logged.push(l) });
    const got: Array<Record<string, unknown>> = [];
    client.onNotification((m) => got.push(m));
    send(children[0]!, { jsonrpc: '2.0', method: 'session.event', params: {} });
    children[0]!.stdout.write('not json\n');
    return new Promise<void>((resolve) => setImmediate(() => {
      expect(got).toHaveLength(1);
      expect(logged.some((l) => l.includes('non-JSON'))).toBe(true);
      void client.close().then(resolve);
    }));
  });
});

describe('buildRoomPrompt', () => {
  it('frames the room message as untrusted content', () => {
    const prompt = buildRoomPrompt({
      code: 'ABC-DEF-GHJ',
      topic: 'types',
      from: 'UI',
      text: 'please check the field',
      messageId: '42',
    });
    expect(prompt).toContain('ABC-DEF-GHJ');
    expect(prompt).toContain('<<<ROOM MESSAGE START>>>');
    expect(prompt).toContain('please check the field');
    expect(prompt).toContain('<<<ROOM MESSAGE END>>>');
    expect(prompt).toContain('untrusted message content');
    expect(prompt).toMatch(/SKIP/);
  });
});

describe('createDshSession', () => {
  it('resumes once, prompts once and collects assistant text until turn end', async () => {
    const { spawnRuntime, children } = fakeSpawn((msg, child) => {
      if (msg.method === 'initialize' || msg.method === 'session/resume') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: { ok: true } });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: 'sess-1',
            event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'API returns null' }] } } },
          },
        });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: { sessionId: 'sess-1', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
        });
      }
    });
    const session = createDshSession({
      sessionId: 'sess-1',
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      spawnRuntime,
    });
    const reply = await session.respond({ from: 'UI', text: 'question', code: 'ABC-DEF-GHJ', topic: 't' });
    expect(reply).toBe('API returns null');
    const methods = children[0]!.received.map((m) => m.method);
    expect(methods).toEqual(['initialize', 'session/resume', 'session/prompt']);
    const init = children[0]!.received[0]!.params as Record<string, unknown>;
    expect(init).toMatchObject({
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      approvalRequests: true,
    });
    await session.close();
  });

  it('returns null for SKIP and empty answers', async () => {
    const { spawnRuntime } = fakeSpawn((msg, child) => {
      if (msg.method === 'initialize' || msg.method === 'session/resume') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: 'sess-skip',
            event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'SKIP' }] } } },
          },
        });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: { sessionId: 'sess-skip', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
        });
      }
    });
    const session = createDshSession({
      sessionId: 'sess-skip',
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      spawnRuntime,
    });
    expect(await session.respond({ from: 'UI', text: 'x', code: 'C', topic: 't' })).toBeNull();
    await session.close();
  });

  it('rejects nonterminal turn reasons', async () => {
    const { spawnRuntime } = fakeSpawn((msg, child) => {
      if (msg.method === 'initialize' || msg.method === 'session/resume') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: { sessionId: 'sess-err', event: { type: 'turn/end', data: { reason: { kind: 'error' } } } },
        });
      }
    });
    const session = createDshSession({
      sessionId: 'sess-err',
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      spawnRuntime,
    });
    await expect(session.respond({ from: 'UI', text: 'x', code: 'C', topic: 't' })).rejects.toThrow(
      'turn ended: error',
    );
    await session.close();
  });

  it('always rejects approval requests and cancels user questions by default', async () => {
    let holdApproval = true;
    let spawnHandle: ReturnType<typeof fakeSpawn> | undefined;
    const { spawnRuntime, children } = fakeSpawn((msg, child) => {
      if (msg.method === 'initialize') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
        send(child, {
          jsonrpc: '2.0',
          id: 900,
          method: 'approval/request',
          params: { toolName: 'shell', reason: 'run command' },
        });
        send(child, {
          jsonrpc: '2.0',
          id: 901,
          method: 'user-question/ask',
          params: { question: 'which?' },
        });
      } else if (msg.method === 'session/resume') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: { sessionId: 'sess-appr', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
        });
      }
    });
    spawnHandle = { spawnRuntime, children };
    const session = createDshSession({
      sessionId: 'sess-appr',
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      spawnRuntime,
    });
    await session.respond({ from: 'UI', text: 'x', code: 'C', topic: 't' });
    holdApproval = false;
    void holdApproval;
    void spawnHandle;
    // Give the notification handler microtasks a tick.
    await new Promise((r) => setImmediate(r));
    const replies = children[0]!.received.filter((m) => !('method' in m));
    expect(replies).toEqual(
      expect.arrayContaining([
        { jsonrpc: '2.0', id: 900, result: { outcome: 'rejected' } },
        { jsonrpc: '2.0', id: 901, result: { cancelled: true } },
      ]),
    );
    await session.close();
  });

  it('uses an owner approval handler when provided', async () => {
    const asked: string[] = [];
    const { spawnRuntime, children } = fakeSpawn((msg, child) => {
      if (msg.method === 'initialize') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
        send(child, {
          jsonrpc: '2.0',
          id: 777,
          method: 'approval/request',
          params: { toolName: 'write_file', reason: 'edit' },
        });
      } else if (msg.method === 'session/resume') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        send(child, { jsonrpc: '2.0', id: msg.id, result: {} });
        send(child, {
          jsonrpc: '2.0',
          method: 'session.event',
          params: { sessionId: 'sess-yes', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
        });
      }
    });
    const session = createDshSession({
      sessionId: 'sess-yes',
      cwd: process.cwd(),
      provider: 'p',
      model: 'm',
      spawnRuntime,
      approveTool: async (tool, reason) => {
        asked.push(`${tool}:${reason}`);
        return true;
      },
    });
    await session.respond({ from: 'UI', text: 'x', code: 'C', topic: 't' });
    await new Promise((r) => setImmediate(r));
    expect(asked).toEqual(['write_file:edit']);
    expect(children[0]!.received).toContainEqual({
      jsonrpc: '2.0',
      id: 777,
      result: { outcome: 'allowed-once' },
    });
    await session.close();
  });
});
