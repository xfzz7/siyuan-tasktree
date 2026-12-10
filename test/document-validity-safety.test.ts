import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const dir = await mkdtemp(join(tmpdir(), 'tt-validity-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/siyuan.ts'], outfile: join(dir, 'siyuan.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { documentValidity } = await import(pathToFileURL(join(dir, 'siyuan.mjs')).href)
test('a flushed but incomplete index never proves a missing document was deleted', async () => {
  globalThis.fetch = async url => {
    let data: unknown = null
    if (String(url).endsWith('lsNotebooks')) data = { notebooks: [{ closed: false, encrypted: false }] }
    if (String(url).endsWith('query/sql')) data = [{ count: 1, ids: 'present' }]
    return new Response(JSON.stringify({ code: 0, data }))
  }
  assert.deepEqual(Object.fromEntries(await documentValidity(['present', 'missing'])), { present: 'exists', missing: 'unknown' })
})
