import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readinessSet } from './serverReadinessIo';

describe('readinessSet', () => {
  it('runs a user toggle’s command, no shell', async () => {
    const calls: string[][] = [];
    const run = async (bin: string, args: string[]) => {
      calls.push([bin, ...args]);
      return { code: 0, output: '' };
    };
    assert.deepEqual(await readinessSet(run, 'tailscale', false), {
      ok: true,
      message: 'Done.'
    });
    assert.deepEqual(calls, [
      ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'down']
    ]);
  });

  it('refuses anything behind the admin prompt or in System Settings', async () => {
    const run = async () => assert.fail('nothing runs');
    for (const id of ['sleep', 'screensharing', 'filevault', 'nope']) {
      await assert.rejects(readinessSet(run, id, true), /desktop app/);
    }
  });
});
