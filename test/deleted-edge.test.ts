import { test, after } from 'node:test'
import { strictEqual } from 'node:assert'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const dir=await mkdtemp(join(tmpdir(),'tasktree-edge-'))
after(()=>rm(dir,{recursive:true,force:true}))
await build({entryPoints:['src/av-workspace.ts'],outfile:join(dir,'av.mjs'),bundle:true,platform:'node',format:'esm',logLevel:'silent'})
const {isConfirmedDeletedEdge,isConfirmedOfflineDeletedEdge}=await import(pathToFileURL(join(dir,'av.mjs')).href)

test('only an unchanged relation with a confirmed deleted endpoint can be removed',()=>{
 const deleted=new Set(['old'])
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[[],['target']],deleted),true)
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[[],['new']],deleted),false)
 strictEqual(isConfirmedDeletedEdge(['tree'],['different'],[['old'],['target']],[[],['target']],deleted),false)
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[[],['target']],new Set()),false)
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[['new'],['target']],deleted),false)
})

test('offline cleanup requires known deleted identity and an unchanged other endpoint',()=>{
 const old='20261209000000-abcdefg', target='20261209000001-abcdefg', changed='20261209000002-abcdefg'
 const rows=new Map([['row',target],['new',changed]])
 const deleted=new Set([old])
 strictEqual(isConfirmedOfflineDeletedEdge([{links:[],doc:old},{links:['row'],doc:target}],rows,deleted),true)
 strictEqual(isConfirmedOfflineDeletedEdge([{links:[],doc:''},{links:['row'],doc:target}],rows,deleted),false)
 strictEqual(isConfirmedOfflineDeletedEdge([{links:[],doc:old},{links:['new'],doc:target}],rows,deleted),false)
 strictEqual(isConfirmedOfflineDeletedEdge([{links:[],doc:old},{links:['row'],doc:target}],rows,new Set()),false)
})
