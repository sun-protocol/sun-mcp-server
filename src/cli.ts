#!/usr/bin/env node

import { runCli } from './server'
import { sanitizeErrorText } from './utils/logging'

export async function main(): Promise<void> {
  await runCli()
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(
      'Error starting server:',
      sanitizeErrorText(error instanceof Error ? error.message : String(error)),
    )
    process.exit(1)
  })
}
