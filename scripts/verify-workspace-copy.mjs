// Offline, read-only comparison. Never emit paths, contents or a manifest.
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, sep } from 'node:path'

async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

let count = 0
async function compare(source, copy) {
  const a = await lstat(source, { bigint: true })
  const b = await lstat(copy, { bigint: true })
  if (a.dev === b.dev && a.ino === b.ino) throw Error()
  if (a.isDirectory() && b.isDirectory()) {
    const names = await readdir(source)
    const other = new Set(await readdir(copy))
    if (names.length !== other.size) throw Error()
    for (const name of names) {
      if (!other.has(name)) throw Error()
      await compare(join(source, name), join(copy, name))
    }
    return
  }
  if (!a.isFile() || !b.isFile() || a.size !== b.size || await digest(source) !== await digest(copy)) throw Error()
  count++
}

try {
  const roots = process.argv.slice(2)
  if (roots.length !== 2) throw Error()
  const [source, copy] = await Promise.all(roots.map(root => realpath(root)))
  if (source.startsWith(copy + sep) || copy.startsWith(source + sep)) throw Error()
  await compare(join(source, 'data'), join(copy, 'data'))
  if (!count) throw Error()
  console.log('data 目录文件名和 SHA-256 一致，已核对文件数', count)
} catch {
  console.error('核验失败。请关闭思源，提供原工作空间和独立备份的根目录，检查文件完整性、权限及链接。')
  process.exitCode = 1
}
