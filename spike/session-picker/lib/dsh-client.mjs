// Minimal client for the DSH SDK runtime (stdio JSON-RPC 2.0).
//
// Verified against dsh 0.2.2-rc.5 (see README "対象バージョン").
// Methods used here are documented in @deepseek-ai/dsh-sdk-protocol:
//   initialize / session/prompt / session/resume / session/wait / shutdown
// The runtime does not expose fork/list; discovery is done by reading the
// documented session store (lib/store.mjs).
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const DSH_ENTRY = process.env.DSH_ENTRY ?? 'C:\\nvm4w\\nodejs\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'

export async function openRuntime(options) {
  const {
    cwd,
    provider,
    model,
    profile = 'sdk',
    patch,
    approvalPolicy = 'never',
    log = () => {},
  } = options
  const args = [DSH_ENTRY, '--profile', profile]
  if (patch) args.push('--patch', patch)
  const child = spawn(process.execPath, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const pending = new Map()
  const listeners = new Set()
  let nextId = 1
  let closed = false

  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      log(`[runtime] non-JSON stdout: ${line.slice(0, 200)}`)
      return
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject, method } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(Object.assign(new Error(`${method}: ${msg.error.message}`), { rpc: msg.error }))
      else resolve(msg.result)
      return
    }
    if (msg.method) {
      for (const fn of listeners) fn(msg)
    }
  })
  child.stderr.on('data', (d) => log(`[runtime stderr] ${String(d).trim().slice(0, 400)}`))
  child.on('exit', (code) => {
    closed = true
    for (const { reject, method } of pending.values()) reject(new Error(`${method}: runtime exited (code ${code})`))
    pending.clear()
  })

  function call(method, params = {}) {
    if (closed) return Promise.reject(new Error(`${method}: runtime already exited`))
    return new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject, method })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  const initialized = await call('initialize', { cwd, provider, model, approvalPolicy, capabilities: {} })

  async function promptOnce(sessionId, text, timeoutMs) {
    const texts = []
    const toolCalls = []
    let settle
    const done = new Promise((resolve, reject) => {
      settle = { resolve, reject }
    })
    const listener = (msg) => {
      if (msg.method !== 'session.event') return
      const { sessionId: sid, event } = msg.params ?? {}
      if (sid !== sessionId || !event) return
      if (event.type === 'assistant/message') {
        const content = event.data?.message?.content ?? []
        for (const part of content) if (part?.type === 'text') texts.push(part.text)
      } else if (event.type === 'tool/call') {
        toolCalls.push(event.data?.name ?? 'tool')
      } else if (event.type === 'turn/end') {
        const reason = event.data?.reason
        if (reason?.kind === 'completed' || reason?.kind === 'max-tokens') settle.resolve()
        else settle.reject(Object.assign(new Error(`turn ended: ${reason?.kind}`), { reason }))
      }
    }
    listeners.add(listener)
    const timer = setTimeout(() => settle.reject(new Error('prompt timed out')), timeoutMs)
    try {
      await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
      await done
      return { text: texts.join('\n').trim(), toolCalls }
    } finally {
      clearTimeout(timer)
      listeners.delete(listener)
    }
  }

  return {
    serverInfo: initialized?.serverInfo,
    call,
    onEvent(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    /** Send a prompt and resolve with the assistant text of the resulting turn. */
    async promptAndWait(sessionId, text, { timeoutMs = 240000, attempts = 3 } = {}) {
      let lastErr
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          return await promptOnce(sessionId, text, timeoutMs)
        } catch (err) {
          lastErr = err
          const code = err?.reason?.error?.code ?? ''
          const retryable = /PI_AI_ERROR|PROVIDER_ERROR|RATE_LIMIT|timeout|ECONNRESET|502|503|529/i.test(
            `${code} ${err?.message ?? ''}`,
          )
          if (!retryable || attempt === attempts) throw err
          await new Promise((r) => setTimeout(r, 1500 * attempt))
        }
      }
      throw lastErr
    },
    async resume(sessionId) {
      return call('session/resume', { sessionId })
    },
    async close() {
      if (closed) return
      try {
        await Promise.race([call('shutdown', {}), new Promise((r) => setTimeout(r, 2000))])
      } catch {
        /* ignore */
      }
      rl.close()
      if (!closed) child.kill()
      closed = true
    },
  }
}
