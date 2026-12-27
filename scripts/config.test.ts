import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// Read startup settings in a fresh process, without changing the running server.
function startup(env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import { HIGH_VALUE_LIMIT, MAX_ITEM_QTY, PORT } from './src/config.ts'; console.log(JSON.stringify([HIGH_VALUE_LIMIT, MAX_ITEM_QTY, PORT]))",
  ], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

test('production refuses missing or blank signing keys', () => {
  for (const TOKEN_SECRET of [undefined, '   ']) {
    const result = startup({ NODE_ENV: 'production', TOKEN_SECRET });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TOKEN_SECRET is required/);
  }
});

test('checkout settings and local port can be overridden', () => {
  const result = startup({ HIGH_VALUE_LIMIT: '750', MAX_ITEM_QTY: '8', TWIGGY_PORT: '4100' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [750, 8, 4100]);
});

test('invalid numeric settings fail at startup', () => {
  for (const [key, value] of Object.entries({ HIGH_VALUE_LIMIT: 'NaN', SIM_SPEED: '0', MAX_ITEM_QTY: '2.5' })) {
    const result = startup({ [key]: value });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(key));
  }
});
