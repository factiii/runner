import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { containsPattern } from './like';

// A query is read literally on both backends (.specs/vault-router.md).
describe('containsPattern', () => {
  it('escapes backslash, percent and underscore', () => {
    assert.equal(containsPattern('a\\b%c_d'), '%a\\\\b\\%c\\_d%');
  });
});
