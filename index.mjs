import { run } from './src/main.mjs'

run(process.env).then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    console.log(`::error::Unexpected failure: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  },
)
