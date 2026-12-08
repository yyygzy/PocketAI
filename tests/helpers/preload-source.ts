import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
export const PRELOAD_INDEX = 'src/preload/index.ts'
export const PRELOAD_API_DIR = 'src/preload/api'

/** preload 拆分后的源码视图：index.ts 加所有领域模块，供历史源码级闸门统一读取。 */
export function preloadSourceFiles(): string[] {
  const files = fs
    .readdirSync(path.join(ROOT, PRELOAD_API_DIR), { withFileTypes: true })
    .filter((e) => e.isFile() && /\.ts$/.test(e.name))
    .map((e) => `${PRELOAD_API_DIR}/${e.name}`)
    .sort()
  return [PRELOAD_INDEX, ...files]
}

export function readPreloadSource(): string {
  return preloadSourceFiles()
    .map((rel) => `// ===== ${rel} =====\n${fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')}`)
    .join('\n\n')
}
