import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RunnerVaultFile } from '@shared/all/domains/electron';

import { withCitedPages } from './citations';

const file = (id: string, name: string): RunnerVaultFile => ({
  id,
  name,
  size: 1,
  contentType: 'application/pdf',
  createdAt: '2026-01-01T00:00:00.000Z',
  ingestStatus: 'EMBEDDED',
  mine: true,
  addedBy: null
});

describe('Page citations under an answer', () => {
  const depo = file('a', 'Matters/Smith/Deposition.pdf');
  const letter = file('b', 'Matters/Smith/Letter.pdf');
  const notes = file('c', 'Matters/Smith/notes.txt');
  const pages = new Map([
    ['a', [1, 2, 3, 12]],
    ['b', [1, 2]]
  ]);

  it('puts a cited page on the one file that has it', () => {
    const [a, b, c] = withCitedPages(
      '<p>She signed on 3 March (Deposition.pdf, page 12), see also pages 3.</p>',
      [depo, letter, notes],
      pages
    );
    assert.deepEqual(a.pages, [3, 12]);
    assert.equal(b.pages, undefined);
    assert.equal(c.pages, undefined);
  });

  it('gives a page several files have to the file named before it', () => {
    const [a, b] = withCitedPages(
      '<ul><li>Hired in May (Letter.pdf, page 2)</li><li>Left in June (Deposition.pdf, p. 1)</li></ul>',
      [depo, letter],
      pages
    );
    assert.deepEqual(a.pages, [1]);
    assert.deepEqual(b.pages, [2]);
  });

  it('drops a page no file has, and one it cannot place', () => {
    const [a, b, c] = withCitedPages('See page 99, and page 2.', [depo, letter, notes], pages);
    assert.equal(a.pages, undefined);
    assert.equal(b.pages, undefined);
    assert.equal(c.pages, undefined);
  });
});
