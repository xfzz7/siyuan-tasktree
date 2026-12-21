import { accessSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const assets = ['plugin.json', 'README.md', 'README_en_US.md', 'icon.png', 'preview.jpg']
if (existsSync(root + 'LICENSE')) assets.push('LICENSE')
mkdirSync(dist + 'docs', { recursive: true })
assets.push('docs/v1.2-decision-matrix.md', 'docs/native-v3.md')
for (const file of assets) copyFileSync(root + file, dist + file)
copyFileSync(root + 'node_modules/elkjs/LICENSE.md', dist + 'LICENSE-elkjs.md')
const licenses = [
  'vue/LICENSE',
  '@vue-flow/core/LICENSE',
  // Vue Flow includes VueUse and D3 code in its distributed module.
  '@vueuse/core/LICENSE',
  '@vueuse/shared/LICENSE',
  '@vueuse/core/node_modules/vue-demi/LICENSE',
  'd3-color/LICENSE',
  'd3-dispatch/LICENSE',
  'd3-drag/LICENSE',
  'd3-ease/LICENSE',
  'd3-interpolate/LICENSE',
  'd3-selection/LICENSE',
  'd3-timer/LICENSE',
  'd3-transition/LICENSE',
  'd3-zoom/LICENSE',
]
const notices = licenses.map(file => {
  const name = file.slice(0, file.lastIndexOf('/')).split('/node_modules/').at(-1)
  return name + '\n\n' + readFileSync(root + 'node_modules/' + file, 'utf8').trim()
})
writeFileSync(dist + 'THIRD-PARTY-NOTICES.txt', notices.join('\n\n') + '\n')
const files = [...assets, 'index.js', 'index.css', 'LICENSE-elkjs.md', 'THIRD-PARTY-NOTICES.txt']
for (const file of files) accessSync(dist + file)
rmSync(root + 'package.zip', { force: true })
execFileSync('zip', ['-q', root + 'package.zip', ...files], { cwd: dist })
