import type { Session } from '../../shared/accounts.ts'
import type { WorkspaceChange } from '../../shared/activity.ts'

type Feed = {
  session: Session
  send: (event: 'models' | 'signed-out' | WorkspaceChange) => void
  close: () => void
}

// Each browser receives invalidations only, never a user list, model settings or chat data.
export class AccountEvents {
  private readonly feeds = new Set<Feed>()

  subscribe(session: Session) {
    const encode = new TextEncoder()
    let cleanup: () => void
    const source = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => controller.enqueue(encode.encode(text))
        const feed: Feed = {
          session,
          send: (event) => write(`data: ${event}\n\n`),
          close: () => {
            cleanup()
            controller.close()
          },
        }
        const expire = setTimeout(
          () => {
            feed.send('signed-out')
            feed.close()
          },
          Math.max(0, session.expiresAt - Date.now()),
        ).unref()
        const heartbeat = setInterval(() => write(': ping\n\n'), 30000).unref()
        cleanup = () => {
          clearInterval(heartbeat)
          clearTimeout(expire)
          this.feeds.delete(feed)
        }
        this.feeds.add(feed)
        write(': connected\n\n')
      },
      cancel: () => cleanup(),
    })
    return new Response(source, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no' },
    })
  }

  changed(account: string, resource: WorkspaceChange) {
    for (const feed of this.feeds) if (feed.session.account.id === account) feed.send(resource)
  }
  modelsChanged() {
    for (const feed of this.feeds) feed.send('models')
  }
  revoke(account: string, session?: string) {
    for (const feed of this.feeds) {
      if (feed.session.account.id !== account || (session && feed.session.id !== session)) continue
      feed.send('signed-out')
      feed.close()
    }
  }
  close() {
    for (const feed of this.feeds) feed.close()
  }
}
