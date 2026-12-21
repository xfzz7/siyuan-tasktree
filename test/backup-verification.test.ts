import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile, symlink, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('offline backup audit requires an independent byte-identical data tree and never prints note names', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tt-backup-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const source = join(dir, 'source'), backup = join(dir, 'copy')
  const name = 'synthetic-private-note.sy'
  const note = (root: string) => join(root, 'data', name)
  await mkdir(join(source, 'data'), { recursive: true })
  await writeFile(note(source), 'before')
  await cp(source, backup, { recursive: true })
  const check = (target = backup) => execFileSync(process.execPath, ['scripts/verify-workspace-copy.mjs', source, target],
    { encoding: 'utf8', stdio: 'pipe' })
  assert.match(check(), /SHA-256/)
  const rejects = (target = backup) => assert.throws(() => check(target), (error:any) =>
    error.status === 1 && !error.stderr.includes(name))
  rejects(source)
  await writeFile(note(backup), 'tamper')
  rejects()
  await rm(note(backup))
  rejects()
  await link(note(source), note(backup))
  rejects()
  await rm(note(backup))
  await symlink(note(source), note(backup))
  rejects()
})
