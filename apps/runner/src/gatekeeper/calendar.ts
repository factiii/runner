import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

// Apple Calendar for the gatekeeper: `calfree` (native/calfree.m), built
// here with clang on first use like the simulator helpers, ad hoc signed
// with its Info.plist (the Calendar usage text). It prints busy times only.
// Never asks for access on an AI's call: `request` is the person's step
// (`factiii-runner gatekeeper calendar-allow`), since it shows a dialog.

const run = promisify(execFile);
const NOT_ALLOWED_EXIT = 3;

export const CALENDAR_NOT_ALLOWED =
  "Calendar access is not allowed for Factiii's gatekeeper yet. The owner turns it on: factiii-runner gatekeeper calendar-allow (macOS asks once).";

export type Calfree = {
  status: () => Promise<string>;
  request: () => Promise<string>;
  /** Busy spans as calfree prints them: [[startSec, endSec], ...]. */
  busy: (from: number, to: number) => Promise<unknown>;
};

/** Compile calfree into `binDir` when missing or older than its source. */
export async function buildCalfree(nativeDir: string, binDir: string): Promise<string> {
  const source = path.join(nativeDir, 'calfree.m');
  const plist = path.join(nativeDir, 'calfree.plist');
  const binary = path.join(binDir, 'calfree');
  const mtime = (f: string) => fs.statSync(f).mtimeMs;
  if (fs.existsSync(binary) && mtime(binary) >= mtime(source) && mtime(binary) >= mtime(plist)) return binary;
  fs.mkdirSync(binDir, { recursive: true });
  await run('clang', ['-fobjc-arc', '-framework', 'Foundation', '-framework', 'EventKit', '-sectcreate', '__TEXT', '__info_plist', plist, '-o', binary, source]);
  // Signed again so the signature binds the Info.plist (TCC reads it).
  await run('codesign', ['-s', '-', '-f', binary]);
  return binary;
}

export function calfree(binary: () => Promise<string>): Calfree {
  const call = async (args: string[]): Promise<string> => {
    try {
      return (await run(await binary(), args, { timeout: 330_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
    } catch (err) {
      if ((err as { code?: unknown }).code === NOT_ALLOWED_EXIT) throw new Error(CALENDAR_NOT_ALLOWED);
      throw err;
    }
  };
  return {
    status: () => call(['status']),
    request: () => call(['request']),
    busy: async (from, to) => JSON.parse(await call(['busy', String(Math.floor(from / 1000)), String(Math.ceil(to / 1000))])) as unknown
  };
}
