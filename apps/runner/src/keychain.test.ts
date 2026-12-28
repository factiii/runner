import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { AI_KEYCHAIN, macKeychain, macReadArgs, macWriteInput } from './keychain';

describe('macOS keychain in the AI account', () => {
  it('names the AI account keychain when it exists, else the default', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-'));
    assert.equal(macKeychain(home), null);
    const file = path.join(home, 'Library', 'Keychains', AI_KEYCHAIN);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    assert.equal(macKeychain(home), file);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('reads and writes that keychain by path', () => {
    const kc = '/Users/ai/Library/Keychains/factiii-ai.keychain-db';
    assert.equal(macReadArgs(kc).at(-1), kc);
    assert.equal(macReadArgs(null).at(-1), '-w');
    const key = Buffer.alloc(32, 1);
    assert.match(macWriteInput(key, kc), / -U \/Users\/ai\/Library\/Keychains\/factiii-ai\.keychain-db\n$/);
    assert.match(macWriteInput(key, null), / -U\n$/);
  });
});
