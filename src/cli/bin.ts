#!/usr/bin/env node
// Bundled into bin/longrun by `npm run build`, so it runs on any Node 18 or later: some systems ship
// a Node that cannot read TypeScript.
import { main } from './main'

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`longrun: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
