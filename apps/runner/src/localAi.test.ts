import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { loadedModels, ollamaServeEnv } from './localAi';

describe("the runner's own ollama serve", () => {
  it('runs with flash attention, an 8-bit cache and one model, unless the environment says otherwise', () => {
    const env = ollamaServeEnv({ PATH: '/bin', OLLAMA_KV_CACHE_TYPE: 'f16' });
    assert.equal(env.OLLAMA_FLASH_ATTENTION, '1');
    assert.equal(env.OLLAMA_KV_CACHE_TYPE, 'f16');
    assert.equal(env.OLLAMA_MAX_LOADED_MODELS, '1');
    assert.equal(env.PATH, '/bin');
  });

  it('reads the loaded models off `ollama ps`', () => {
    assert.deepEqual(loadedModels('NAME    ID    SIZE    PROCESSOR    UNTIL\n'), []);
    assert.deepEqual(
      loadedModels(
        'NAME           ID              SIZE      PROCESSOR    UNTIL\nqwen2.5:14b    7cdf5a0187d5    10 GB     100% GPU     4 minutes from now\n'
      ),
      ['qwen2.5:14b']
    );
  });
});
