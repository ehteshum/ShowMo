const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const DEFAULT_PLAYLIST_URL = 'https://himelop.short.gy/playlist.m3u';
const PUBLIC_DIR = path.join(__dirname, 'public');
const WORKER_PROXY_URL = (process.env.WORKER_PROXY_URL || '').trim().replace(/\/+$/, '');
const FALLBACK_PROXY_URLS = (process.env.FALLBACK_PROXY_URL || process.env.HF_PROXY_URL || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const DISABLE_SERVER_PROXY = /^(1|true|yes)$/i.test((process.env.DISABLE_SERVER_PROXY || '').trim());

const allowedStreamHosts = new Set();
let lastPlaylistSeedAt = 0;
let cachedPlaylistText = '';
let cachedPlaylistAt = 0;

const HIDDEN_CATEGORIES = new Set(["hop's premium playlist"]);
const ALWAYS_ALLOWED_CDN_SUFFIXES = ['.akamaized.net', '.akamaihd.net', '.akamaistream.net'];

function isAllowedStreamHost(hostname) {
  const lower = hostname.toLowerCase();
  if (allowedStreamHosts.has(lower)) return true;
  return ALWAYS_ALLOWED_CDN_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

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

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Type');
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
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
    return lower === '::' || lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
  }
  return true;
}

async function assertPublicHost(hostname) {
  const lower = hostname.toLowerCase();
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

function registerHostsFromText(text) {
  const matches = text.match(/https?:\/\/[^\s"'<>|]+/gi) || [];
  for (const raw of matches) {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (host) allowedStreamHosts.add(host);
    } catch {
      // Ignore malformed URLs in manifests
    }
  }
}

async function requestWithRedirects(targetUrl, headers = {}, redirectsLeft = 6, trackHost = false) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid URL: ${targetUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }

  await assertPublicHost(parsed.hostname);
  if (trackHost) {
    allowedStreamHosts.add(parsed.hostname.toLowerCase());
  }

  return new Promise((resolve, reject) => {
    const client = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ...headers,
    };

    const req = client.request(
      parsed,
      {
        method: 'GET',
        headers: reqHeaders,
        timeout: 15000,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 500;
        if ([301, 302, 303, 307, 308].includes(status) && upstreamRes.headers.location) {
          upstreamRes.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Too many redirects'));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(upstreamRes.headers.location, parsed).toString();
          } catch {
            reject(new Error('Invalid redirect from upstream'));
            return;
          }
          requestWithRedirects(nextUrl, headers, redirectsLeft - 1, trackHost).then(resolve, reject);
          return;
        }
        resolve({ upstreamRes, finalUrl: parsed.toString() });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Upstream request timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}

function readStreamText(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

async function handlePlaylistApi(_reqUrl, res) {
  const target = DEFAULT_PLAYLIST_URL;
  try {
    const { upstreamRes, finalUrl } = await requestWithRedirects(target, {
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    });
    const status = upstreamRes.statusCode || 500;
    const text = await readStreamText(upstreamRes);

    if (status < 200 || status >= 300) {
      sendJson(res, 502, {
        error: `Playlist source returned HTTP ${status}`,
        sourceUrl: finalUrl,
      });
      return;
    }

    registerHostsFromText(text);
    cachedPlaylistText = text;
    cachedPlaylistAt = Date.now();

    sendJson(res, 200, {
      playlist: text,
      sourceUrl: finalUrl,
      etag: upstreamRes.headers.etag || null,
      workerProxyUrl: WORKER_PROXY_URL,
      fallbackProxyUrl: FALLBACK_PROXY_URLS[0] || '',
      fallbackProxyUrls: FALLBACK_PROXY_URLS,
      serverProxyDisabled: DISABLE_SERVER_PROXY,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendJson(res, 502, {
      error: err.message || 'Failed to fetch playlist',
      sourceUrl: target,
    });
  }
}

async function seedAllowedHostsIfNeeded(force = false) {
  const now = Date.now();
  if (!force && allowedStreamHosts.size > 0) return;
  if (force && now - lastPlaylistSeedAt < 60000) return;
  lastPlaylistSeedAt = now;
  try {
    const { upstreamRes } = await requestWithRedirects(DEFAULT_PLAYLIST_URL);
    const text = await readStreamText(upstreamRes);
    registerHostsFromText(text);
    cachedPlaylistText = text;
    cachedPlaylistAt = Date.now();
  } catch {
    // Ignore seed failure; /api/playlist will retry
  }
}

function slugifyChannelName(name) {
  const clean = (name || '')
    .replace(/&amp;/gi, 'and')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'channel';
}

function parseM3uChannelsForVlc(content) {
  const lines = content.split(/\r?\n/);
  const channels = [];
  const usedSlugs = new Map();
  let pending = { name: '', group: 'General', headers: {} };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const body = line.slice(8);
      let inQuotes = false;
      let commaIndex = -1;
      for (let i = 0; i < body.length; i++) {
        if (body[i] === '"') inQuotes = !inQuotes;
        else if (body[i] === ',' && !inQuotes) {
          commaIndex = i;
          break;
        }
      }
      const attrPart = commaIndex >= 0 ? body.slice(0, commaIndex) : body;
      const titlePart = commaIndex >= 0 ? body.slice(commaIndex + 1).trim() : '';
      const attrs = {};
      const regex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
      let match;
      while ((match = regex.exec(attrPart)) !== null) {
        attrs[match[1].toLowerCase()] = match[2];
      }
      pending.name = titlePart || attrs['tvg-name'] || 'Untitled Channel';
      pending.group = attrs['group-title'] || 'General';
      continue;
    }

    if (line.startsWith('#EXTHTTP:')) {
      try {
        const parsed = JSON.parse(line.slice(9));
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') pending.headers[k] = v;
        }
      } catch {
        // Ignore malformed #EXTHTTP
      }
      continue;
    }

    if (line.startsWith('#EXTVLCOPT:')) {
      const opt = line.slice(11);
      const eqIdx = opt.indexOf('=');
      if (eqIdx > 0) {
        const k = opt.slice(0, eqIdx).trim().toLowerCase();
        const v = opt.slice(eqIdx + 1).trim();
        if (k === 'http-user-agent') pending.headers['User-Agent'] = v;
        if (k === 'http-referrer') pending.headers['Referer'] = v;
        if (k === 'http-origin') pending.headers['Origin'] = v;
      }
      continue;
    }

    if (line.startsWith('#')) continue;

    if (/^https?:\/\//i.test(line)) {
      const pipeIdx = line.indexOf('|');
      const cleanUrl = pipeIdx >= 0 ? line.slice(0, pipeIdx).trim() : line;
      if (pipeIdx >= 0) {
        const rawParams = line.slice(pipeIdx + 1).trim();
        for (const pair of rawParams.split('&')) {
          const eqIdx = pair.indexOf('=');
          if (eqIdx > 0) {
            const hk = decodeURIComponent(pair.slice(0, eqIdx).trim());
            const hv = decodeURIComponent(pair.slice(eqIdx + 1).trim());
            if (hk && hv) pending.headers[hk] = hv;
          }
        }
      }
      const group = (pending.group || 'General').trim();
      if (!HIDDEN_CATEGORIES.has(group.toLowerCase())) {
        const channelName = pending.name || `Channel ${channels.length + 1}`;
        const baseSlug = slugifyChannelName(channelName);
        const seenCount = (usedSlugs.get(baseSlug) || 0) + 1;
        usedSlugs.set(baseSlug, seenCount);
        const shareKey = seenCount === 1 ? baseSlug : `${baseSlug}-${seenCount}`;
        channels.push({
          name: channelName,
          shareKey,
          url: cleanUrl,
          headers: pending.headers,
        });
      }
      pending = { name: '', group: 'General', headers: {} };
    }
  }
  return channels;
}

function getHeaderCI(headers, keyLower) {
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === keyLower && v) return v;
  }
  return '';
}

async function handleVlcM3uApi(req, reqUrl, res) {
  let rawSlug = reqUrl.searchParams.get('ch') || '';
  if (!rawSlug && reqUrl.pathname.startsWith('/api/vlc/')) {
    rawSlug = decodeURIComponent(reqUrl.pathname.slice('/api/vlc/'.length)).replace(/\.m3u$/i, '');
  }
  const slug = rawSlug.trim().toLowerCase();
  if (!slug) {
    sendJson(res, 400, { error: 'Missing channel slug' });
    return;
  }

  try {
    if (!cachedPlaylistText || Date.now() - cachedPlaylistAt > 30000) {
      const { upstreamRes } = await requestWithRedirects(DEFAULT_PLAYLIST_URL, {
        'Cache-Control': 'no-cache',
      });
      const text = await readStreamText(upstreamRes);
      registerHostsFromText(text);
      cachedPlaylistText = text;
      cachedPlaylistAt = Date.now();
    }

    const channels = parseM3uChannelsForVlc(cachedPlaylistText);
    const channel =
      channels.find((ch) => ch.shareKey === slug) ||
      channels.find((ch) => ch.name.toLowerCase() === slug);

    if (!channel) {
      sendJson(res, 404, { error: 'Channel not found' });
      return;
    }

    const lines = ['#EXTM3U', `#EXTINF:-1,${channel.name}`];
    const ua = getHeaderCI(channel.headers, 'user-agent');
    const ref = getHeaderCI(channel.headers, 'referer');
    if (ua) lines.push(`#EXTVLCOPT:http-user-agent=${ua}`);
    if (ref) lines.push(`#EXTVLCOPT:http-referrer=${ref}`);
    lines.push(channel.url);
    const body = `${lines.join('\n')}\n`;

    setCorsHeaders(res);
    res.writeHead(200, {
      'Content-Type': 'audio/x-mpegurl; charset=utf-8',
      'Content-Disposition': `inline; filename="${channel.shareKey}.m3u"`,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    sendJson(res, 502, { error: err.message || 'Failed to build VLC playlist' });
  }
}

function isManifestResponse(targetUrl, contentType = '') {
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes('mpegurl') || lowerCt.includes('dash+xml') || lowerCt.includes('xml')) {
    return true;
  }
  return /\.(m3u8?|mpd)(\?|$)/i.test(targetUrl);
}

function isHlsPlaylist(targetUrl, contentType = '', text = '') {
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes('mpegurl')) return true;
  if (/\.m3u8?(\?|$)/i.test(targetUrl)) return true;
  return text.trimStart().startsWith('#EXTM3U');
}

function getPublicOrigin(req) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = protoHeader ? String(protoHeader).split(',')[0].trim() : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function makeProxyHref(publicOrigin, targetUrl, encodedHeaders) {
  const params = new URLSearchParams({ url: targetUrl, rewrite: '1' });
  if (encodedHeaders) params.set('h', encodedHeaders);
  return `${publicOrigin}/api/proxy?${params.toString()}`;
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
              allowedStreamHosts.add(new URL(abs).hostname.toLowerCase());
              return `URI="${makeProxyHref(publicOrigin, abs, encodedHeaders)}"`;
            }
          } catch {
            // Keep original URI if invalid
          }
          return `URI="${rawUri}"`;
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        if (/^https?:\/\//i.test(abs)) {
          allowedStreamHosts.add(new URL(abs).hostname.toLowerCase());
          return makeProxyHref(publicOrigin, abs, encodedHeaders);
        }
      } catch {
        // Keep original line if invalid
      }
      return line;
    })
    .join('\n');
}

async function handleProxyApi(req, reqUrl, res) {
  if (DISABLE_SERVER_PROXY) {
    sendJson(res, 403, { error: 'Server proxy disabled to preserve bandwidth' });
    return;
  }
  const target = reqUrl.searchParams.get('url');
  if (!target) {
    sendJson(res, 400, { error: 'Missing url query parameter' });
    return;
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(target);
  } catch {
    sendJson(res, 400, { error: 'Invalid url query parameter' });
    return;
  }

  await seedAllowedHostsIfNeeded();
  if (!isAllowedStreamHost(parsedTarget.hostname)) {
    await seedAllowedHostsIfNeeded(true);
  }
  if (!isAllowedStreamHost(parsedTarget.hostname)) {
    sendJson(res, 403, { error: 'Host not in playlist allowlist' });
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
    const { upstreamRes, finalUrl } = await requestWithRedirects(target, customHeaders, 6, true);
    setCorsHeaders(res);

    const passHeaders = {};
    for (const name of ['content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges', 'cache-control']) {
      if (upstreamRes.headers[name]) {
        passHeaders[name] = upstreamRes.headers[name];
      }
    }
    if (!passHeaders['cache-control']) {
      passHeaders['cache-control'] = 'no-store';
    }

    if (
      req.method === 'GET' &&
      (upstreamRes.statusCode || 500) < 400 &&
      !upstreamRes.headers['content-encoding'] &&
      isManifestResponse(finalUrl, passHeaders['content-type'])
    ) {
      let manifestText = await readStreamText(upstreamRes);
      registerHostsFromText(manifestText);
      if (shouldRewrite && isHlsPlaylist(finalUrl, passHeaders['content-type'], manifestText)) {
        manifestText = rewriteM3u8Manifest(manifestText, finalUrl, getPublicOrigin(req), encodedHeaders);
      }
      delete passHeaders['content-length'];
      res.writeHead(upstreamRes.statusCode || 200, passHeaders);
      res.end(manifestText);
      return;
    }

    res.writeHead(upstreamRes.statusCode || 200, passHeaders);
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
      sendJson(res, 502, { error: err.message || 'Proxy error' });
    } else {
      res.end();
    }
  }
}

function handleStaticFile(reqUrl, res) {
  let pathname = decodeURIComponent(reqUrl.pathname);
  if (pathname === '/') pathname = '/index.html';

  const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? 'Not found' : 'Internal server error');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (reqUrl.pathname === '/health') {
    sendJson(res, 200, { status: 'ok', service: 'showmo' });
    return;
  }

  if (reqUrl.pathname === '/api/playlist') {
    await handlePlaylistApi(reqUrl, res);
    return;
  }

  if (reqUrl.pathname === '/api/vlc' || reqUrl.pathname.startsWith('/api/vlc/')) {
    await handleVlcM3uApi(req, reqUrl, res);
    return;
  }

  if (reqUrl.pathname === '/api/proxy' || (reqUrl.pathname === '/' && reqUrl.searchParams.has('url'))) {
    await handleProxyApi(req, reqUrl, res);
    return;
  }

  handleStaticFile(reqUrl, res);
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
    sendJson(res, badRequest ? 400 : 500, { error: badRequest ? 'Bad request' : 'Internal server error' });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Minimal M3U Player running at http://${HOST}:${PORT}`);
});
