'use strict';

const net = require('net');

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  if (statusCode === 413) res.setHeader('connection', 'close');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    // React Native on iOS may otherwise serve an old POST response from
    // NSURLCache after a Hub restart.
    'cache-control': 'no-store, no-cache, must-revalidate',
    pragma: 'no-cache',
    expires: '0',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  const limit = maxBytes || MAX_BODY_BYTES;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      if (size > limit) return;
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) { resolve(null); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 })); }
    });
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('Request aborted')));
  });
}

function sendError(res, code, message, details, suggestedAction) {
  const { createErrorResponse, getHttpStatus } = require('../protocol/errors');
  const status = getHttpStatus(code);
  sendJson(res, status || 500, createErrorResponse(code, message, details, suggestedAction));
}

function normalizeIp(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function getSourceIp(req) {
  const remote = normalizeIp(req.socket?.remoteAddress || '');
  if (remote === '127.0.0.1' || remote === '::1') {
    const forwarded = req.headers?.['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
    const candidate = normalizeIp(first || req.headers?.['x-real-ip'] || '');
    if (net.isIP(candidate)) return candidate;
  }
  return remote || 'unknown';
}

function parsePath(pathname, prefix) {
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  return rest.split('/').filter(Boolean);
}

module.exports = { sendJson, readJsonBody, sendError, getSourceIp, parsePath, MAX_BODY_BYTES };
