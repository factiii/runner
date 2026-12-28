import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { fillDefaults, listSessionSlugs } from './agent-adapter';

// Every read and save of a board's settings goes through fillDefaults, so a
// field it leaves out is lost on the next save (.specs/multi-repo-boards.md).
describe('fillDefaults', () => {
  it('keeps the extra repos', () => {
    const repos = [{ id: 'docs', repoUrl: 'https://github.com/acme/docs.git', mainBranch: 'main' }];
    assert.deepEqual(fillDefaults({ repoUrl: 'https://github.com/acme/app.git', repos }).repos, repos);
    assert.equal('repos' in fillDefaults({}), false);
  });
});

// A Chat-only board has no settings file, only its session records: the
// daemon reattaches it at startup from these.
describe('listSessionSlugs', () => {
  it('lists the board folders that hold a session record', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-sessions-'));
    const cards = (slug: string) => path.join(dir, slug, 'state', 'store', 'card');
    fs.mkdirSync(cards('chat-only'), { recursive: true });
    fs.writeFileSync(path.join(cards('chat-only'), 'bare-x.json'), '{}');
    fs.mkdirSync(cards('empty'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tmux-plugins'));
    assert.deepEqual(listSessionSlugs(dir), ['chat-only']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
