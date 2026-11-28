import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import type {
  RunnerAskState,
  RunnerVaultFile
} from '@shared/all/domains/electron';
import {
  RELAY_VAULT_REFUSAL,
  relaySecretsRefusal,
  type VouchedScope
} from '@shared/all/helpers/board-agent-core/runner-access';
import { VAULT_OLLAMA_ONLY, vaultFolderSchema } from '@shared/all/validators';

import {
  type AskEngines,
  type AskMessage,
  type AskTools,
  VaultAsk
} from './ask';
import { openVaultDb, type VaultDb } from './db';
import { FsObjectStore } from '@shared/vault-core/objectStore';
import { RunnerVault } from './service';

// Files on the Runners page and the folder Chat (.specs/runner-chat-files.md),
// on a real Vault database: the `folder` filter, rename and move inside a
// store, and a folder chat's scope, which the runner holds whatever the model
// asks for or a follow-up sends.

const OWNER = { role: 'owner' as const, userId: '1', name: 'Owner' };
const PEER = {
  role: 'member' as const,
  spaceSlugs: [],
  userId: '2',
  name: 'Peer',
  vault: true
};
const ENGINE = path.resolve(__dirname, '../..');
const MATTER = 'Matters/Smith v. Jones';

let db: VaultDb;
let vault: RunnerVault;
let storage: RunnerVault;
let depo: RunnerVaultFile;
let other: RunnerVaultFile;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-vault-folders-'));

/** A file in `store` with `text` as the ingest would have read it. */
async function add(
  store: RunnerVault,
  name: string,
  text: string
): Promise<RunnerVaultFile> {
  const bytes = Buffer.from(text);
  const { ticket } = (await store.handle(
    'vaultUploadStart',
    { name, size: bytes.length, contentType: 'text/plain' },
    OWNER
  )) as { ticket: string };
  const { file } = (await store.handle(
    'vaultWrite',
    { ticket, offset: 0, content: bytes.toString('base64'), last: true },
    OWNER
  )) as { file: RunnerVaultFile };
  await db.query(
    `UPDATE "PostContent" SET "text" = $2, "page" = 1
      WHERE "postId" = (SELECT "A" FROM "_postUploads" WHERE "B" = $1)`,
    [file.id, text]
  );
  return file;
}

const names = async (
  store: RunnerVault,
  payload: unknown,
  scope: VouchedScope = OWNER
) =>
  (
    (await store.handle('vaultFiles', payload, scope)) as {
      files: RunnerVaultFile[];
    }
  ).files
    .map((f) => f.name)
    .sort();

/** What a fake Ollama turn saw: its messages and the tools it was given. */
type Seen = { messages: AskMessage[]; tools?: AskTools };

function engines(
  seen: Seen[],
  onTools?: (tools: AskTools) => Promise<void>
): AskEngines {
  return {
    ollamaModels: async () => ['llama3.1:8b'],
    ollamaTakesTools: async () => true,
    clis: async () => ['claude'],
    ollama: async (_model, messages, onText, tools) => {
      seen.push({ messages, tools });
      if (tools && onTools) await onTools(tools);
      onText('<p>Done.</p>');
      return '<p>Done.</p>';
    },
    cli: async () => '<p>Done.</p>'
  };
}

async function ask(
  asker: VaultAsk,
  payload: unknown
): Promise<RunnerAskState & { chatId: string }> {
  const { askId, chatId } = (await asker.handle(
    'vaultAsk',
    payload,
    OWNER
  )) as {
    askId: string;
    chatId: string;
  };
  for (let i = 0; i < 200; i++) {
    const state = (await asker.handle(
      'vaultAskPoll',
      { askId },
      OWNER
    )) as RunnerAskState;
    if (state.done) return { ...state, chatId };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The turn never finished.');
}

before(async () => {
  db = await openVaultDb({ dataDir: 'memory://', engineDir: ENGINE });
  const objects = new FsObjectStore(path.join(tmp, 'objects'));
  vault = new RunnerVault(db, objects, '1', () => {});
  storage = new RunnerVault(
    db,
    objects,
    '1',
    () => {},
    null,
    null,
    null,
    null,
    {
      storeName: 'runner'
    }
  );
  await storage.handle('vaultShareSet', { memberId: '2', shared: true }, OWNER);
  depo = await add(
    vault,
    `${MATTER}/deposition.txt`,
    'Deposition of Smith. Signed 3 March 2026.'
  );
  await add(
    vault,
    `${MATTER}/2026/letter.txt`,
    'Letter about the deposition, 4 March 2026.'
  );
  other = await add(
    vault,
    'Matters/Brown/deposition.txt',
    'Deposition of Brown. Signed 9 May 2026.'
  );
});
after(async () => {
  await db.close();
});

describe('Files on the Runners page', () => {
  it('lists and searches one folder, its subfolders too', async () => {
    assert.deepEqual(await names(vault, { folder: MATTER }), [
      `${MATTER}/2026/letter.txt`,
      `${MATTER}/deposition.txt`
    ]);
    // A folder named like the start of another is not it.
    assert.deepEqual(await names(vault, { folder: 'Matters/Smith' }), []);
    const { hits } = (await vault.handle(
      'vaultSearch',
      { query: 'deposition', folder: MATTER },
      OWNER
    )) as {
      hits: RunnerVaultFile[];
    };
    assert.ok(hits.length > 0);
    assert.ok(hits.every((hit) => hit.name.startsWith(`${MATTER}/`)));
  });

  it('takes a folder as a path, never with `..`', () => {
    assert.equal(vaultFolderSchema.parse('/Matters/Smith v. Jones/'), MATTER);
    assert.equal(
      vaultFolderSchema.safeParse('Matters/../Brown').success,
      false
    );
    assert.equal(vaultFolderSchema.safeParse('/').success, false);
  });

  it('renames and moves inside a store, the owner only, never on the relay', async () => {
    const tmpFile = await add(vault, 'Inbox/note.txt', 'A note.');
    const { renamed } = (await vault.handle(
      'vaultRename',
      { renames: [{ uploadId: tmpFile.id, name: `${MATTER}/note.txt` }] },
      OWNER
    )) as { renamed: number };
    assert.equal(renamed, 1);
    assert.ok(
      (await names(vault, { folder: MATTER })).includes(`${MATTER}/note.txt`)
    );
    await vault.handle('vaultDelete', { uploadIds: [tmpFile.id] }, OWNER);

    const shared = await add(storage, 'Shared/a.txt', 'Shared.');
    await assert.rejects(
      storage.handle(
        'vaultRename',
        { renames: [{ uploadId: shared.id, name: 'Shared/b.txt' }] },
        PEER
      ),
      /Only the owner of this runner renames and moves its files/
    );
    await assert.rejects(
      vault.handle(
        'vaultRename',
        { renames: [{ uploadId: depo.id, name: '../x.txt' }] },
        OWNER
      )
    );
    assert.equal(
      relaySecretsRefusal('socket', 'vaultRename', {}),
      RELAY_VAULT_REFUSAL
    );
  });
});

describe('A folder chat', () => {
  it('reads only its folder, by the runner and by every tool', async () => {
    const seen: Seen[] = [];
    const outside: string[] = [];
    const asker = new VaultAsk(
      vault,
      engines(seen, async (tools) => {
        // The tools a model would reach for, asked about the other matter.
        const names = tools.defs.map((d) => d.name);
        assert.ok(
          !names.includes('save_research'),
          'a folder chat keeps no notes'
        );
        outside.push(await tools.call('read_my_file', { uploadId: other.id }));
        outside.push(await tools.call('list_my_files', {}));
        outside.push(
          await tools.call('search_my_files', { query: 'Brown', exact: true })
        );
      })
    );
    const turn = await ask(asker, {
      engine: 'ollama',
      model: 'llama3.1:8b',
      question: 'Summarize the deposition and list every date',
      store: 'vault',
      folder: MATTER
    });
    assert.equal(turn.error, null);
    const prompt = seen[0].messages[0].content;
    assert.match(prompt, /Signed 3 March 2026/);
    assert.doesNotMatch(prompt, /Brown/);
    assert.ok(turn.sources.every((f) => f.name.startsWith(`${MATTER}/`)));
    assert.match(outside[0], /No such file/);
    assert.doesNotMatch(outside[1], /Brown/);
    assert.match(outside[1], /deposition\.txt/);
    assert.equal(outside[2], '[]');

    // A follow-up stays in the chat's folder, whatever it sends.
    await ask(asker, {
      engine: 'ollama',
      model: 'llama3.1:8b',
      question: 'And the Brown deposition?',
      chatId: turn.chatId,
      folder: 'Matters/Brown'
    });
    assert.doesNotMatch(seen[1].messages[0].content, /Signed 9 May/);
    const { chat } = (await asker.handle(
      'vaultChat',
      { chatId: turn.chatId },
      OWNER
    )) as {
      chat: { folder: string | null };
    };
    assert.equal(chat.folder, MATTER);
  });

  it('reads a long file whole, a part at a time, for a question about all of it', async () => {
    const LONG = 'Matters/Long';
    const transcript = await add(vault, `${LONG}/transcript.txt`, 'x');
    // 30 pages as the ingest keeps them, about 15,000 characters.
    await db.query(
      `INSERT INTO "PostContent" ("postId", "seq", "text", "page")
       SELECT pu."A", n + 1, 'Page ' || n || ' testimony. ' || repeat('Words of the witness. ', 22), n
         FROM "_postUploads" pu, generate_series(1, 30) AS n WHERE pu."B" = $1`,
      [transcript.id]
    );
    await db.query(
      `DELETE FROM "PostContent" WHERE "seq" = 1
        AND "postId" = (SELECT "A" FROM "_postUploads" WHERE "B" = $1)`,
      [transcript.id]
    );
    const seen: Seen[] = [];
    const asker = new VaultAsk(vault, {
      ...engines(seen),
      ollama: async (_model, messages, onText, tools) => {
        seen.push({ messages, tools });
        const reading = messages[0].content.startsWith('You are reading one part');
        const text = reading ? `Noted ${/\[page (\d+)\]/.exec(messages[1].content)?.[1]}` : '<p>Done.</p>';
        onText(text);
        return text;
      }
    });
    const turn = await ask(asker, {
      engine: 'ollama',
      model: 'llama3.1:8b',
      question: 'Summarize the transcript and list every date',
      store: 'vault',
      folder: LONG
    });
    assert.equal(turn.error, null);
    const parts = seen.slice(0, -1);
    assert.ok(parts.length >= 3, 'read in several parts');
    // Every page was put in front of the model, in order, and nothing else.
    const read = parts.map((p) => p.messages[1].content).join('');
    for (let page = 1; page <= 30; page++) assert.ok(read.includes(`[page ${page}] Page ${page} testimony`));
    assert.doesNotMatch(read, /Smith|Brown/);
    assert.ok(parts.every((p) => p.tools === undefined), 'a part is read with no tools');
    const answer = seen[seen.length - 1].messages[0].content;
    assert.match(answer, /From transcript\.txt: Noted 1/);
    assert.ok(turn.steps.some((step) => /^Reading page 1 of 30 of transcript\.txt/.test(step)));
    assert.deepEqual(
      turn.sources.map((f) => f.name),
      [`${LONG}/transcript.txt`]
    );
    // A question about one thing answers the usual way.
    seen.length = 0;
    await ask(asker, {
      engine: 'ollama',
      model: 'llama3.1:8b',
      question: 'Who is the witness?',
      store: 'vault',
      folder: LONG
    });
    assert.equal(seen.length, 1);
  });

  it('on a Vault folder is Ollama only, as every Vault chat', async () => {
    const asker = new VaultAsk(vault, engines([]));
    await assert.rejects(
      asker.handle(
        'vaultAsk',
        { engine: 'claude', question: 'Summarize', folder: MATTER },
        OWNER
      ),
      (err: Error) => err.message === VAULT_OLLAMA_ONLY
    );
  });
});
