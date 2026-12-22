// Issue #1 acceptance run.
//
//   1) two persisted sessions, same cwd, different decisions
//   2) the picker lists them (title / cwd / last update / status)
//   3) selecting one resumes *that* one and it recalls its own decision,
//      not the other session's
//   4) the verification skill in <project>/.dsh/skills is reachable
//   5) live / deleted / unreadable sessions are refused, never silently
//      replaced by a new session
//
// Uses only the public SDK runtime + the documented session store.
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openRuntime } from './lib/dsh-client.mjs'
import { listSessions, sessionsRoot, normalizeCwd, readSession } from './lib/store.mjs'
import { createSession, makeWorkspace, PREMISES, SKILL_TOKEN } from './fixtures.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const PATCH = path.resolve(arg('patch', path.resolve(here, '../../.spike/sdk-model.patch.yml')))
const BASE = path.resolve(arg('base', path.join(here, '.work')))
const MODEL = { provider: 'openkodo', model: 'deepseek-v4.1-flash-1214' }
const logs = []
const log = (line) => {
  logs.push(line)
  console.log(line)
}
const results = { dshVersion: null, patch: PATCH, base: BASE, checks: [] }
try {
  results.dshVersion = execSync('dsh --version', { encoding: 'utf8' }).trim()
} catch {
  results.dshVersion = 'unknown'
}
const check = (name, ok, detail) => {
  results.checks.push({ name, ok, detail })
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  return ok
}

/** Selection guard: only ids that appeared in the picker's own listing. */
function choose(candidates, id) {
  const found = candidates.find((c) => c.id === id)
  if (!found) throw new Error(`selection refused: ${id} is not one of the listed candidates`)
  return found
}

function classify(err) {
  const msg = String(err?.message ?? err)
  if (/owned by an active write handle|writer|locked|in use|already open|occupied|session\/writer-held/i.test(msg))
    return { kind: 'live', msg }
  if (/missing|not found|no such|no candidate|unknown session/i.test(msg)) return { kind: 'missing', msg }
  if (/incompatible|corrupt|unreadable|decompress|malformed|version/i.test(msg)) return { kind: 'unreadable', msg }
  return { kind: 'error', msg }
}

const printTable = (rows) => {
  log('  idx  status     updated                   cwd                         title')
  rows.forEach((r, i) => {
    log(
      `  ${String(i).padEnd(4)} ${String(r.status).padEnd(10)} ${String(r.lastUpdated).padEnd(25)} ` +
        `${String(r.cwd).padEnd(27)} ${r.title}`,
    )
  })
}

async function askFresh(workspace, sessionId, question) {
  const client = await openRuntime({ cwd: workspace, ...MODEL, patch: PATCH, log: () => {} })
  try {
    await client.resume(sessionId)
    const answer = await client.promptAndWait(sessionId, question)
    return answer.text
  } finally {
    await client.close()
  }
}

async function main() {
  fs.mkdirSync(BASE, { recursive: true })
  const workspace = makeWorkspace(BASE)
  log(`workspace: ${workspace}`)
  log(`session store: ${sessionsRoot()} (bucket ${normalizeCwd(workspace)})`)
  // The bucket belongs to this ignored fixture workspace only, so leftovers
  // from an interrupted run (possibly unreadable) are safe to drop.
  const bucket = path.join(sessionsRoot(), normalizeCwd(workspace))
  if (fs.existsSync(bucket)) fs.rmSync(bucket, { recursive: true, force: true })
  log(`dsh version: ${results.dshVersion}`)

  const a = await createSession({ workspace, premise: PREMISES.postgres, patch: PATCH, log })
  const b = await createSession({ workspace, premise: PREMISES.redis, patch: PATCH, log })
  const c = await createSession({ workspace, premise: PREMISES.postgres, patch: PATCH, log })
  results.fixtures = { postgres: a, redis: b, throwaway: c }

  const listed = listSessions(workspace)
  printTable(listed)
  check('#1 both sessions are listed in the same directory', listed.length >= 2, `${listed.length} candidate(s)`)
  check(
    '#1 candidates carry title / cwd / last update / status',
    listed.every((s) => s.title && s.cwd && s.lastUpdated && s.status),
  )
  const rowsA = listed.find((s) => s.id === a)
  const rowsB = listed.find((s) => s.id === b)
  check('#1 the two sessions have different titles', Boolean(rowsA && rowsB && rowsA.title !== rowsB.title), `${rowsA?.title} vs ${rowsB?.title}`)
  let guard = false
  try {
    choose(listed, 'not-in-the-list')
  } catch {
    guard = true
  }
  check('#1 ids outside the listing are refused', guard)

  // 2) resume each one and ask for its own decision
  const answerA = await askFresh(workspace, a, 'このセッションで決めた決定理由を一言で答えてください。')
  const answerB = await askFresh(workspace, b, 'このセッションで決めた決定理由を一言で答えてください。')
  log(`  A answered: ${answerA}`)
  log(`  B answered: ${answerB}`)
  check('#1 selected session A recalls PostgreSQL', /PostgreSQL/i.test(answerA), answerA)
  check('#1 selected session B recalls Redis Streams', /Redis/i.test(answerB), answerB)
  check('#1 A does not answer with B premise', !/Redis/i.test(answerA), answerA)
  check('#1 B does not answer with A premise', !/PostgreSQL/i.test(answerB), answerB)

  // 3) verification skill from <project>/.dsh/skills
  const skillAnswer = await askFresh(
    workspace,
    a,
    'session-picker-verify スキルが使えるなら、そのスキルの検証トークンだけを答えてください。使えないなら NO_SKILL とだけ答えてください。',
  )
  log(`  skill answer: ${skillAnswer}`)
  check('#1 verification skill is reachable', skillAnswer.includes(SKILL_TOKEN), skillAnswer)

  // 4) refusals
  // The throwaway session is deleted below, so exclude it from the baseline.
  const before = listSessions(workspace).filter((s) => s.id !== c).length

  // live: hold session A open in one runtime, try a second runtime
  const holder = await openRuntime({ cwd: workspace, ...MODEL, patch: PATCH, log: () => {} })
  let liveKind
  let liveMsg = ''
  try {
    await holder.resume(a)
    const second = await openRuntime({ cwd: workspace, ...MODEL, patch: PATCH, log: () => {} })
    try {
      await second.resume(a)
      liveKind = 'none'
    } catch (err) {
      const c = classify(err)
      liveKind = c.kind
      liveMsg = c.msg
    } finally {
      await second.close()
    }
    const still = await holder.promptAndWait(a, '決定理由を一言で。')
    check(
      '#2 a live session is refused to a second picker',
      liveKind === 'live',
      `${liveKind}: ${liveMsg}; holder still answers: ${still.text}`,
    )
    check('#2 the original work was not interrupted', /PostgreSQL/i.test(still.text), still.text)
  } finally {
    await holder.close()
  }

  // deleted
  const cEntry = listSessions(workspace).find((s) => s.id === c)
  const cDir = cEntry?.dir ?? path.join(sessionsRoot(), normalizeCwd(workspace), c)
  const backup = path.join(BASE, 'throwaway-backup')
  fs.rmSync(backup, { recursive: true, force: true })
  fs.cpSync(cDir, backup, { recursive: true })
  fs.rmSync(cDir, { recursive: true, force: true })
  let deletedKind
  let deletedMsg = ''
  try {
    await askFresh(workspace, c, '決定理由を一言で。')
    deletedKind = 'none'
  } catch (err) {
    const r = classify(err)
    deletedKind = r.kind
    deletedMsg = r.msg
  }
  check('#2 a deleted session is refused (not recreated)', deletedKind === 'missing', `${deletedKind}: ${deletedMsg}`)

  // unreadable: restore the throwaway session and corrupt its data file
  fs.cpSync(backup, cDir, { recursive: true })
  const dataFile = fs.readdirSync(cDir).find((f) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(f))
  fs.writeFileSync(path.join(cDir, dataFile), Buffer.from('not a session\n'))
  const after = readSession(cDir)
  log(`  corrupted candidate status: ${after.status} ${after.reason ?? ''}`)
  let corruptKind
  let corruptMsg = ''
  try {
    await askFresh(workspace, c, '決定理由を一言で。')
    corruptKind = 'none'
  } catch (err) {
    const r = classify(err)
    corruptKind = r.kind
    corruptMsg = r.msg
  }
  check('#2 an unreadable session is reported, not resumed', corruptKind === 'unreadable', `${corruptKind}: ${corruptMsg}`)
  check(
    '#2 refusals did not create a replacement session',
    listSessions(workspace).filter((s) => s.id !== c).length === before,
    `${before} other candidate(s) before and after`,
  )

  fs.writeFileSync(path.join(BASE, 'results.json'), JSON.stringify({ ...results, logs }, null, 2))
  const failed = results.checks.filter((c) => !c.ok)
  log(`checks: ${results.checks.length - failed.length}/${results.checks.length} passed`)
  if (failed.length) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  fs.mkdirSync(BASE, { recursive: true })
  fs.writeFileSync(
    path.join(BASE, 'results.json'),
    JSON.stringify({ ...results, logs: [...logs, `FATAL ${err?.stack ?? err}`] }, null, 2),
  )
  process.exitCode = 1
})
