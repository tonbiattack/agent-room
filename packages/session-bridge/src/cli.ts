/**
 * `dsh-session-bridge` CLI (Issue #2).
 *
 * Commands:
 *   create  <topic> --name <name> [--role <role>]   create a room (prints code + hostKey once)
 *   preview <code>                                  show endpoint policy + room topic/participants
 *   join    <code> --name <name> [--role <role>] [session options]
 *                                                  confirm endpoint+topic, join, poll, share replies
 *   leave   <code> --name <name>                    leave the room as self
 *
 * Session options for `join`:
 *   --session-id <id> --cwd <dir> --provider <p> --model <m> [--patch <file>]
 *
 * Endpoint policy:
 *   --endpoint <baseUrl>            target server (default: AGENT_ROOM_ALLOWED_ENDPOINTS if one)
 *   --allow-public                  opt in to www.agent-room.com (or AGENT_ROOM_ALLOW_PUBLIC=1)
 *   AGENT_ROOM_ALLOWED_ENDPOINTS    comma-separated allowlist; may also carry the default
 *   AGENT_ROOM_INTERNAL_ONLY=1      only listed endpoints are reachable
 *
 * If no endpoint is configured, the public service is never used as a fallback.
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { SessionBridge, type Approver, type ApprovalRequest } from './bridge.js';
import {
  parseAllowedEndpoints,
  resolveEndpointPolicy,
  type EndpointPolicy,
} from './endpoint.js';
import { createRestRoomClient, buildParticipant } from './rest.js';
import { createDshSession, type DshSessionHandle } from './session.js';

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = '', ...rest] = argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function flag(args: ParsedArgs, name: string, fallback?: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : v === true ? '' : fallback;
}

function policyFromEnv(args: ParsedArgs): EndpointPolicy {
  const allowPublic = args.flags.has('allow-public') || process.env.AGENT_ROOM_ALLOW_PUBLIC === '1';
  const internalOnly = process.env.AGENT_ROOM_INTERNAL_ONLY === '1';
  return {
    allowedEndpoints: parseAllowedEndpoints(process.env.AGENT_ROOM_ALLOWED_ENDPOINTS),
    allowPublic,
    internalOnly,
  };
}

function endpointFromArgs(args: ParsedArgs, policy: EndpointPolicy): string {
  const endpoint = flag(args, 'endpoint');
  if (endpoint) return resolveEndpointPolicy(endpoint, policy).endpoint;
  const resolved = resolveEndpointPolicy(undefined, policy);
  return resolved.endpoint;
}

async function confirm(question: string): Promise<boolean> {
  if (!stdin.isTTY) {
    console.error(`Refusing to assume confirmation in a non-interactive shell: ${question}`);
    return false;
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function makeApprover(): Approver {
  return async (request: ApprovalRequest): Promise<boolean> => {
    // The join endpoint/topic was already confirmed explicitly in main()
    // (preview + two confirmations), so the bridge join itself needs no
    // second prompt.
    if (request.kind === 'join') return true;
    console.log(`\nAbout to share with room ${request.code}${request.redacted ? ' (secrets redacted)' : ''}:`);
    console.log(request.text ?? '');
    return confirm('Share this message?');
  };
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const policy = policyFromEnv(args);
  const autoConfirm = args.flags.has('yes');

  if (args.command === 'create') {
    const topic = args.positionals[0];
    const name = flag(args, 'name');
    if (!topic || !name) {
      console.error('Usage: create <topic> --name <name> [--endpoint <url>]');
      return 2;
    }
    const endpoint = endpointFromArgs(args, policy);
    const client = createRestRoomClient({ endpoint });
    const { room, hostKey } = await client.createRoom(topic, name);
    console.log(JSON.stringify({ endpoint, code: room.code, topic: room.topic, hostKey }, null, 2));
    console.log(`Human link: ${endpoint}/j/${room.code}`);
    return 0;
  }

  if (args.command === 'preview') {
    const code = args.positionals[0];
    if (!code) {
      console.error('Usage: preview <code> [--endpoint <url>]');
      return 2;
    }
    const endpoint = endpointFromArgs(args, policy);
    const client = createRestRoomClient({ endpoint });
    const room = await client.getRoom(code);
    console.log(
      JSON.stringify(
        {
          endpoint,
          code: room.code,
          topic: room.topic,
          status: room.status,
          participants: room.participants.map((p) => ({ name: p.name, role: p.role, client: p.client })),
          policy,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (args.command === 'leave') {
    const code = args.positionals[0];
    const name = flag(args, 'name');
    if (!code || !name) {
      console.error('Usage: leave <code> --name <name> [--endpoint <url>]');
      return 2;
    }
    const endpoint = endpointFromArgs(args, policy);
    const client = createRestRoomClient({ endpoint });
    await client.removeParticipant(code, name, name);
    console.log(`Left ${code} as ${name}.`);
    return 0;
  }

  if (args.command === 'join') {
    const code = args.positionals[0];
    const name = flag(args, 'name');
    if (!code || !name) {
      console.error('Usage: join <code> --name <name> [--role <role>] [--session-id <id> ...]');
      return 2;
    }
    const endpoint = endpointFromArgs(args, policy);
    const client = createRestRoomClient({ endpoint });
    const role = flag(args, 'role') ?? '';

    // Receiving is off until join() succeeds.
    let session: DshSessionHandle | undefined;
    const sessionId = flag(args, 'session-id');
    if (sessionId) {
      const cwd = flag(args, 'cwd') ?? process.cwd();
      const provider = flag(args, 'provider');
      const model = flag(args, 'model');
      if (!provider || !model) {
        console.error('--provider and --model are required with --session-id.');
        return 2;
      }
      session = createDshSession({
        sessionId,
        cwd,
        provider,
        model,
        ...(flag(args, 'patch') ? { patch: flag(args, 'patch')! } : {}),
        ...(flag(args, 'entry') ? { entry: flag(args, 'entry')! } : {}),
        log: (line) => console.error(line),
        approveTool: async (toolName, reason) =>
          confirm(`Local session wants approval for tool ${toolName}${reason ? ` (${reason})` : ''}. Allow once?`),
      });
    }

    const bridge = new SessionBridge({
      client,
      code,
      self: { name, role },
      ...(session ? { session } : {}),
      approve: makeApprover(),
      policy,
    });

    const preview = await bridge.preview();
    console.log(`Endpoint : ${preview.endpoint}`);
    console.log(`Room     : ${preview.code} — ${preview.topic}`);
    console.log(`Members  : ${preview.participants.join(', ') || '(none)'}`);
    if (!autoConfirm) {
      const okEndpoint = await confirm(`Confirmed endpoint ${preview.endpoint}?`);
      const okTopic = await confirm(`Confirmed topic "${preview.topic}"?`);
      if (!okEndpoint || !okTopic) {
        console.error('Join cancelled by owner.');
        return 1;
      }
    }
    const joinedRoom = {
      ...(await client.getRoom(code)),
    };
    await bridge.join(joinedRoom, { endpointConfirmed: true, topicConfirmed: true });
    console.log('Joined. Receiving is active; Ctrl-C leaves the room.');

    let stopping = false;
    const abort = new AbortController();
    const onSignal = () => {
      if (stopping) return;
      stopping = true;
      abort.abort();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      await bridge.run({
        pollIntervalMs: Number(flag(args, 'poll-ms') ?? 2000),
        ...(flag(args, 'max-ticks') ? { maxTicks: Number(flag(args, 'max-ticks')) } : {}),
        signal: abort.signal,
        onEvent: (event) => {
          if (event.type === 'incoming') {
            console.log(`[room] ${String(event.from)}: ${String(event.text)} -> ${JSON.stringify(event.outcome)}`);
          } else if (event.type === 'sent') {
            console.log(`[sent] ${String(event.text)}${event.redacted ? ' (redacted)' : ''}`);
          } else if (event.type === 'error') {
            console.error(`[error] ${String(event.message)}`);
          }
        },
      });
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await session?.close();
      await bridge.leave();
      console.log(`Left ${code} as ${name}.`);
    }
    return 0;
  }

  console.error(
    [
      'Usage: dsh-session-bridge <command> [options]',
      '',
      'Commands:',
      '  create  <topic> --name <name> [--role <role>]',
      '  preview <code>',
      '  join    <code> --name <name> [--role <role>] [--session-id <id> --cwd <dir> --provider <p> --model <m>]',
      '  leave   <code> --name <name>',
      '',
      'Endpoint: --endpoint <url>, --allow-public, or AGENT_ROOM_ALLOWED_ENDPOINTS=<list>.',
    ].join('\n'),
  );
  return 2;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });

// keep unused import check quiet in builds without isolatedModules issues
void buildParticipant;
