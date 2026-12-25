import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolate each test process before importing the app to keep local chats and credentials untouched.
const directory = mkdtempSync(join(tmpdir(), 'nobot-test-'))
process.env.NOBOT_DATA_DIR = directory
delete process.env.NOBOT_MODEL
for (const provider of ['OPENAI', 'ANTHROPIC', 'GEMINI', 'DEEPSEEK', 'COMPATIBLE']) {
  delete process.env[`${provider}_API_KEY`]
  delete process.env[`${provider}_BASE_URL`]
}
process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
