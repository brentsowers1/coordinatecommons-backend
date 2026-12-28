const DEFAULT_ALLOWED_ORIGINS = [
  'https://coordinatecommons.com',
  'https://www.coordinatecommons.com',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function headerValue(headers, name) {
  if (!headers) {
    return undefined;
  }

  const expected = name.toLowerCase();
  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() === expected) {
      return value;
    }
  }
  return undefined;
}

function parseAllowedOrigins(environment) {
  return new Set(
    (environment.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(','))
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
  );
}

function createHandler({ environment = process.env } = {}) {
  const allowedOrigins = parseAllowedOrigins(environment);

  return async function handler(event) {
    const method = event.httpMethod || event.requestContext?.http?.method || 'OPTIONS';
    if (method !== 'OPTIONS') {
      return {
        statusCode: 405,
        headers: {
          Allow: 'OPTIONS',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ Error: 'Method not allowed.' }),
      };
    }

    const origin = headerValue(event.headers, 'origin');
    if (!origin || !allowedOrigins.has(origin)) {
      return {
        statusCode: 403,
        headers: {
          'Content-Type': 'application/json',
          Vary: 'Origin',
        },
        body: JSON.stringify({ Error: 'Request origin is not allowed.' }),
      };
    }

    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        'Cache-Control': 'no-store',
        Vary: 'Origin',
      },
      body: '',
    };
  };
}

let defaultHandler;

async function handler(event) {
  if (!defaultHandler) {
    defaultHandler = createHandler();
  }
  return defaultHandler(event);
}

module.exports = {
  handler,
  createHandler,
};
