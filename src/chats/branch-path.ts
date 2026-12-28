// Walk parent_id from the leaf to the root. Parents have smaller IDs, so sorting by ID restores chat order.
// Callers use CROSS JOIN to keep path in the outer loop so SQLite computes it only once.
export const ancestors = (limit = -1) => `
  WITH RECURSIVE path(id) AS (
    SELECT $leaf FROM chats WHERE id = $chat AND world_id = $world AND $leaf IS NOT NULL
    UNION ALL
    SELECT m.parent_id FROM messages m JOIN path ON m.id = path.id
    WHERE m.chat_id = $chat AND m.parent_id IS NOT NULL
    LIMIT ${Number.isSafeInteger(limit) ? limit : -1}
  )
`
// Jump from each segment end to the parent of its first message to avoid visiting every intermediate node.
// Use segments for range queries. Pagination uses ancestors with a row limit.
export const segmentPaths = (roots: string, limit = -1) => `
  WITH RECURSIVE selected(owner_id,first_id,last_id) AS MATERIALIZED (
    SELECT m.chat_id,(SELECT max(first_id) FROM story_segments WHERE chat_id=m.chat_id AND first_id<=m.id),m.id
      FROM messages m JOIN chats c ON c.id=m.chat_id
      WHERE c.world_id=$world AND ${roots}
    UNION ALL
    SELECT m.chat_id,(SELECT max(first_id) FROM story_segments WHERE chat_id=m.chat_id AND first_id<=m.parent_id),m.parent_id
      FROM selected s CROSS JOIN messages m ON m.id=s.first_id
      WHERE m.chat_id=s.owner_id AND m.parent_id IS NOT NULL
    LIMIT ${Number.isSafeInteger(limit) ? limit : -1}
  )
`

export const selectedSegments = (limit = -1) => segmentPaths('m.chat_id=$chat AND m.id=$leaf', limit)
export const segments = selectedSegments()
