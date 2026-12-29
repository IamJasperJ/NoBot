import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localVault } from '../src/providers/credentials.ts'
import { setDataDirectory } from '../src/storage/database.ts'

// Isolate each test process before importing the app to keep local chats and credentials untouched.
const directory = mkdtempSync(join(tmpdir(), 'nobot-test-'))
setDataDirectory(directory)
// Windows 要求清理目录前关闭数据库句柄，并等待最后一笔凭据写入完成。
process.once('beforeExit', () => localVault.close())
process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
