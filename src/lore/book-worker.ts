import { DatabaseSync } from 'node:sqlite'
import { parentPort } from 'node:worker_threads'
import { type BookDownload, BookLibrary } from './books.ts'
import { LoreStore } from './store.ts'

// 每个任务独占其账号的只读快照。在线程内完成 JSON 编码，主线程只接收可转移的字节。
parentPort!.on('message', ({ file, world, id, chat, format }: BookDownload) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('BEGIN')
    const books = new BookLibrary(db, new LoreStore(db))
    const bytes = new TextEncoder().encode(books.serialize(world, id, chat, format))
    parentPort!.postMessage(bytes.buffer, [bytes.buffer])
  } finally {
    db.close()
  }
})
