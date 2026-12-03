/* global Buffer, setTimeout */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { handleShare, validConfig } = require('./handler.cjs');
const {
  IMAGE_ROUTE,
  PUBLIC_V4,
  USER,
  bodyTokenRequest,
  build,
  byRoute,
  createServer,
  htmlRoute,
  legacyRequest,
  payload,
  previewRequest,
} = require('./link-preview-fixtures.cjs');

const id = 'aaaaaaaa-1234-1234-1234-123456789abc';
const config = { url: 'https://example.supabase.co', key: 'sb_publishable_test', origin: 'https://findbackapp.social', css: '' };
const preview = { id, type: 'FOUND', title: 'Wallet', category: 'Bags & Wallets', event_month: null, excerpt: 'A found item report. Sign in to compare the details and contact the person who posted it.' };

test('uppercase IDs have the same successful preview as lowercase IDs', async () => {
  assert.equal(validConfig(config), true);
  const calls = [];
  const http = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return new Response(JSON.stringify([preview]));
  };
  const request = value => ({ method: 'GET', url: `https://findbackapp.social/api/share/${value}?format=json`, params: { id: value } });
  const lower = await handleShare(request(id), config, http);
  const upper = await handleShare(request(id.toUpperCase()), config, http);
  assert.equal(lower.status, 200);
  assert.deepEqual(upper, lower);
  assert.deepEqual(calls, [{ p_post_id: id }, { p_post_id: id }]);
});

test('malformed IDs are rejected without a lookup', async () => {
  const response = await handleShare({ method: 'GET', url: 'https://findbackapp.social/api/share/invalid', params: { id: 'invalid' } }, config, () => { throw new Error('unexpected lookup'); });
  assert.equal(response.status, 404);
});

test('a text/plain body authenticates with its token and the token is never echoed', async () => {
  const token = 'body-token-secret';
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'plain.example.com/': htmlRoute({ title: 'Plain body' }) }),
  );
  const handler = build(server, {
    auth: async (value) => (value === token ? USER : null),
    limits: { rateCapacity: 1000 },
  });
  // The Functions host hands a text/plain body through as a raw string.
  const request = previewRequest(undefined, {
    stringBody: JSON.stringify({ url: 'https://plain.example.com/', token }),
    headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://localhost' },
  });
  const result = await handler.handle(request, config);
  assert.equal(result.status, 200);
  assert.equal(result.headers['Access-Control-Allow-Origin'], 'https://localhost');
  const body = payload(result);
  assert.equal(body.title, 'Plain body');
  assert.equal(body.kind, 'article');
  assert.equal(body.url, 'https://plain.example.com/');
  assert.equal(body.resolvedUrl, 'https://plain.example.com/');
  assert.doesNotMatch(result.body, /body-token-secret/);
  assert.equal(server.state.requests.length, 1);
  assert.equal(server.state.requests[0].options.headers.authorization, undefined);
});

test('the authorization header wins over a body token', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'header.example.com/': htmlRoute({ title: 'Header wins' }),
      'body.example.com/': htmlRoute({ title: 'Body wins' }),
    }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });

  const headerGood = previewRequest(
    { url: 'https://header.example.com/', token: 'bad' },
    { headers: { 'x-norfold-authorization': 'Bearer good' } },
  );
  const accepted = await handler.handle(headerGood, config);
  assert.equal(accepted.status, 200);
  assert.equal(payload(accepted).title, 'Header wins');

  const headerBad = previewRequest(
    { url: 'https://body.example.com/', token: 'good' },
    { headers: { 'x-norfold-authorization': 'Bearer bad' } },
  );
  const denied = await handler.handle(headerBad, config);
  assert.equal(denied.status, 401);
  assert.deepEqual(payload(denied), { error: 'unauthorized' });
  assert.equal(server.state.requests.length, 1);
});

test('a proxy-injected Authorization cannot shadow a valid body token', async () => {
  // Azure Static Web Apps injects its own Authorization when it proxies to
  // managed Functions. That header is not caller proof, so a valid body token
  // must still authenticate and keep the lean, preflight-free payload.
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'proxied.example.com/': htmlRoute({
        title: 'Body after proxy',
        imageUrl: 'https://cdn.example.com/pic.png',
      }),
      'cdn.example.com/pic.png': IMAGE_ROUTE,
    }),
  );
  const seen = [];
  const handler = build(server, {
    auth: async (value) => {
      seen.push(value);
      return value === 'body-good' ? USER : null;
    },
    limits: { rateCapacity: 1000 },
  });
  const request = previewRequest(
    { url: 'https://proxied.example.com/', token: 'body-good' },
    {
      headers: {
        'content-type': 'text/plain;charset=UTF-8',
        authorization: 'Bearer not-a-supabase-token',
      },
    },
  );
  const result = await handler.handle(request, config);
  assert.equal(result.status, 200);
  const body = payload(result);
  assert.equal(body.title, 'Body after proxy');
  assert.equal(body.imageDataUrl, null);
  assert.deepEqual(seen, ['body-good']);
  assert.doesNotMatch(result.body, /body-good/);
});

test('a valid custom header wins over a different valid body token', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'header-wins.example.com/': htmlRoute({ title: 'Header wins again' }) }),
  );
  const seen = [];
  const handler = build(server, {
    auth: async (value) => {
      seen.push(value);
      return value === 'header-good' || value === 'body-good' ? USER : null;
    },
    limits: { rateCapacity: 1000 },
  });
  const request = previewRequest(
    { url: 'https://header-wins.example.com/', token: 'body-good' },
    { headers: { 'x-norfold-authorization': 'Bearer header-good' } },
  );
  const result = await handler.handle(request, config);
  assert.equal(result.status, 200);
  assert.equal(payload(result).title, 'Header wins again');
  assert.deepEqual(seen, ['header-good']);
});

test('a malformed custom header fails closed and never reaches auth', async () => {
  const server = createServer(() => [{ address: PUBLIC_V4, family: 4 }], byRoute({}));
  let calls = 0;
  const handler = build(server, {
    auth: async () => {
      calls += 1;
      return USER;
    },
    limits: { rateCapacity: 1000 },
  });
  const request = previewRequest(
    { url: 'https://example.com/', token: 'good' },
    { headers: { 'x-norfold-authorization': 'Token abc' } },
  );
  const result = await handler.handle(request, config);
  assert.equal(result.status, 401);
  assert.deepEqual(payload(result), { error: 'unauthorized' });
  assert.equal(calls, 0);
  assert.equal(server.state.requests.length, 0);
});

test('a plain Authorization header alone still authenticates a local call', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'local.example.com/': htmlRoute({ title: 'Local call' }) }),
  );
  const seen = [];
  const handler = build(server, {
    auth: async (value) => {
      seen.push(value);
      return value === 'good' ? USER : null;
    },
    limits: { rateCapacity: 1000 },
  });
  const request = previewRequest(
    { url: 'https://local.example.com/' },
    { headers: { authorization: 'Bearer good' } },
  );
  const result = await handler.handle(request, config);
  assert.equal(result.status, 200);
  assert.equal(payload(result).title, 'Local call');
  assert.deepEqual(seen, ['good']);
});

test('a request with no credential is unauthorized', async () => {
  const server = createServer();
  let calls = 0;
  const handler = build(server, {
    auth: async () => {
      calls += 1;
      return USER;
    },
  });
  const result = await handler.handle(
    previewRequest({ url: 'https://example.com/' }, { headers: {} }),
    config,
  );
  assert.equal(result.status, 401);
  assert.deepEqual(payload(result), { error: 'unauthorized' });
  assert.equal(calls, 0);
  assert.equal(server.state.requests.length, 0);
});

test('a cached preview spends no token and is answered before the bucket', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'free.example.com/': htmlRoute({ title: 'Free' }) }),
  );
  const handler = build(server, { now: () => 1_000_000, limits: { rateCapacity: 1 } });

  const first = await handler.handle(legacyRequest('https://free.example.com/'), config);
  assert.equal(first.status, 200);
  assert.equal(payload(first).title, 'Free');

  // The bucket is empty now; a cache hit must still succeed without a token.
  const again = await handler.handle(legacyRequest('https://free.example.com/'), config);
  assert.equal(again.status, 200);
  assert.deepEqual(payload(again), payload(first));
  assert.equal(server.state.requests.length, 1);

  // A different URL proves the bucket was not refilled by the cache hit.
  const other = await handler.handle(legacyRequest('https://other.example.com/'), config);
  assert.equal(other.status, 429);
  assert.deepEqual(payload(other), { error: 'rate_limited' });
  assert.equal(other.headers['Retry-After'], '6');
});

test('concurrent text/plain requests for one URL make a single fetch', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'single.example.com/': htmlRoute({ title: 'Single' }) }),
  );
  // One token: a joiner that spent a token would be refused instead of joining.
  const handler = build(server, { limits: { rateCapacity: 1 } });
  const [first, second] = await Promise.all([
    handler.handle(bodyTokenRequest('https://single.example.com/'), config),
    handler.handle(bodyTokenRequest('https://single.example.com/'), config),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(payload(first).title, 'Single');
  assert.deepEqual(payload(second), payload(first));
  assert.equal(server.state.requests.length, 1);
  assert.equal(handler.stats().flights, 0);
});

test('rate_limited and busy 429 responses both carry Retry-After', async () => {
  const server = createServer(() => [{ address: PUBLIC_V4, family: 4 }], byRoute({}));
  const handler = build(server, { now: () => 1_000_000, limits: { rateCapacity: 1 } });
  await handler.handle(legacyRequest('https://one.example.com/'), config);
  const limited = await handler.handle(legacyRequest('https://two.example.com/'), config);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '6');

  const busyServer = createServer(() => [{ address: PUBLIC_V4, family: 4 }], () => 'hang');
  const busyHandler = build(busyServer, {
    limits: { maxConcurrent: 1, rateCapacity: 1000, htmlMs: 40, wallMs: 80 },
  });
  const pending = busyHandler.handle(legacyRequest('https://hang-one.example.com/'), config);
  // Let the leader take the only slot; the second request must not wait for it.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const busy = await busyHandler.handle(legacyRequest('https://hang-two.example.com/'), config);
  assert.equal(busy.status, 429);
  assert.deepEqual(payload(busy), { error: 'busy' });
  assert.equal(busy.headers['Retry-After'], '2');
  assert.equal((await pending).status, 200);
});

test('a cross-origin 429 exposes Retry-After and the native wildcard survives', async () => {
  const server = createServer(() => [{ address: PUBLIC_V4, family: 4 }], byRoute({}));
  const handler = build(server, { now: () => 1_000_000, limits: { rateCapacity: 1 } });

  // Spend the only token, then let the next distinct URL wait.
  const first = await handler.handle(bodyTokenRequest('https://one.example.com/'), config);
  assert.equal(first.status, 200);

  // The phone posts text/plain from https://localhost. Both 429 headers must be
  // readable, or the client cannot honour the server's backoff.
  const limited = await handler.handle(
    bodyTokenRequest('https://two.example.com/', 'good', { origin: 'https://localhost' }),
    config,
  );
  assert.equal(limited.status, 429);
  assert.deepEqual(payload(limited), { error: 'rate_limited' });
  assert.equal(limited.headers['Access-Control-Allow-Origin'], 'https://localhost');
  assert.equal(limited.headers['Retry-After'], '6');
  assert.match(limited.headers['Access-Control-Expose-Headers'], /Retry-After/);

  // A native call without an Origin keeps today's wildcard grant, now with the
  // same exposure.
  const native = await handler.handle(bodyTokenRequest('https://three.example.com/'), config);
  assert.equal(native.status, 429);
  assert.deepEqual(payload(native), { error: 'rate_limited' });
  assert.equal(native.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(native.headers['Access-Control-Allow-Headers'], 'Content-Type, Authorization, x-norfold-authorization, sentry-trace, baggage');
  assert.match(native.headers['Access-Control-Expose-Headers'], /Retry-After/);

  // An origin that is not allowed gets no CORS grant at all: jsonResponse
  // passes origin null, so neither ACAO nor the exposure is added.
  const forbidden = await handler.handle(
    bodyTokenRequest('https://four.example.com/', 'good', { origin: 'https://evil.test' }),
    config,
  );
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(forbidden.headers['Access-Control-Expose-Headers'], undefined);
});

test('non-HTML targets classify from headers with filename and size', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'files.example.com/report.pdf': {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-length': '1234',
          'content-disposition': "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
        },
      },
      'files.example.com/archive.zip': {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-length': '2048' },
      },
      'files.example.com/photo.png': {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '512' },
      },
    }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });

  const pdf = payload(await handler.handle(bodyTokenRequest('https://files.example.com/report.pdf'), config));
  assert.equal(pdf.kind, 'file');
  assert.equal(pdf.fileName, 'résumé.pdf');
  assert.equal(pdf.byteSize, 1234);
  assert.equal(pdf.contentType, 'application/pdf');
  assert.equal(pdf.url, 'https://files.example.com/report.pdf');
  assert.equal(pdf.resolvedUrl, 'https://files.example.com/report.pdf');

  const zip = payload(await handler.handle(bodyTokenRequest('https://files.example.com/archive.zip'), config));
  assert.equal(zip.kind, 'file');
  assert.equal(zip.fileName, 'archive.zip');
  assert.equal(zip.byteSize, 2048);
  assert.equal(zip.contentType, 'application/zip');

  const png = payload(await handler.handle(bodyTokenRequest('https://files.example.com/photo.png'), config));
  assert.equal(png.kind, 'image');
  assert.equal(png.imageUrl, 'https://files.example.com/photo.png');
  assert.equal(png.fileName, 'photo.png');
  assert.equal(png.byteSize, 512);
  assert.equal(png.contentType, 'image/png');
  // Headers only: one request per link, no body fetch for any of them.
  assert.equal(server.state.requests.length, 3);
});

test('resolvedUrl reports the final URL after a redirect', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'pin.it/5EGLc0Tkq': { status: 302, headers: { location: 'https://www.pinterest.com/pin/1234567890/' } },
      'www.pinterest.com/pin/1234567890/': htmlRoute({ title: 'A pin' }),
    }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });
  const body = payload(await handler.handle(bodyTokenRequest('https://pin.it/5EGLc0Tkq'), config));
  assert.equal(body.url, 'https://pin.it/5EGLc0Tkq');
  assert.equal(body.resolvedUrl, 'https://www.pinterest.com/pin/1234567890/');
  assert.equal(body.kind, 'article');
  assert.equal(body.title, 'A pin');
});

test('an HTML page without metadata stays an article with a null title', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'bare.example.com/': htmlRoute({}) }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });
  const first = await handler.handle(bodyTokenRequest('https://bare.example.com/'), config);
  assert.equal(first.status, 200);
  const body = payload(first);
  assert.equal(body.kind, 'article');
  assert.equal(body.title, null);
  assert.equal(body.description, null);
  assert.equal(body.imageUrl, null);
  assert.equal(body.url, 'https://bare.example.com/');
  assert.equal(body.resolvedUrl, 'https://bare.example.com/');
  assert.equal(body.contentType, 'text/html');

  // A real HTML page is a positive result, not a negative cache entry.
  const second = await handler.handle(bodyTokenRequest('https://bare.example.com/'), config);
  assert.deepEqual(payload(second), body);
  assert.equal(server.state.requests.length, 1);
});

test('a YouTube link stays a video with a normalised resolvedUrl and one fetch', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'youtu.be/dQw4w9WgXcQ': htmlRoute({ title: 'Never gonna' }),
      'www.youtube.com/watch?v=dQw4w9WgXcQ&si=tracking': htmlRoute({ title: 'Clip' }),
    }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });

  const short = payload(await handler.handle(bodyTokenRequest('https://youtu.be/dQw4w9WgXcQ'), config));
  assert.equal(short.kind, 'video');
  assert.equal(short.url, 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(short.resolvedUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(short.title, 'Never gonna');
  assert.equal(server.state.requests.length, 1);

  const watch = payload(await handler.handle(bodyTokenRequest('https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=tracking'), config));
  assert.equal(watch.kind, 'video');
  assert.equal(watch.resolvedUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('an invite host classifies as a profile', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'chat.whatsapp.com/ABC123': htmlRoute({ title: 'Join the group' }),
      't.me/norfold': htmlRoute({ title: 'Norfold channel' }),
    }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });
  const whatsapp = payload(await handler.handle(bodyTokenRequest('https://chat.whatsapp.com/ABC123'), config));
  assert.equal(whatsapp.kind, 'profile');
  assert.equal(whatsapp.title, 'Join the group');
  const telegram = payload(await handler.handle(bodyTokenRequest('https://t.me/norfold'), config));
  assert.equal(telegram.kind, 'profile');
});

test('source URLs are always present and only hotlink-blocking hosts keep inline data', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({
      'source.example.com/': htmlRoute({
        title: 'Source',
        imageUrl: 'https://cdn.example.com/pic.png',
        iconUrl: 'https://source.example.com/favicon.png',
      }),
      'cdn.example.com/pic.png': IMAGE_ROUTE,
      'source.example.com/favicon.png': { status: 200, headers: { 'content-type': 'image/png' }, body: png },
      'blocked.example.com/': htmlRoute({
        title: 'Hotlink',
        imageUrl: 'https://scontent.xx.fbcdn.net/pic.png',
        iconUrl: 'https://scontent.xx.fbcdn.net/favicon.png',
      }),
      'scontent.xx.fbcdn.net/pic.png': IMAGE_ROUTE,
      'scontent.xx.fbcdn.net/favicon.png': { status: 200, headers: { 'content-type': 'image/png' }, body: png },
      'leanfirst.example.com/': htmlRoute({
        title: 'Lean first',
        imageUrl: 'https://cdn2.example.com/pic.png',
        iconUrl: 'https://leanfirst.example.com/favicon.png',
      }),
      'cdn2.example.com/pic.png': IMAGE_ROUTE,
      'leanfirst.example.com/favicon.png': { status: 200, headers: { 'content-type': 'image/png' }, body: png },
    }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });

  // The installed app's header transport keeps today's fully inline payload.
  const legacy = payload(await handler.handle(legacyRequest('https://source.example.com/'), config));
  assert.equal(legacy.imageUrl, 'https://cdn.example.com/pic.png');
  assert.match(legacy.imageDataUrl, /^data:image\/png;base64,/);
  assert.equal(legacy.iconUrl, 'https://source.example.com/favicon.png');
  assert.match(legacy.iconDataUrl, /^data:image\/png;base64,/);

  // The body-token transport gets source URLs only for a hotlink-friendly host.
  const lean = payload(await handler.handle(bodyTokenRequest('https://source.example.com/'), config));
  assert.equal(lean.imageUrl, 'https://cdn.example.com/pic.png');
  assert.equal(lean.imageDataUrl, null);
  assert.equal(lean.iconUrl, 'https://source.example.com/favicon.png');
  assert.equal(lean.iconDataUrl, null);

  // A signed, expiring CDN keeps the inline copy so the payload survives the cache.
  const hotlink = payload(await handler.handle(bodyTokenRequest('https://blocked.example.com/'), config));
  assert.equal(hotlink.imageUrl, 'https://scontent.xx.fbcdn.net/pic.png');
  assert.match(hotlink.imageDataUrl, /^data:image\/png;base64,/);
  assert.match(hotlink.iconDataUrl, /^data:image\/png;base64,/);

  // Transport order is irrelevant: a lean request first must not strip the
  // canonical entry that the installed header transport later reads.
  const leanFirst = payload(await handler.handle(bodyTokenRequest('https://leanfirst.example.com/'), config));
  assert.equal(leanFirst.imageDataUrl, null);
  assert.equal(leanFirst.iconDataUrl, null);
  const legacyAfter = payload(await handler.handle(legacyRequest('https://leanfirst.example.com/'), config));
  assert.match(legacyAfter.imageDataUrl, /^data:image\/png;base64,/);
  assert.match(legacyAfter.iconDataUrl, /^data:image\/png;base64,/);

  // Three links, each page and its two images fetched once: one cache entry and
  // one inline computation per URL, shared by both transports.
  assert.equal(server.state.requests.length, 9);
});

test('a successful preview carries every frozen payload field', async () => {
  const server = createServer(
    () => [{ address: PUBLIC_V4, family: 4 }],
    byRoute({ 'fields.example.com/': htmlRoute({ title: 'Fields' }) }),
  );
  const handler = build(server, { limits: { rateCapacity: 1000 } });
  const body = payload(await handler.handle(bodyTokenRequest('https://fields.example.com/'), config));
  assert.deepEqual(Object.keys(body).sort(), [
    'byteSize',
    'contentType',
    'description',
    'fileName',
    'iconDataUrl',
    'iconUrl',
    'imageDataUrl',
    'imageHeight',
    'imageUrl',
    'imageWidth',
    'kind',
    'resolvedUrl',
    'siteName',
    'title',
    'url',
  ]);
});

test('other content types are 415 and malformed bodies are 400', async () => {
  const server = createServer();
  const handler = build(server, { limits: { rateCapacity: 1000 } });

  const wrongType = await handler.handle(
    previewRequest({ url: 'https://example.com/' }, { headers: { 'content-type': 'application/xml' } }),
    config,
  );
  assert.equal(wrongType.status, 415);
  assert.deepEqual(payload(wrongType), { error: 'unsupported_media_type' });

  for (const body of [{ url: 'https://example.com/', extra: 1 }, { url: 5 }, [], {}]) {
    const result = await handler.handle(
      previewRequest(body, { headers: { 'x-norfold-authorization': 'Bearer good' } }),
      config,
    );
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.deepEqual(payload(result), { error: 'invalid_request' });
  }

  const noToken = await handler.handle(previewRequest({ url: 'https://example.com/' }, { headers: {} }), config);
  assert.equal(noToken.status, 401);
  assert.equal(server.state.requests.length, 0);
});
