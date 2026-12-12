import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fillDefaults } from './agent-adapter';

// Every read and save of a board's settings goes through fillDefaults, so a
// field it leaves out is lost on the next save (.specs/multi-repo-boards.md).
describe('fillDefaults', () => {
  it('keeps the extra repos', () => {
    const repos = [{ id: 'docs', repoUrl: 'https://github.com/acme/docs.git', mainBranch: 'main' }];
    assert.deepEqual(fillDefaults({ repoUrl: 'https://github.com/acme/app.git', repos }).repos, repos);
    assert.equal('repos' in fillDefaults({}), false);
  });
});
