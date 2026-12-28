import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { RUNNER_NO_YT_DLP } from '@shared/all/validators/youtubeTranscript';

import { findYtDlp, saveYoutubeTranscript, transcriptText } from './youtubeTranscript';

// yt-dlp is stood in for: it writes the json3 file the real one would.
const fakeYtDlp = (files: Record<string, unknown>) => {
  const calls: string[][] = [];
  const run = async (_bin: string, args: string[]) => {
    calls.push(args);
    const dir = path.dirname(args[args.indexOf('-o') + 1]);
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(body));
  };
  return { calls, run };
};

const json3 = {
  events: [
    { tStartMs: 0, segs: [{ utf8: 'hello\n' }, { utf8: 'world' }] },
    { tStartMs: 65_000, segs: [{ utf8: '\n' }] },
    { tStartMs: 3_725_000, segs: [{ utf8: 'late' }] }
  ]
};

describe('YouTube transcript on the runner', () => {
  it('formats json3 as timestamped lines, one per caption', () => {
    assert.equal(transcriptText(json3), '0:00 hello world\n1:02:05 late');
  });

  it('fetches with plain yt-dlp (no proxy) and keeps it in an owner-only file, once', async () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ytt-')), 'kept');
    const yt = fakeYtDlp({ 'abcdefghijk.en-orig.json3': { events: [] }, 'abcdefghijk.en.json3': json3 });
    const deps = { dir, ytDlp: () => '/bin/yt-dlp', run: yt.run };

    const saved = await saveYoutubeTranscript('abcdefghijk', deps);
    assert.equal(saved.path, path.join(dir, 'abcdefghijk.txt'));
    assert.equal(
      fs.readFileSync(saved.path, 'utf8'),
      'https://www.youtube.com/watch?v=abcdefghijk\n\n0:00 hello world\n1:02:05 late\n'
    );
    assert.equal(fs.statSync(saved.path).mode & 0o777, 0o600);
    assert.ok(!yt.calls[0].includes('--proxy'));
    assert.ok(!yt.calls[0].some((a) => a.includes('bgutil')));
    // Not `en.*`: that pulls every machine translation and YouTube answers 429.
    assert.equal(yt.calls[0][yt.calls[0].indexOf('--sub-langs') + 1], 'en,en-orig,en-US,en-GB');

    await saveYoutubeTranscript('abcdefghijk', deps);
    assert.equal(yt.calls.length, 1);
  });

  it('refuses without yt-dlp, and without an English track', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytt-'));
    await assert.rejects(saveYoutubeTranscript('abcdefghijk', { dir, ytDlp: () => null }), {
      message: RUNNER_NO_YT_DLP
    });
    await assert.rejects(saveYoutubeTranscript('abcdefghijk', { dir, ytDlp: () => 'yt-dlp', run: fakeYtDlp({}).run }), {
      message: /No English transcript/
    });
  });

  it('finds yt-dlp on PATH or where Homebrew puts it', () => {
    assert.equal(findYtDlp({ PATH: '/a:/b' }, (f) => f === '/b/yt-dlp'), '/b/yt-dlp');
    assert.equal(findYtDlp({ PATH: '' }, (f) => f === '/opt/homebrew/bin/yt-dlp'), '/opt/homebrew/bin/yt-dlp');
    assert.equal(findYtDlp({ PATH: '' }, () => false), null);
  });
});
