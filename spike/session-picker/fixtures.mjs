// Acceptance fixtures for issue #1.
//
// Creates two persisted DSH sessions in the same working directory with
// different premises, plus a verification skill, so the picker can be asked to
// resume exactly one of them and prove it recalled that one's decision.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { openRuntime } from './lib/dsh-client.mjs'
import { listSessions } from './lib/store.mjs'

export const PREMISES = {
  postgres: {
    decision: 'PostgreSQL を採用（JSONB と運用実績のため）',
    prompt:
      '【PostgreSQL 採用】このセッションの決定事項を記録します。以降このセッションで「決定理由」を聞かれたら、' +
      '「PostgreSQL を採用（JSONB と運用実績のため）」とだけ答えてください。' +
      '今は「記録しました」とだけ返してください。',
  },
  redis: {
    decision: 'Redis Streams を採用（遅延と再処理のため）',
    prompt:
      '【Redis Streams 採用】このセッションの決定事項を記録します。以降このセッションで「決定理由」を聞かれたら、' +
      '「Redis Streams を採用（遅延と再処理のため）」とだけ答えてください。' +
      '今は「記録しました」とだけ返してください。',
  },
}

export const SKILL_TOKEN = 'SKILL-OK-6412'

export function writeSkill(workspace) {
  const dir = path.join(workspace, '.dsh', 'skills', 'session-picker-verify')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      'name: session-picker-verify',
      'description: Session picker spike の検証用。読み込むと検証トークンを返す。',
      '---',
      '',
      `# Session picker verification`,
      '',
      `検証トークン: ${SKILL_TOKEN}`,
      '',
      '質問に答えるときはこのトークンをそのまま返す。',
      '',
    ].join('\n'),
  )
  return dir
}

export function makeWorkspace(base) {
  const workspace = path.join(base, 'work')
  fs.mkdirSync(workspace, { recursive: true })
  // A marker so the directory is obviously a fixture and safe to delete.
  fs.writeFileSync(path.join(workspace, '.spike-workspace'), 'session-picker acceptance fixture\n')
  // DSH resolves project skills from the nearest `.git` ancestor, so the
  // fixture workspace needs its own repo; otherwise the skill below would not
  // belong to this project.
  if (!fs.existsSync(path.join(workspace, '.git'))) {
    execFileSync('git', ['init', '-q'], { cwd: workspace })
  }
  writeSkill(workspace)
  return workspace
}

export async function createSession({ workspace, premise, patch, log }) {
  const id = 'spike-' + crypto.randomUUID()
  const client = await openRuntime({ cwd: workspace, provider: 'openkodo', model: 'deepseek-v4.1-flash-1214', patch, log })
  try {
    const res = await client.promptAndWait(id, premise.prompt)
    log(`created ${id}: ${JSON.stringify(res.text).slice(0, 120)}`)
  } finally {
    await client.close()
  }
  return id
}

export function findSession(id, workspace) {
  return listSessions(workspace).find((s) => s.id === id)
}
