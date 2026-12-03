/* global Buffer, queueMicrotask */
'use strict';

// Test-only fixture for the link-preview handler. It mirrors the fake TLS
// server used by scripts/link-preview.test.mjs: a resolver and an https.request
// double driven by a route table, so the handler's real fetch/redirect/SSRF
// plumbing runs without any socket. Nothing here is shipped or packaged.

const { EventEmitter } = require('node:events');
const { createLinkPreviewHandler } = require('./link-preview-handler.cjs');

const USER = '5b6f7c8d-1234-4abc-8def-123456789012';
const PUBLIC_V4 = '93.184.216.34';

const parser = {
  extractMetadata(buffer) {
    return JSON.parse(buffer.toString('utf8'));
  },
  validatePreviewImage() {
    return { mime: 'image/png', width: 64, height: 64 };
  },
  validatePreviewIcon() {
    return { mime: 'image/png', width: 16, height: 16 };
  },
};

function createServer(
  resolverImpl = () => [{ address: PUBLIC_V4, family: 4 }],
  routeMap = () => ({ status: 404, headers: { 'content-type': 'text/plain' }, body: 'missing' }),
) {
  const state = { resolverCalls: [], requests: [] };
  const resolve = async (hostname, options) => {
    state.resolverCalls.push({ hostname, options });
    return resolverImpl(hostname, state.resolverCalls.length);
  };
  const request = (options, onResponse) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.setTimeout = () => req;
    req.end = () => {
      state.requests.push({ options });
      const route = routeMap(options);
      if (route === 'hang') return;
      const res = new EventEmitter();
      res.statusCode = route.status ?? 200;
      res.headers = route.headers || {};
      res.destroyed = false;
      res.destroy = () => { res.destroyed = true; };
      res.resume = () => {};
      queueMicrotask(() => {
        onResponse(res);
        if (res.destroyed) return;
        const chunks = route.chunks ?? (route.body !== undefined ? [route.body] : []);
        for (const chunk of chunks) {
          if (res.destroyed) return;
          res.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (!res.destroyed) res.emit('end');
      });
    };
    return req;
  };
  return { resolve, request, state };
}

function byRoute(mapping) {
  return (options) => mapping[`${options.hostname}${options.path}`]
    || { status: 404, headers: { 'content-type': 'text/plain' }, body: 'missing' };
}

function htmlRoute(metadata, extra = {}) {
  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', ...extra },
    body: JSON.stringify(metadata),
  };
}

const IMAGE_ROUTE = {
  status: 200,
  headers: { 'content-type': 'image/png' },
  body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
};

function build(server, overrides = {}) {
  return createLinkPreviewHandler({
    auth: overrides.auth || (async (token) => (token === 'good' ? USER : null)),
    parser: overrides.parser || parser,
    resolve: server.resolve,
    request: server.request,
    now: overrides.now,
    limits: overrides.limits,
  });
}

/**
 * One POST. `body` is a JSON value (serialized and also exposed as the parsed
 * `req.body`, like the Functions host does for application/json); `stringBody`
 * is a raw string, the shape a text/plain request arrives in.
 */
function previewRequest(body, options = {}) {
  const headers = { ...(options.headers || {}) };
  const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
  if (!hasContentType) headers['content-type'] = options.contentType || 'application/json';
  const request = {
    method: options.method || 'POST',
    url: options.url || 'https://findbackapp.social/api/link-preview',
    headers,
  };
  if (options.raw !== undefined) {
    request.rawBody = options.raw;
  } else if (options.stringBody !== undefined) {
    request.rawBody = options.stringBody;
    request.body = options.stringBody;
  } else if (body !== undefined) {
    request.rawBody = JSON.stringify(body);
    request.body = body;
  }
  return request;
}

/** The installed app's transport: JSON body plus the custom header. */
function legacyRequest(target, extraHeaders = {}) {
  return previewRequest({ url: target }, {
    headers: { 'x-norfold-authorization': 'Bearer good', ...extraHeaders },
  });
}

/** The preflight-free transport: text/plain body carrying `{ url, token }`. */
function bodyTokenRequest(target, token = 'good', extraHeaders = {}) {
  return previewRequest({ url: target, token }, {
    headers: { 'content-type': 'text/plain;charset=UTF-8', ...extraHeaders },
  });
}

function payload(result) {
  return JSON.parse(result.body);
}

module.exports = {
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
};
