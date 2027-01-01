import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { RunStep } from './embedderInstall';
import {
  installTranscriber,
  removeTranscriber,
  transcriberInstalled,
  transcriberPaths
} from './transcriberInstall';

// The transcriber's install with the commands faked: what runs, in what
// order, and that nothing is downloaded where it cannot run.

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'runner-transcriber-'));

/** Plays uv and the model download. */
function fakeRun(log: string[], loaded = true): RunStep {
  return async (bin, args) => {
    log.push([path.basename(bin), ...args.map((a) => (a.includes('/') ? path.basename(a) : a))].join(' '));
    if (args[0] === 'venv') {
      const venv = args.at(-1) ?? '';
      fs.mkdirSync(path.join(venv, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(venv, 'bin', 'python'), '');
    }
    const loading = args[1] === 'load';
    return { code: 0, signal: null, output: loading && loaded ? 'loaded\n' : '' };
  };
}

describe('the Vault transcriber’s install', () => {
  it('builds a venv with uv, installs whisper, fetches the model, and is then installed', async () => {
    const runnerDir = tmp();
    const paths = transcriberPaths(runnerDir);
    const log: string[] = [];
    assert.equal(transcriberInstalled(paths), false);
    await installTranscriber(
      { run: fakeRun(log), runnerDir, uv: '/opt/homebrew/bin/uv', platform: 'darwin', arch: 'arm64' },
      () => {}
    );
    assert.deepEqual(log, [
      'uv venv --python 3.12 --managed-python --clear venv',
      'uv pip install --python python -r requirements.txt',
      'python transcribe.py load model'
    ]);
    assert.equal(transcriberInstalled(paths), true);
    // The script that hears is the one this runner ships.
    assert.ok(fs.readFileSync(paths.script, 'utf-8').includes('faster_whisper'));
    assert.equal(fs.existsSync(path.join(paths.root, '.build')), false);
    removeTranscriber(runnerDir);
    assert.equal(transcriberInstalled(paths), false);
  });

  it('stops before any download with no uv, on a machine it cannot run on, or when the model does not load', async () => {
    const log: string[] = [];
    const base = { run: fakeRun(log), runnerDir: tmp(), platform: 'darwin' as const, arch: 'arm64' };
    await assert.rejects(installTranscriber({ ...base, uv: null }, () => {}), /brew install uv/);
    await assert.rejects(
      installTranscriber({ ...base, uv: '/usr/bin/uv', platform: 'darwin', arch: 'x64' }, () => {}),
      /Apple silicon, or Linux/
    );
    assert.deepEqual(log, []);
    const runnerDir = tmp();
    await assert.rejects(
      installTranscriber({ ...base, runnerDir, run: fakeRun(log, false), uv: '/usr/bin/uv' }, () => {}),
      /did not load/
    );
    assert.equal(transcriberInstalled(transcriberPaths(runnerDir)), false);
  });
});
