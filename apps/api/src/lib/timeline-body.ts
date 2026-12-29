/**
 * Timeline entries whose body is never shown, whoever reads them. The contact timeline is read by
 * every member of a workspace, and Otto builds briefs and digests from it, so an entry that points
 * to a record with its own access rules must not carry that record's text. KNOQRA Cloud's "Call
 * transcript" entry (ref type `call_transcript`) opens a transcript only the call's own member,
 * owners and admins may read; entries written before it stopped quoting the transcript still hold
 * the first lines, and the app role cannot rewrite timeline rows, so the body is dropped on read.
 */
export const HIDDEN_BODY_REF_TYPES: ReadonlySet<string> = new Set(['call_transcript']);

/** The body a reader may see: null for an entry whose body is never shown. */
export function visibleTimelineBody(row: {
  refType: string | null;
  body: string | null;
}): string | null {
  return row.refType !== null && HIDDEN_BODY_REF_TYPES.has(row.refType) ? null : row.body;
}
