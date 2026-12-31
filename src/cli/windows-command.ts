import { existsSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'

const scripts: Record<string, string[]> = {
  npm: ['npm/bin/npm-cli.js'],
  npx: ['npm/bin/npx-cli.js'],
  pnpm: ['pnpm/bin/pnpm.cjs', 'corepack/dist/pnpm.js'],
  yarn: ['yarn/bin/yarn.js', 'corepack/dist/yarn.js'],
  corepack: ['corepack/dist/corepack.js']
}

/** Run standard Node package-manager shims without parsing job arguments again in cmd.exe. */
export function windowsCommand(program: string, args: string[]): [string, ...string[]] {
  if (process.platform !== 'win32') return [program, ...args]
  const leaf = basename(program)
  const name = leaf.replace(/\.cmd$/i, '').toLowerCase()
  const entries = Object.hasOwn(scripts, name) && scripts[name]
  if (!entries || (leaf !== program && !isAbsolute(program))) return [program, ...args]

  const directories = isAbsolute(program) ? [dirname(program)] : (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const directory of directories) {
    if (!leaf.toLowerCase().endsWith('.cmd') && existsSync(join(directory, `${name}.exe`))) return [join(directory, `${name}.exe`), ...args]
    if (!existsSync(join(directory, `${name}.cmd`))) continue
    for (const entry of entries) {
      const cli = join(directory, 'node_modules', entry)
      if (existsSync(cli)) {
        const node = join(directory, 'node.exe')
        return [existsSync(node) ? node : process.execPath, cli, ...args]
      }
    }
    break
  }
  return [program, ...args]
}
