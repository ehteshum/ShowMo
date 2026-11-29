import dns from 'node:dns/promises';
import net from 'node:net';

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

function corsHeaders(origin = '*') {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
  };
}

function resolveAllowedOrigin(request) {
  const configured = (process.env.ALLOWED_ORIGIN || '*').trim();
  if (configured === '*') return '*';
  const allowed = configured.split(',').map((s) => s.trim()).filter(Boolean);
  const reqOrigin = request.headers.get('origin') || '';
  if (allowed.includes(reqOrigin)) return reqOrigin;
  return null;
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

async function fetchWithPublicRedirects(targetUrl, method, headers, signal, maxRedirects = 6) {
  let currentUrl = targetUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }
    await assertPublicHost(parsed.hostname);

    const res = await fetch(parsed.toString(), {
      method,
      headers,
      redirect: 'manual',
      signal,
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (location) {
        await res.body?.cancel().catch(() => {});
        if (hop === maxRedirects) {
          throw new Error('Too many redirects');
        }
        currentUrl = new URL(location, parsed).toString();
        continue;
      }
    }

    return { res, finalUrl: parsed.toString() };
  }
  throw new Error('Too many redirects');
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

export default {
  async fetch(request) {
    const allowedOrigin = resolveAllowedOrigin(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(allowedOrigin || '*'),
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 });
    }

    if (allowedOrigin === null) {
      return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    const reqUrl = new URL(request.url);
    const target = reqUrl.searchParams.get('url');

    if (!target) {
      return new Response(JSON.stringify({ status: 'ok', service: 'showmo-vercel-proxy' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...corsHeaders(allowedOrigin),
        },
      });
    }

    let parsedTarget;
    try {
      parsedTarget = new URL(target);
    } catch {
      return new Response(JSON.stringify({ error: 'Invalid url parameter' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(allowedOrigin) },
      });
    }

    if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
      return new Response(JSON.stringify({ error: 'Unsupported protocol' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(allowedOrigin) },
      });
    }

    const encodedHeaders = reqUrl.searchParams.get('h') || '';
    const customHeaders = parseEncodedHeaders(encodedHeaders);
    const range = request.headers.get('range');
    if (range) customHeaders.Range = range;
    if (!customHeaders['User-Agent'] && !customHeaders['user-agent']) {
      customHeaders['User-Agent'] = DEFAULT_UA;
    }

    try {
      const { res: upstreamRes, finalUrl } = await fetchWithPublicRedirects(
        target,
        request.method,
        customHeaders,
        request.signal
      );

      const outHeaders = new Headers(corsHeaders(allowedOrigin));
      for (const key of ['content-type', 'content-range', 'accept-ranges', 'cache-control']) {
        const val = upstreamRes.headers.get(key);
        if (val) outHeaders.set(key, val);
      }
      if (!outHeaders.has('cache-control')) {
        outHeaders.set('cache-control', 'no-store');
      }

      const shouldRewrite = reqUrl.searchParams.get('rewrite') === '1';
      const contentType = upstreamRes.headers.get('content-type') || '';

      if (
        request.method === 'GET' &&
        shouldRewrite &&
        upstreamRes.status < 400 &&
        (isHlsPlaylist(finalUrl, contentType) || isHlsPlaylist(target, contentType))
      ) {
        const text = await upstreamRes.text();
        const proto = (request.headers.get('x-forwarded-proto') || reqUrl.protocol.replace(':', '') || 'https')
          .split(',')[0]
          .trim();
        const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || reqUrl.host;
        const publicOrigin = `${proto}://${host}`;
        const rewritten = rewriteM3u8Manifest(text, finalUrl, publicOrigin, encodedHeaders);
        return new Response(rewritten, {
          status: upstreamRes.status,
          headers: outHeaders,
        });
      }

      // fetch() auto-decompresses encoded bodies, so only forward Content-Length if uncompressed.
      const contentLength = upstreamRes.headers.get('content-length');
      const hasEncoding = upstreamRes.headers.has('content-encoding');
      if (contentLength && !hasEncoding) {
        outHeaders.set('content-length', contentLength);
      }

      return new Response(request.method === 'HEAD' ? null : upstreamRes.body, {
        status: upstreamRes.status,
        headers: outHeaders,
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message || 'Upstream fetch failed' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(allowedOrigin) },
      });
    }
  },
};
