// Read-only discovery over the documented DSH session store.
//
// The SDK runtime exposes no session/list, so candidates are built from what
// @deepseek-ai/dsh-session-persistence-jsonl documents:
//   <sessionsRoot>/<normalized-cwd>/<session-dir>/session.v<version>.jsonl[.zstd]
// Header (first line) carries cwd/createdAt/id/agentPreset; the last
// session/title event carries the title; mtime is the last update.
// Nothing here writes to the store.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export function sessionsRoot() {
  return process.env.DSH_SESSIONS_ROOT ?? path.join(process.env.USERPROFILE, '.dsh', 'sessions')
}

/** Same rule the persistence plugin uses: separators/colon become '-'. */
export function normalizeCwd(cwd) {
  const inner = cwd
    .replace(/[\\/:]+/g, '-')
    .replace(/-+$/g, '')
    .replace(/^-+/g, '')
  return `--${inner}--`
}

function readHeader(file) {
  const raw = fs.readFileSync(file)
  const text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')
  return text
}

export function readSession(dir) {
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile())
  const dataFile = files.find((e) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(e.name))
  if (!dataFile) return { status: 'unreadable', reason: 'no session data file' }
  const file = path.join(dir, dataFile.name)
  let text
  try {
    text = readHeader(file)
  } catch (err) {
    return { status: 'unreadable', reason: `decompress failed: ${err.message}` }
  }
  const lines = text.split('\n').filter((l) => l.trim())
  let header
  try {
    header = JSON.parse(lines[0])
  } catch (err) {
    return { status: 'unreadable', reason: `header is not JSON: ${err.message}` }
  }
  if (header?.type !== 'session') return { status: 'unreadable', reason: 'first record is not a session header' }

  let title
  let firstUserText
  for (const line of lines) {
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.type === 'session/title' && typeof ev.data?.title === 'string') title = ev.data.title
    if (!firstUserText && ev.type === 'user/message') {
      const content = ev.data?.message?.content
      const part = Array.isArray(content) ? content.find((p) => p?.type === 'text') : undefined
      if (part?.text) firstUserText = part.text
    }
  }
  const lock = files.some((e) => e.name === 'session.lock')
  const mtime = Math.max(...files.map((e) => fs.statSync(path.join(dir, e.name)).mtimeMs))
  return {
    status: lock ? 'locked' : 'ready',
    id: header.id,
    cwd: header.cwd,
    createdAt: header.createdAt,
    agentPreset: header.agentPreset,
    title: title ?? (firstUserText ? firstUserText.slice(0, 48) : '(no title)'),
    lastUpdated: new Date(mtime).toISOString(),
    lock,
    dir,
    file: dataFile.name,
  }
}

/** All sessions whose recorded cwd equals `cwd`, newest first. */
export function listSessions(cwd) {
  const root = sessionsRoot()
  if (!fs.existsSync(root)) return []
  const dirs = fs.existsSync(path.join(root, normalizeCwd(cwd))) ? [path.join(root, normalizeCwd(cwd))] : []
  // Fallback: if the normalized name misses (unusual path), scan every bucket.
  if (dirs.length === 0) for (const d of fs.readdirSync(root)) dirs.push(path.join(root, d))

  const out = []
  for (const bucket of dirs) {
    if (!fs.existsSync(bucket)) continue
    for (const entry of fs.readdirSync(bucket, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(bucket, entry.name)
      if (!fs.readdirSync(dir).some((f) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(f))) continue
      const info = readSession(dir)
      if (info.cwd !== cwd) continue
      out.push(info)
    }
  }
  return out.sort((a, b) => String(b.lastUpdated).localeCompare(String(a.lastUpdated)))
}
