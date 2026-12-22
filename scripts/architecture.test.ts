import { expect, test } from 'bun:test'
import { dirname, join, resolve } from 'node:path'

// 只检查主项目的静态运行时依赖。类型引用和按需加载不参与模块初始化。
const root = resolve(import.meta.dir, '..')
const sources = new Bun.Glob('**/*.{ts,tsx}')
const transpiler = new Bun.Transpiler({ loader: 'ts' })

for (const workspace of ['apps/server', 'apps/web', 'packages/core', 'packages/shared']) {
  test(`${workspace} 不应出现直接双向导入`, async () => {
    const directory = resolve(root, workspace, 'src')
    const files = new Set(
      [...sources.scanSync(directory)].filter((file) => !/(^|[\\/])extensions[\\/]|\.test\.|\.d\.ts$/.test(file)),
    )
    expect(files.size).toBeGreaterThan(0)
    const imports = new Map<string, Set<string>>()
    const cycles: string[] = []
    for (const file of files) {
      const source = await Bun.file(resolve(directory, file)).text()
      const dependencies = new Set<string>()
      for (const { path, kind } of transpiler.scan(source, file.endsWith('.tsx') ? 'tsx' : 'ts').imports) {
        if (kind !== 'import-statement' || !path.startsWith('.')) continue
        const base = join(dirname(file), path)
        const target = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')].find((id) =>
          files.has(id),
        )
        if (target) dependencies.add(target)
      }
      for (const target of dependencies) {
        if (imports.get(target)?.has(file)) cycles.push(`${file} ↔ ${target}`)
      }
      imports.set(file, dependencies)
    }
    expect(cycles).toEqual([])
  })
}
