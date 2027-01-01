import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanTranscriptText, MEDIA_EXTENSIONS, type TranscriptSegment } from '@shared/all/domains/mediaTranscript';
import type { VaultObjectStore } from '@shared/all/domains/vaultStore';
import { chunkPages } from '@shared/all/helpers/postContent';

import type { VaultDb } from './db';
import { type Heard, type Transcriber, UnhearableError } from './transcriber';
import { storeWords } from './words';

// The store's own hearing (.specs/runner-vault.md "Speech"): every video and
// audio file here is heard once by this machine's transcriber, whatever
// route it came by, and its words stored as a device's are (words.ts). A
// file a device already heard is heard again: the runner hears the whole
// file, a browser its first ten minutes. Nothing leaves the machine. The
// pieces it was heard in are kept with their times (words.ts `cueRows`): a
// video's captions are drawn from them (`cues`).

/** What the transcriber opens: what a device hears, and the containers no
 *  browser decodes. */
const HEARD_NAME = `\\.(${[...MEDIA_EXTENSIONS, 'mkv', 'avi'].join('|')})$`;
/** A file leaves the store a range at a time, never whole in memory. */
const READ_BYTES = 8 * 1024 * 1024;
const MS = 1000;
/** The times the transcriber may fail on one file (a timeout, a crash)
 *  before the file is skipped. */
const HEAR_TRIES = 3;
/** A skipped file whose captions are asked for this long after it last
 *  failed is tried again. Sooner, the answer is `none`, so a caller that
 *  asks until it is heard stops. */
const HEAR_RETRY_MS = 60 * 60 * MS;

/** The transcriber failed on a file while it is still ready: counted
 *  against the file (`HEAR_TRIES`), and the run goes on to the next. */
class HearingFailed extends Error {}

type Waiting = { id: string; key: string; name: string | null };

export class VaultHearing {
  private run: Promise<void> | null = null;
  /** Kicked while a run was going: look again when it ends. */
  private again = false;

  constructor(
    private readonly db: VaultDb,
    private readonly store: VaultObjectStore,
    private readonly transcriber: Transcriber,
    /** Words were stored: the ingest embeds them. */
    private readonly onWords: () => void
  ) {}

  /** Hear what has not been heard, in the background. One run at a time. */
  kick(): void {
    if (this.transcriber.state() !== 'ready') return;
    if (this.run) {
      this.again = true;
      return;
    }
    this.run = this.drain()
      // A locked Vault, a transcriber that broke: the rest waits for the next kick.
      .catch((err: unknown) => console.error(`[vault] hearing stopped: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.run = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Resolves when the current run (if any) has ended. For the tests. */
  async settled(): Promise<void> {
    while (this.run) await this.run;
  }

  private async drain(): Promise<void> {
    for (;;) {
      // A synced OneDrive file's bytes are at Microsoft: not heard.
      // One the transcriber failed on waits behind the ones never tried, and
      // past `HEAR_TRIES` is skipped.
      const [file] = await this.db.query<Waiting>(
        `SELECT u."id", u."key", u."name" FROM "Upload" u
           LEFT JOIN "RunnerHearingFailure" f ON f."uploadId" = u."id"
          WHERE lower(coalesce(u."name", u."key")) ~ $1 AND u."uploadSource" = 'S3'
            AND NOT EXISTS (SELECT 1 FROM "RunnerHeardUpload" h WHERE h."uploadId" = u."id")
            AND coalesce(f."tries", 0) < $2
          ORDER BY coalesce(f."tries", 0), u."createdAt", u."id" LIMIT 1`,
        [HEARD_NAME, HEAR_TRIES]
      );
      if (!file) return;
      let heard: Heard = { text: '', cues: [] };
      try {
        heard = await this.hear(file);
      } catch (err) {
        if (err instanceof HearingFailed) {
          console.error(`[vault] hearing failed on ${file.name ?? file.key}: ${err.message}`);
          await this.db.query(
            `INSERT INTO "RunnerHearingFailure" ("uploadId", "tries", "error") VALUES ($1, 1, $2)
             ON CONFLICT ("uploadId") DO UPDATE
               SET "tries" = "RunnerHearingFailure"."tries" + 1, "error" = EXCLUDED."error", "failedAt" = CURRENT_TIMESTAMP`,
            [file.id, err.message]
          );
          continue;
        }
        // Only the file's own fault marks it heard; anything else ends the run.
        if (!(err instanceof UnhearableError)) throw err;
      }
      const text = cleanTranscriptText(heard.text);
      await storeWords(this.db, file.id, chunkPages([{ text }]), true, text ? heard.cues : undefined);
      await this.db.query(
        `INSERT INTO "RunnerHeardUpload" ("uploadId", "timed") VALUES ($1, true)
         ON CONFLICT ("uploadId") DO UPDATE SET "timed" = true`,
        [file.id]
      );
      if (text) this.onWords();
    }
  }

  /**
   * A file's timed lines, for captions. `ready`: what was heard, with its
   * times (none when nothing is said). `hearing`: this machine has not
   * heard it yet, or heard it before timings were kept: it is heard (again)
   * in the background, and the caller asks later. `none`: nothing timed is
   * here and the transcripts part is not on this runner. Never waits.
   */
  async cues(uploadId: string): Promise<{ state: 'ready' | 'hearing' | 'none'; cues: TranscriptSegment[] }> {
    const rows = await this.db.query<{ startMs: number; endMs: number; text: string }>(
      `SELECT "startMs", "endMs", "text" FROM "RunnerHeardCue" WHERE "uploadId" = $1 ORDER BY "seq"`,
      [uploadId]
    );
    const cues = rows.map((row) => ({ startSec: row.startMs / MS, endSec: row.endMs / MS, text: row.text }));
    if (cues.length) return { state: 'ready', cues };
    const [heard] = await this.db.query<{ timed: boolean }>(`SELECT "timed" FROM "RunnerHeardUpload" WHERE "uploadId" = $1`, [uploadId]);
    if (heard?.timed) return { state: 'ready', cues };
    if (this.transcriber.state() !== 'ready') return { state: 'none', cues };
    // Skipped after the transcriber failed on it (`HEAR_TRIES`): not heard
    // now; asked for again after a while, it is tried again.
    const [skipped] = await this.db.query<{ old: boolean }>(
      `SELECT ("failedAt" < CURRENT_TIMESTAMP - $2 * INTERVAL '1 millisecond') AS "old"
         FROM "RunnerHearingFailure" WHERE "uploadId" = $1 AND "tries" >= $3`,
      [uploadId, HEAR_RETRY_MS, HEAR_TRIES]
    );
    if (skipped && !skipped.old) return { state: 'none', cues };
    if (skipped) await this.db.query(`DELETE FROM "RunnerHearingFailure" WHERE "uploadId" = $1`, [uploadId]);
    if (heard) await this.db.query(`DELETE FROM "RunnerHeardUpload" WHERE "uploadId" = $1`, [uploadId]);
    this.kick();
    return { state: 'hearing', cues };
  }

  /** The file in the clear in a private folder while it is heard (a Vault
   *  file's honest limit, as a recording's trim: mode 0700, then removed). */
  private async hear(file: Waiting): Promise<Heard> {
    const head = await this.store.head(file.key);
    if (!head) throw new UnhearableError('the file is missing from this machine');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factiii-hearing-'));
    try {
      fs.chmodSync(dir, 0o700);
      const clear = path.join(dir, `media${path.extname(file.name ?? file.key)}`);
      const fd = fs.openSync(clear, 'w', 0o600);
      try {
        for (let offset = 0; offset < head.size; offset += READ_BYTES) {
          fs.writeSync(fd, await this.store.getRange(file.key, offset, Math.min(READ_BYTES, head.size - offset)));
        }
      } finally {
        fs.closeSync(fd);
      }
      try {
        return await this.transcriber.hear(clear);
      } catch (err) {
        // The transcriber itself gone (the part removed) is no fault of the file.
        if (err instanceof UnhearableError || this.transcriber.state() !== 'ready') throw err;
        throw new HearingFailed(err instanceof Error ? err.message : String(err));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
