import { readFileSync } from 'node:fs'

let source: string | undefined
export function sdkSource() {
  if (!source) {
    const code = readFileSync(new URL('../../../web/dist/panel.js', import.meta.url), 'utf8')
    source = `;(() => {'use strict';\n${code}\n})()`
  }
  return source
}
