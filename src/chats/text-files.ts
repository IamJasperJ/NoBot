import type { FileSummary, TextFile } from '../../shared/text-files.ts'

// Decode bodies only for a selected history window. Timeline pages transfer names and sizes.
export const fileColumn = `CASE WHEN m.role='user' AND m.excluded=0 THEN
  (SELECT json_extract(x.data,'$.nobot_files') FROM message_metadata x WHERE x.message_id=m.id) END AS text_files`
export const fileSummaryColumn = `CASE WHEN m.role='user' THEN
  (SELECT json_group_array(json_object('name',f.value->>'name','excluded',f.value->>'excluded',
      'bytes',length(CAST(f.value->>'text' AS BLOB))) ORDER BY f.key)
   FROM message_metadata x CROSS JOIN json_each(x.data,'$.nobot_files') f WHERE x.message_id=m.id) END AS file_info`
export function fileSummaries(value: unknown): { files?: FileSummary[] } {
  if (typeof value !== 'string' || value === '[]') return {}
  const files: FileSummary[] = JSON.parse(value)
  for (const file of files) file.excluded = !!file.excluded
  return { files }
}

// Follow appendFileContent after message regex and before token measurement.
// Files are literal user data, never macro templates or commands.
export function withFiles(text: string, files?: TextFile[]) {
  return files
    ? files
        .filter((file) => !file.excluded)
        .map((file) => file.text)
        .concat(text)
        .join('\n\n')
    : text
}
