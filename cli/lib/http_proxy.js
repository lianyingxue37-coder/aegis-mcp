'use strict';

const http = require('node:http');
const https = require('node:https');
const { pipeline } = require('node:stream');

const MAX_REQUEST = 1024 * 1024;
const METHODS = new Set(['GET', 'POST', 'DELETE']);
const REQUEST_HEADERS = [
  'accept', 'authorization', 'content-type', 'last-event-id', 'mcp-method',
  'mcp-name', 'mcp-protocol-version', 'mcp-session-id',
];
const HOP_HEADERS = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function trustedOrigin(value) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function readRequest(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_REQUEST) chunks.push(chunk);
      else {
        chunks.length = 0;
        reject(Object.assign(new Error('MCP request exceeds 1 MB'), { status: 413 }));
      }
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
  });
}

function responseHeaders(headers) {
  const result = { ...headers };
  const extraHopHeaders = String(headers.connection || '').split(',').map((name) => name.trim().toLowerCase());
  for (const header of [...HOP_HEADERS, ...extraHopHeaders]) delete result[header];
  if (String(result['content-type']).toLowerCase().startsWith('text/event-stream')) {
    result['cache-control'] = 'no-cache';
    result['x-accel-buffering'] = 'no';
  }
  return result;
}

function createHttpProxy({ upstream, guard, rpcError }) {
  if (!['http:', 'https:'].includes(upstream.protocol)) throw new Error('MCP upstream must be an HTTP or HTTPS endpoint');
  const request = upstream.protocol === 'https:' ? https.request : http.request;
  const json = (res, status, payload) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  const server = http.createServer(async (req, res) => {
    if (!trustedOrigin(req.headers.origin)) {
      json(res, 403, rpcError(null, -32600, 'MCP proxy rejects non-local browser origins'));
      return;
    }
    if (!METHODS.has(req.method)) {
      res.writeHead(405, { allow: 'GET, POST, DELETE' }).end();
      return;
    }

    let message;
    let body;
    try {
      if (req.method === 'POST') {
        body = await readRequest(req);
        try {
          message = JSON.parse(body.toString('utf8'));
        } catch {
          json(res, 400, rpcError(null, -32700, 'Parse error'));
          return;
        }
        if (!message || Array.isArray(message) || typeof message !== 'object') {
          json(res, 400, rpcError(null, -32600, 'Expected one JSON-RPC message'));
          return;
        }
        const verdict = await guard.inspect(message);
        if (verdict.action === 'block') {
          json(res, 200, verdict.response);
          return;
        }
      }
      if (res.destroyed) return;
      const headers = { 'accept-encoding': 'identity' };
      for (const name of REQUEST_HEADERS) {
        if (req.headers[name] !== undefined) headers[name] = req.headers[name];
      }
      if (body) {
        headers['content-type'] ||= 'application/json';
        headers['content-length'] = body.length;
      }
      const proxied = request(upstream, { method: req.method, headers }, (upstreamRes) => {
        if (res.destroyed) return upstreamRes.destroy();
        res.writeHead(upstreamRes.statusCode || 502, responseHeaders(upstreamRes.headers));
        res.flushHeaders();
        pipeline(upstreamRes, res, () => {});
      });
      res.once('close', () => { if (!res.writableFinished) proxied.destroy(); });
      proxied.once('error', () => {
        if (!res.destroyed && !res.headersSent) json(res, 502, rpcError(message?.id ?? null, -32003, 'MCP upstream unavailable'));
        else if (!res.destroyed) res.destroy();
      });
      proxied.end(body);
    } catch (error) {
      if (!res.destroyed && !res.headersSent) {
        json(res, error.status || 500, rpcError(message?.id ?? null, -32603, error.status ? error.message : 'MCP guard failed'));
      }
    }
  });
  server.timeout = 0;
  return server;
}

module.exports = { createHttpProxy };
