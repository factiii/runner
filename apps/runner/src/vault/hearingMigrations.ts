// Apart from hearing.ts so the database process (db.ts) loads only the SQL.

/** The runner's own table beside the generated ones (db.ts `migrate`): the
 *  files this runner has heard, so one is heard once, words or none. */
export const HEARING_MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: 'runner_0001_heard_uploads',
    sql: `CREATE TABLE "RunnerHeardUpload" (
  "uploadId" TEXT NOT NULL PRIMARY KEY REFERENCES "Upload"("id") ON DELETE CASCADE,
  "heardAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);`
  },
  // A heard file's timed lines, for captions (.specs/runner-vault.md
  // "Speech"): beside its words, replaced with them. `timed` marks a file
  // heard since timings were kept; one heard before is heard again when its
  // timings are first asked for (hearing.ts `cues`).
  {
    id: 'runner_0002_heard_cues',
    sql: `CREATE TABLE "RunnerHeardCue" (
  "uploadId" TEXT NOT NULL REFERENCES "Upload"("id") ON DELETE CASCADE,
  "seq" INTEGER NOT NULL,
  "startMs" INTEGER NOT NULL,
  "endMs" INTEGER NOT NULL,
  "text" TEXT NOT NULL,
  PRIMARY KEY ("uploadId", "seq")
);
ALTER TABLE "RunnerHeardUpload" ADD COLUMN "timed" BOOLEAN NOT NULL DEFAULT false;`
  },
  // The times the transcriber failed on a file (a timeout, a crash): past a
  // few it is skipped, so it never holds up the files after it (hearing.ts
  // `HEAR_TRIES`). A file changed is a new upload, with no row here.
  {
    id: 'runner_0202_hearing_failures',
    sql: `CREATE TABLE "RunnerHearingFailure" (
  "uploadId" TEXT NOT NULL PRIMARY KEY REFERENCES "Upload"("id") ON DELETE CASCADE,
  "tries" INTEGER NOT NULL,
  "error" TEXT NOT NULL,
  "failedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);`
  }
];
