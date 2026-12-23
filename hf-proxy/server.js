const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const zlib = require('zlib');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 7860;
const HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const ALLOWED_HEADER_KEYS = new Set([
  'user-agent',
  'referer',
  'origin',
  'cookie',
  'authorization',
  'accept',
  'accept-language',
  'range',
  'x-playback-session-id',
]);

function resolveAllowedOrigin(req) {
  const configured = (process.env.ALLOWED_ORIGIN || '*').trim();
  if (configured === '*') return '*';
  const allowed = configured.split(',').map((s) => s.trim()).filter(Boolean);
  const reqOrigin = req.headers.origin || '';
  if (allowed.includes(reqOrigin)) return reqOrigin;
  return null;
}

function corsHeaders(origin = '*') {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
  };
}

function sendJson(res, status, data, origin = '*') {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(origin),
  });
  res.end(JSON.stringify(data));
}

function parseEncodedHeaders(encoded) {
  if (!encoded) return {};
  try {
    const json = Buffer.from(encoded, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    const sanitized = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && ALLOWED_HEADER_KEYS.has(key.toLowerCase())) {
        sanitized[key] = value;
      }
    }
    return sanitized;
  } catch {
    return {};
  }
}

function isPrivateIp(ip) {
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80:')
    );
  }
  return true;
}

async function assertPublicHost(hostname) {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    throw new Error('Blocked private host');
  }
  if (net.isIP(lower)) {
    if (isPrivateIp(lower)) throw new Error('Blocked private IP');
    return;
  }
  const records = await dns.lookup(lower, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error('Blocked private network resolution');
  }
}

function requestWithRedirects(targetUrl, method = 'GET', headers = {}, redirectsLeft = 6) {
  return (async () => {
    let currentUrl = targetUrl;
    for (let hop = 0; hop <= redirectsLeft; hop++) {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        throw new Error(`Invalid URL: ${currentUrl}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
      }

      await assertPublicHost(parsed.hostname);

      const result = await new Promise((resolve, reject) => {
        const client = parsed.protocol === 'https:' ? https : http;
        const reqHeaders = {
          'User-Agent': DEFAULT_UA,
          ...headers,
        };
        const req = client.request(
          parsed,
          { method, headers: reqHeaders, timeout: 20000 },
          (upstreamRes) => resolve({ upstreamRes, finalUrl: parsed.toString() })
        );
        req.on('timeout', () => req.destroy(new Error('Upstream request timed out')));
        req.on('error', reject);
        req.end();
      });

      const status = result.upstreamRes.statusCode || 500;
      const loc = result.upstreamRes.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && loc) {
        result.upstreamRes.resume();
        if (hop === redirectsLeft) {
          throw new Error('Too many redirects');
        }
        currentUrl = new URL(loc, parsed).toString();
        continue;
      }

      return result;
    }
    throw new Error('Too many redirects');
  })();
}

function readStreamBuffer(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function decodeTextBody(buf, contentEncoding = '') {
  const enc = contentEncoding.toLowerCase();
  if (enc.includes('gzip')) return zlib.gunzipSync(buf).toString('utf8');
  if (enc.includes('deflate')) return zlib.inflateSync(buf).toString('utf8');
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf).toString('utf8');
  return buf.toString('utf8');
}

function isHlsPlaylist(targetUrl, contentType = '', text = '') {
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes('mpegurl')) return true;
  if (/\.m3u8?(\?|$)/i.test(targetUrl)) return true;
  return text.trimStart().startsWith('#EXTM3U');
}

function makeProxyHref(publicOrigin, targetUrl, encodedHeaders) {
  const params = new URLSearchParams({ url: targetUrl, rewrite: '1' });
  if (encodedHeaders) params.set('h', encodedHeaders);
  return `${publicOrigin}/?${params.toString()}`;
}

function rewriteM3u8Manifest(manifestText, baseUrl, publicOrigin, encodedHeaders) {
  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_match, rawUri) => {
          try {
            const abs = new URL(rawUri, baseUrl).toString();
            if (/^https?:\/\//i.test(abs)) {
              return `URI="${makeProxyHref(publicOrigin, abs, encodedHeaders)}"`;
            }
          } catch {
            // Keep original URI
          }
          return `URI="${rawUri}"`;
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        if (/^https?:\/\//i.test(abs)) {
          return makeProxyHref(publicOrigin, abs, encodedHeaders);
        }
      } catch {
        // Keep original line
      }
      return line;
    })
    .join('\n');
}

function getPublicOrigin(req) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = protoHeader ? String(protoHeader).split(',')[0].trim() : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

async function handleProxy(req, reqUrl, res, allowedOrigin) {
  const target = reqUrl.searchParams.get('url');
  if (!target) {
    sendJson(res, 200, { status: 'ok', service: 'showmo-hf-proxy' }, allowedOrigin);
    return;
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(target);
  } catch {
    sendJson(res, 400, { error: 'Invalid url parameter' }, allowedOrigin);
    return;
  }

  if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
    sendJson(res, 400, { error: 'Unsupported protocol' }, allowedOrigin);
    return;
  }

  const encodedHeaders = reqUrl.searchParams.get('h') || '';
  const customHeaders = parseEncodedHeaders(encodedHeaders);
  if (req.headers.range) {
    customHeaders.Range = req.headers.range;
  }
  const shouldRewrite = reqUrl.searchParams.get('rewrite') === '1';
  if (shouldRewrite) {
    customHeaders['Accept-Encoding'] = 'identity';
  }

  try {
    const { upstreamRes, finalUrl } = await requestWithRedirects(target, req.method, customHeaders);
    const outHeaders = { ...corsHeaders(allowedOrigin) };

    for (const key of ['content-type', 'content-range', 'accept-ranges', 'cache-control']) {
      if (upstreamRes.headers[key]) {
        outHeaders[key] = upstreamRes.headers[key];
      }
    }
    if (!outHeaders['cache-control']) {
      outHeaders['cache-control'] = 'no-store';
    }

    const contentType = upstreamRes.headers['content-type'] || '';
    const statusCode = upstreamRes.statusCode || 200;
    if (req.method === 'GET' && shouldRewrite && statusCode < 400 && isHlsPlaylist(finalUrl, contentType)) {
      const rawBuf = await readStreamBuffer(upstreamRes);
      const text = decodeTextBody(rawBuf, upstreamRes.headers['content-encoding'] || '');
      const rewritten = rewriteM3u8Manifest(text, finalUrl, getPublicOrigin(req), encodedHeaders);
      res.writeHead(statusCode, outHeaders);
      res.end(rewritten);
      return;
    }

    const contentLength = upstreamRes.headers['content-length'];
    const contentEncoding = upstreamRes.headers['content-encoding'];
    if (contentEncoding) {
      outHeaders['content-encoding'] = contentEncoding;
    }
    if (contentLength) {
      outHeaders['content-length'] = contentLength;
    }

    res.writeHead(upstreamRes.statusCode || 200, outHeaders);
    if (req.method === 'HEAD') {
      upstreamRes.resume();
      res.end();
      return;
    }

    upstreamRes.pipe(res);
    const cleanup = () => {
      if (!upstreamRes.destroyed) upstreamRes.destroy();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 502, { error: err.message || 'Upstream fetch failed' }, allowedOrigin);
    } else {
      res.end();
    }
  }
}

async function handleRequest(req, res) {
  const allowedOrigin = resolveAllowedOrigin(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(allowedOrigin || '*'));
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }

  if (allowedOrigin === null) {
    sendJson(res, 403, { error: 'Origin not allowed' }, '*');
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (reqUrl.pathname === '/health') {
    sendJson(res, 200, { status: 'ok', service: 'showmo-hf-proxy' }, allowedOrigin);
    return;
  }

  if (reqUrl.pathname === '/' || reqUrl.pathname === '/api/proxy') {
    await handleProxy(req, reqUrl, res, allowedOrigin);
    return;
  }

  sendJson(res, 404, { error: 'Not found' }, allowedOrigin);
}

// Malformed URLs (e.g. "/%", "//" or a null byte) are the client's mistake, not a server fault.
function isBadRequestError(err) {
  return err instanceof URIError || err?.code === 'ERR_INVALID_URL' || err?.code === 'ERR_INVALID_ARG_VALUE';
}

const server = http.createServer((req, res) => {
  // One failed request must never take the whole process down.
  handleRequest(req, res).catch((err) => {
    const badRequest = isBadRequestError(err);
    if (!badRequest) console.error('Request failed:', err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, badRequest ? 400 : 500, { error: badRequest ? 'Bad request' : 'Internal server error' }, '*');
  });
});

server.listen(PORT, HOST, () => {
  console.log(`ShowMo HF proxy listening on http://${HOST}:${PORT}`);
});
