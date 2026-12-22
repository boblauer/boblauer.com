import { createRemoteJWKSet, jwtVerify } from 'jose';

interface Env {
  ASSETS: Fetcher;
  YEARBOOKS: R2Bucket;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  // Local development only: set to "true" in .dev.vars to skip the Access check on localhost.
  DEV_SKIP_ACCESS?: string;
}

// File keys include a content hash, so a given URL never changes.
// "private" keeps shared caches from storing what sits behind Access.
const FILE_CACHE_CONTROL = 'private, max-age=31536000, immutable';

// The site's one address. Other hostnames routed to this Worker redirect here.
const CANONICAL_HOST = 'yearbook.boblauer.com';
const ALIAS_HOSTS = new Set(['yearbooks.boblauer.com']);

// Access's public signing keys. jose caches them and refetches when it meets a key it
// doesn't know, which covers Cloudflare rotating them.
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    // Send the alias to the real address, keeping the path, so there's one login and one
    // set of links. This happens before the login check, and the redirect gives nothing away.
    if (ALIAS_HOSTS.has(url.hostname)) {
      url.hostname = CANONICAL_HOST;
      return Response.redirect(url.toString(), 301);
    }

    if (!(await isAuthorized(request, env, url))) {
      return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
    }

    if (url.pathname.startsWith('/files/')) {
      return serveFromBucket(request, env, decodeURIComponent(url.pathname.slice('/files/'.length)));
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

// Cloudflare Access already stops anyone who isn't logged in. This checks the signed token
// Access attaches to each request too, so the yearbooks stay private even if the Access app
// is ever removed or misconfigured. Without ACCESS_AUD set, every request is refused.
async function isAuthorized(request: Request, env: Env, url: URL): Promise<boolean> {
  if (env.DEV_SKIP_ACCESS === 'true' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    return true;
  }

  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;

  jwks ??= createRemoteJWKSet(new URL('/cdn-cgi/access/certs', env.ACCESS_TEAM_DOMAIN));
  try {
    await jwtVerify(token, jwks, {
      issuer: env.ACCESS_TEAM_DOMAIN,
      audience: env.ACCESS_AUD,
      algorithms: ['RS256'],
    });
    return true;
  } catch {
    return false;
  }
}

async function serveFromBucket(request: Request, env: Env, key: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  if (!/^(pdf|thumb)\/[^/]+$/.test(key) || key.includes('..')) {
    return new Response('Not found', { status: 404 });
  }

  // PDF viewers read big files in pieces, so ranges matter here.
  const object = await env.YEARBOOKS.get(key, {
    onlyIf: request.headers,
    range: request.headers,
  });
  if (!object) {
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', FILE_CACHE_CONTROL);
  headers.set('accept-ranges', 'bytes');
  if (key.startsWith('pdf/')) {
    // pdf/1969.<hash>.pdf opens in the browser, and saves as 1969.pdf.
    const name = key.slice('pdf/'.length).replace(/\.[0-9a-f]{10}(\.pdf)$/, '$1');
    headers.set('content-disposition', `inline; filename="${name.replace(/"/g, '')}"`);
  }

  // A conditional request whose condition failed comes back without a body.
  if (!('body' in object)) {
    return new Response(null, { status: 304, headers });
  }

  // R2 always reports the byte range it returned, so only answer 206 when one was asked for.
  if (request.headers.has('range') && object.range) {
    const { offset, length } = resolveRange(object.range, object.size);
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
    return new Response(request.method === 'HEAD' ? null : object.body, { status: 206, headers });
  }

  return new Response(request.method === 'HEAD' ? null : object.body, { headers });
}

function resolveRange(range: R2Range, size: number): { offset: number; length: number } {
  if ('suffix' in range && range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = 'offset' in range && range.offset !== undefined ? range.offset : 0;
  const length = 'length' in range && range.length !== undefined ? range.length : size - offset;
  return { offset, length };
}
