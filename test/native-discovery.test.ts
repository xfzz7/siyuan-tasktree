import { test, after } from 'node:test'
import { rejects, strictEqual } from 'node:assert'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = await mkdtemp(join(tmpdir(), 'tasktree-discovery-'))
after(() => rm(dir, { recursive: true, force: true }))
await build({ entryPoints: ['src/av-schema.ts'], outfile: join(dir, 'schema.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { findSchema } = await import(pathToFileURL(join(dir, 'schema.mjs')).href)

function mockApi(sqlResult: unknown) {
  return async (url: string) => new Response(JSON.stringify({ code: 0, data: url.endsWith('query/sql') ? sqlResult : {} }), {
    headers: { 'Content-Type': 'application/json' },
  })
}

test('discovery distinguishes an empty query from a failed or incomplete query', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = mockApi([]) as typeof fetch
    strictEqual(await findSchema(), undefined)
    globalThis.fetch = mockApi(null) as typeof fetch
    await rejects(findSchema(), /查询结果不完整/)
    globalThis.fetch = mockApi([{ block_id: 'a' }, { block_id: 'b' }]) as typeof fetch
    await rejects(findSchema(), /多个/)
    globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch
    await rejects(findSchema(), /503/)
  } finally { globalThis.fetch = original }
})
