import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setDataDirectory } from '../src/storage/database.ts'

// Isolate each test process before importing the app to keep local chats and credentials untouched.
const directory = mkdtempSync(join(tmpdir(), 'nobot-test-'))
setDataDirectory(directory)
process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
