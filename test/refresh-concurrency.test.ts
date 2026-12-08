import { test, after } from 'node:test'
import { strictEqual } from 'node:assert'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tasktree-refresh-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/workspace.ts'], outfile: join(dir, 'workspace.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { createWorkspace } = await import(pathToFileURL(join(dir, 'workspace.mjs')).href)

test('a deletion event arriving during refresh schedules another serialized load', async () => {
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let loads = 0, syncs = 0
  const storage = {
    async load() { loads++; if (loads === 1) { entered(); await gate } return { version: 1, trees: [] } },
    async sync() { syncs++ }, async setStatus() {}, dashboardID() { return '' },
  }
  const workspace = createWorkspace(storage)
  const first = workspace.refresh()
  await started
  const second = workspace.refresh()
  release()
  await Promise.all([first, second])
  strictEqual(loads, 2)
  strictEqual(syncs, 2)
})
