// Apart from oneDrive.ts so the database process (db.ts) loads no network code.

/** The runner's own table beside the generated ones (db.ts `migrate`): what
 *  Upload has no column for. A file added here has it in its object's
 *  sidecar; a OneDrive file has no object. */
export const ONEDRIVE_MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: 'runner_0001_onedrive_items',
    sql: `CREATE TABLE "RunnerOneDriveItem" (
  "uploadId" TEXT NOT NULL PRIMARY KEY REFERENCES "Upload"("id") ON DELETE CASCADE,
  "size" BIGINT NOT NULL,
  "contentType" TEXT NOT NULL
);`
  }
];
