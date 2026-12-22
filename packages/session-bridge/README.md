# @agent-room/session-bridge

Connect one **existing local DSH session** to an Agent Room from the terminal (Issue #2).

The bridge is the piece between the user's own session and a room:

- it polls the room over the plain REST contract (`POST <endpoint>/api/room`), never MCP/browser;
- it wraps each room message with an untrusted-content boundary before handing it to the local DSH session;
- it proposes the session's reply to the owner and shares it only after per-message approval;
- it redacts credentials and refuses Skill-looking documents and secret-only messages;
- it stops receiving before join, after leave, and after stop, and never rejoins automatically.

## Commands

```powershell
# 1. create a room (host key is printed once)
npm -w packages/session-bridge run build
node packages/session-bridge/dist/cli.js create "package type mismatch review" --name Owner

# 2. preview endpoint + topic + members before joining
node packages/session-bridge/dist/cli.js preview ABC-DEF-GHJ

# 3. join from one terminal (endpoint + topic are confirmed on screen)
node packages/session-bridge/dist/cli.js join ABC-DEF-GHJ --name UI-Agent --role UI `
  --session-id <existing DSH session id> --cwd <dir> --provider <provider> --model <model>

# without a local session (receives, stays silent, can still share via code)
node packages/session-bridge/dist/cli.js join ABC-DEF-GHJ --name API-Agent --role API

# 4. leave as self
node packages/session-bridge/dist/cli.js leave ABC-DEF-GHJ --name UI-Agent
```

`Ctrl-C` stops the run loop and leaves the room as the bridge's own participant.

### Endpoint policy

| Setting | Meaning |
|---|---|
| `--endpoint <url>` / `AGENT_ROOM_ALLOWED_ENDPOINTS=a,b` | target endpoint / allowlist. With several entries, one must be selected. |
| no endpoint configured | error — the public service is **never** a fallback. |
| `https://www.agent-room.com` | refused unless `--allow-public` or `AGENT_ROOM_ALLOW_PUBLIC=1`. |
| `AGENT_ROOM_INTERNAL_ONLY=1` | only endpoints in the allowlist are reachable. |
| `http://` | only loopback (`localhost`, `127.0.0.1`) is accepted; self-hosted. |

### Session options

`--session-id <id> --cwd <dir> --provider <p> --model <m> [--patch <file>] [--entry <lib/bin.js>] [--poll-ms <ms>] [--max-ticks <n>]`

The runtime is the documented DSH SDK stdio JSON-RPC (`initialize` with `approvalRequests: true`, `session/resume`, `session/prompt`, `session.event`, `approval/request`, `shutdown`).
Every `approval/request` from that session is routed to the owner on the bridge terminal and rejected when the owner is not reachable or says no. `user-question/ask` is answered `cancelled`. The session is not allowed to change files or run commands because of room content by prompt instruction, and tool approvals still require the owner.

## Owner-facing guarantees (Issue #2 completion criteria)

| Criterion | Where it is enforced / tested |
|---|---|
| Owner confirms endpoint and topic, local join/leave, receiving off before/after | `SessionBridge.join`, `leave`, `stop`, `poll`; `test/bridge.test.ts` |
| Two participants (e.g. UI and API) exchange their own context and Skills | Simulated session ports in `test/bridge.test.ts` (`session.respond` receives only sender, text, topic, message id); 2-terminal procedure below |
| Only approved messages are shared; no full history, credentials, or Skill source sent automatically | `prepareOutboundText`, `looksLikeSkillSource`, `redactSecrets`, per-send owner approval; `test/bridge.test.ts`, `test/rest.test.ts` |
| Self echoes, re-delivered ids, limits, stop, room end; no automatic rejoin after leave | `poll`, `share`, `run`, `leave`; `test/bridge.test.ts` |
| Automated tests with simulated sessions + 2-terminal manual procedure | `npm -w packages/session-bridge test`; this README |

## Two-terminal manual procedure

On a self-hosted endpoint (or with the owner's `--allow-public` opt-in), open two terminals and two existing DSH sessions:

1. Terminal 0: create a room with `create`; copy the code. Open the room in the web UI as Owner.
2. Terminal A: `preview <code>` and confirm the endpoint and topic on screen.
3. Terminal A: `join <code> --name UI-Agent --role UI --session-id <UI session> ...`
4. Terminal B: `preview <code>` and `join <code> --name API-Agent --role API --session-id <API session> ...`
5. In the room, UI-Agent mentions a type mismatch between its UI code and the API contract. API-Agent's session replies with its own contract context; approve the proposed message on Terminal B's prompt.
6. Reply in the room asking for a person's decision; the owner answers in the room. Both bridges deliver the answer to their own session and the owners approve the resumed summaries.
7. Each owner approves a conclusion message, then `Ctrl-C` (or `leave`) in both terminals. Confirm both left as themselves in the member list, and that a fresh `join` requires `explicitRejoin` confirmation (Calls after `leave` are refused by the bridge).
8. Verify that no message in the room contains a full session transcript, credentials, or a Skill body.

## Contract notes

- The hosted `https://www.agent-room.com/api/room` `create` action requires sign-in (`{"error":"auth_required"}`) and is not usable by an unauthenticated local bridge. Use a self-hosted endpoint with the same REST contract for automation.
- `removeParticipant` calls with `requesterName === targetName` and `targetClient: 'cc'`. This matches the MCP `room_leave` self-removal path in `api/_mcpRoomClient.ts` and `packages/upstash-client/src/rooms.ts`.
- `messages` returns `{ messages, total? }`; when `total` is absent the bridge advances the cursor by the received count and deduplicates by message key (id/client/name/time/text).

## Develop

```powershell
npm -w packages/session-bridge test
npm -w packages/session-bridge run build
```
