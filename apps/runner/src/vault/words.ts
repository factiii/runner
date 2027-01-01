import type { TranscriptSegment } from '@shared/all/domains/mediaTranscript';

import type { VaultDb } from './db';

// A file's words: the rows after its path, for a file the ingest does not
// open (a video, an audio file). The one way they are stored, whoever heard
// them: the device that added the file (`vaultTranscript`, a recording's
// save) or this runner's own transcriber (hearing.ts). With them, when the
// hearer timed them, the file's timed lines (`RunnerHeardCue`), which a
// video's captions are drawn from: written in the same batch, so the words
// and their timings are never apart.

export type FileWords = { text: string; page: number | null }[];

/** The words as the file's rows after its path, and the file marked as
 *  heard. Nothing with no words. `replace` drops the rows it had first
 *  (their vectors go with them). */
export function wordRows(id: string, words: FileWords, replace = false) {
  if (words.length === 0) return [];
  return [
    ...(replace
      ? [
          {
            sql: `DELETE FROM "PostContent" pc USING "_postUploads" pu
                   WHERE pu."A" = pc."postId" AND pu."B" = $1 AND pc."seq" > 1`,
            params: [id] as unknown[]
          }
        ]
      : []),
    {
      sql: `INSERT INTO "PostContent" ("postId", "seq", "text", "page")
            SELECT pu."A", t.seq, t.text, t.page
              FROM "_postUploads" pu,
                   unnest($2::int[], $3::text[], $4::int[]) AS t(seq, text, page)
             WHERE pu."B" = $1`,
      params: [id, words.map((_, i) => i + 2), words.map((w) => w.text), words.map((w) => w.page)] as unknown[]
    },
    {
      sql: `UPDATE "Upload" SET "transcriptSource" = 'SPEECH' WHERE "id" = $1`,
      params: [id] as unknown[]
    }
  ];
}

const MS = 1000;

/** A file's timed lines, in place of any it had. */
export function cueRows(id: string, cues: TranscriptSegment[]) {
  const timed = cues.filter((cue) => cue.text.trim());
  return [
    { sql: `DELETE FROM "RunnerHeardCue" WHERE "uploadId" = $1`, params: [id] as unknown[] },
    ...(timed.length
      ? [
          {
            sql: `INSERT INTO "RunnerHeardCue" ("uploadId", "seq", "startMs", "endMs", "text")
                  SELECT $1, t.seq, t.s, t.e, t.text
                    FROM unnest($2::int[], $3::int[], $4::int[], $5::text[]) AS t(seq, s, e, text)`,
            params: [
              id,
              timed.map((_, i) => i),
              timed.map((cue) => Math.round(cue.startSec * MS)),
              timed.map((cue) => Math.round(cue.endSec * MS)),
              timed.map((cue) => cue.text.trim())
            ] as unknown[]
          }
        ]
      : [])
  ];
}

/** Words for a file already stored: written, and the file set to be read
 *  again, since the ingest may have embedded it before its words. With
 *  `cues`, its timed lines in the same batch (none: the ones it had go).
 *  The caller kicks the ingest. */
export async function storeWords(
  db: VaultDb,
  uploadId: string,
  words: FileWords,
  replace = false,
  cues?: TranscriptSegment[]
): Promise<void> {
  if (words.length === 0 && !cues) return;
  await db.batch([
    ...wordRows(uploadId, words, replace),
    ...(cues ? cueRows(uploadId, cues) : []),
    ...(words.length ? [{ sql: `UPDATE "Upload" SET "ingestStatus" = 'PENDING' WHERE "id" = $1`, params: [uploadId] }] : [])
  ]);
}
