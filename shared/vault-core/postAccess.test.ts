import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type FactiiiShareRow,
  mayReadPost,
  readablePostSql,
  sharedPostSql
} from './postAccess';

const JON = 1;
const BOB = 2;
const EVE = 3;
const BOARD = 10;
const HAPPY = 100;

const privatePost = { ownerId: JON, isPublic: false, factiiiIds: [HAPPY] };
const publicPost = { ...privatePost, isPublic: true, factiiiIds: [] };
const toBob: FactiiiShareRow = { factiiiId: HAPPY, ownerId: JON, userId: BOB, spaceId: null };
const toBoard: FactiiiShareRow = { factiiiId: HAPPY, ownerId: JON, userId: null, spaceId: BOARD };
const viewer = (userId: number, spaceIds: number[] = [], reachesStore = true) => ({
  userId,
  spaceIds,
  reachesStore
});

test('the owner reads their own post, private or not, in every store', () => {
  for (const store of ['factiii', 'runner', 'vault'] as const) {
    assert.equal(mayReadPost(privatePost, viewer(JON, [], false), [], store), true);
  }
});

test('a public post is read by whoever reaches where it is kept', () => {
  assert.equal(mayReadPost(publicPost, viewer(BOB), [], 'runner'), true);
  assert.equal(mayReadPost(publicPost, viewer(BOB, [], false), [], 'runner'), false);
  assert.equal(mayReadPost(privatePost, viewer(BOB), [], 'runner'), false);
});

test('a factiii shared with a person opens the private posts tagged with it', () => {
  assert.equal(mayReadPost(privatePost, viewer(BOB), [toBob], 'factiii'), true);
  assert.equal(mayReadPost(privatePost, viewer(BOB), [toBob], 'runner'), true);
  assert.equal(mayReadPost(privatePost, viewer(EVE), [toBob], 'runner'), false);
});

test('a factiii shared with a board opens them to its members only', () => {
  assert.equal(mayReadPost(privatePost, viewer(EVE, [BOARD]), [toBoard]), true);
  assert.equal(mayReadPost(privatePost, viewer(EVE, [BOARD + 1]), [toBoard]), false);
  assert.equal(mayReadPost(privatePost, viewer(EVE), [toBoard]), false);
});

test('a share opens only the posts of the person who shared, with that factiii', () => {
  const untagged = { ...privatePost, factiiiIds: [HAPPY + 1] };
  assert.equal(mayReadPost(untagged, viewer(BOB), [toBob]), false);
  const someoneElses = { ...privatePost, ownerId: EVE };
  assert.equal(mayReadPost(someoneElses, viewer(BOB), [toBob]), false);
});

test('the Vault is never read by anyone but its owner', () => {
  assert.equal(mayReadPost(privatePost, viewer(BOB, [BOARD]), [toBob, toBoard], 'vault'), false);
  assert.equal(mayReadPost(publicPost, viewer(BOB), [], 'vault'), false);
});

test('the SQL writes only whole numbers', () => {
  const sql = sharedPostSql('p', BOB, [BOARD, Number.NaN, 1.5]);
  assert.match(sql, /fs\."userId" = 2\b/);
  assert.match(sql, /ARRAY\[10\]::int\[\]/);
  assert.equal(sharedPostSql('p', Number.NaN, [BOARD]), 'FALSE');
  assert.match(readablePostSql('p', BOB, []), /p\."status" = 'PUBLISHED' OR EXISTS/);
});
