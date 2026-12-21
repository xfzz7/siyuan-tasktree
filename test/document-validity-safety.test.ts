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

test('readDocuments recovers SQL-capped batches, refusing unexpected rows', async t => {
  const { readDocuments } = await import(pathToFileURL(join(dir, 'siyuan.mjs')).href)
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  const pages = [['a'], ['b'], [], ['a'], ['a']]
  globalThis.fetch = async () => Response.json({ code: 0, data: pages.shift()!.map(id => ({id, path:'/'+id+'.sy'})) })
  assert.deepEqual((await readDocuments(['a','b','c'])).map((doc: { id: string }) => doc.id), ['a','b'])
  await assert.rejects(readDocuments(['a','b']), /重复/)
})

test('a stuck descendant cursor fails closed rather than spinning forever', async t => {
  const { readTreeDocuments } = await import(pathToFileURL(join(dir, 'siyuan.mjs')).href)
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  let count = 0
  globalThis.fetch = async () => {
    if (++count > 3) throw Error('cursor was not checked')
    return Response.json({ code: 0, data: [{ id:'a', path:'/a.sy', box:'book' }] })
  }
  await assert.rejects(readTreeDocuments(['a']), /分页/)
})

test('strict validation distinguishes a failed kernel query from an unindexed document', async t => {
  const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous})
  globalThis.fetch=async url=>String(url).endsWith('query/sql')?Response.json({code:0,data:[{count:2,ids:'A'}]})
    :Response.json({code:0,data:{notebooks:[]}})
  await assert.rejects(documentValidity(['A'],true),/不完整/)
  assert.equal((await documentValidity(['A'])).get('A'),'unknown')
})
