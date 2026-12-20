import { createHash } from 'node:crypto'

// Hash the stored JS string exactly, including CRLF and unpaired code units.
// This checks accidental corruption. A checksum stored alongside the data
// cannot authenticate the writer, so restoration also checks session history.
export function textDigest(text) {
  return createHash('sha256').update(text, 'utf16le').digest('hex')
}

export function archiveStatus(record, id, owner) {
  if (!record || typeof record.text !== 'string' || record.id !== id || String(record.sessionId) !== String(owner)) return 'invalid'
  if (!Object.hasOwn(record, 'textSha256')) return 'legacy'
  return record.textSha256 === textDigest(record.text) ? 'verified' : 'invalid'
}
