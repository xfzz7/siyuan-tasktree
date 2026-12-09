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
const {isConfirmedDeletedEdge}=await import(pathToFileURL(join(dir,'av.mjs')).href)

test('only an unchanged relation with a confirmed deleted endpoint can be removed',()=>{
 const deleted=new Set(['old'])
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[[],['target']],deleted),true)
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[[],['new']],deleted),false)
 strictEqual(isConfirmedDeletedEdge(['tree'],['different'],[['old'],['target']],[[],['target']],deleted),false)
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[[],['target']],new Set()),false)
 strictEqual(isConfirmedDeletedEdge(['tree'],['tree'],[['old'],['target']],[['new'],['target']],deleted),false)
})
