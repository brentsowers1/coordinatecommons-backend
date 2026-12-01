const assert = require('node:assert/strict');
const test = require('node:test');

const { createHandler } = require('./index');

const environment = {
  ALLOWED_ORIGINS: 'https://coordinatecommons.com,http://localhost:5173',
};

test('allows preflight from a configured origin', async () => {
  const handler = createHandler({ environment });

  const response = await handler({
    httpMethod: 'OPTIONS',
    headers: { Origin: 'https://coordinatecommons.com' },
  });

  assert.equal(response.statusCode, 204);
  assert.equal(response.body, '');
  assert.equal(response.headers['Access-Control-Allow-Origin'], 'https://coordinatecommons.com');
  assert.equal(response.headers['Access-Control-Allow-Methods'], 'GET,POST,OPTIONS');
  assert.equal(response.headers['Access-Control-Allow-Headers'], 'Content-Type,Authorization');
  assert.equal(response.headers.Vary, 'Origin');
});

test('rejects missing and unconfigured origins', async () => {
  const handler = createHandler({ environment });

  const missingOrigin = await handler({ httpMethod: 'OPTIONS', headers: {} });
  const rejectedOrigin = await handler({
    httpMethod: 'OPTIONS',
    headers: { origin: 'https://example.invalid' },
  });

  assert.equal(missingOrigin.statusCode, 403);
  assert.equal(rejectedOrigin.statusCode, 403);
  assert.equal(rejectedOrigin.headers['Access-Control-Allow-Origin'], undefined);
});

test('rejects non-preflight methods', async () => {
  const handler = createHandler({ environment });

  const response = await handler({ httpMethod: 'GET', headers: {} });

  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.Allow, 'OPTIONS');
});
