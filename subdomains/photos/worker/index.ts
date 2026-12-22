import { createRemoteJWKSet, jwtVerify } from 'jose';

interface Env {
  ASSETS: Fetcher;
  PHOTOS: R2Bucket;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  // Comma-separated emails that get the editing tools. Set with `wrangler secret put ADMIN_EMAILS`.
  ADMIN_EMAILS?: string;
  // Local development only: set to "true" in .dev.vars to skip the Access check on localhost.
  DEV_SKIP_ACCESS?: string;
  // Local development only: with DEV_SKIP_ACCESS, also treat the local viewer as an admin.
  DEV_ADMIN?: string;
}

interface Viewer {
  email: string | null;
  admin: boolean;
}

// Image keys include a content hash, so a given URL never changes.
// "private" keeps shared caches from storing what sits behind Access.
const IMAGE_CACHE_CONTROL = 'private, max-age=31536000, immutable';

// Access's public signing keys. jose caches them and refetches when it meets a key it
// doesn't know, which covers Cloudflare rotating them.
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    const viewer = await getViewer(request, env, url);
    if (!viewer) {
      return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
    }

    if (url.pathname === '/api/me') {
      return Response.json({ admin: viewer.admin }, { headers: { 'cache-control': 'private, no-store' } });
    }

    // The editing tools are only served to admins, so other viewers never receive the code.
    if (url.pathname.startsWith('/admin/')) {
      if (!viewer.admin) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
      const res = await env.ASSETS.fetch(request);
      const headers = new Headers(res.headers);
      headers.set('cache-control', 'private, no-cache');
      return new Response(res.body, { status: res.status, headers });
    }

    if (url.pathname.startsWith('/img/')) {
      return serveFromBucket(request, env, url.pathname.slice('/img/'.length));
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

// Cloudflare Access already stops anyone who isn't logged in. This checks the signed token
// Access attaches to each request too, so the photos stay private even if the Access app
// is ever removed or misconfigured. Returns who is viewing, or null to refuse the request.
// The email comes from the verified token, never from a header a client could set.
async function getViewer(request: Request, env: Env, url: URL): Promise<Viewer | null> {
  if (env.DEV_SKIP_ACCESS === 'true' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    return { email: null, admin: env.DEV_ADMIN === 'true' };
  }

  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;

  jwks ??= createRemoteJWKSet(new URL('/cdn-cgi/access/certs', env.ACCESS_TEAM_DOMAIN));
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: env.ACCESS_TEAM_DOMAIN,
      audience: env.ACCESS_AUD,
      algorithms: ['RS256'],
    });
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
    return { email, admin: email !== null && adminEmails(env).has(email) };
  } catch {
    return null;
  }
}

function adminEmails(env: Env): Set<string> {
  return new Set(
    (env.ADMIN_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

async function serveFromBucket(request: Request, env: Env, key: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  if (!key || key.includes('..')) {
    return new Response('Not found', { status: 404 });
  }

  const object = await env.PHOTOS.get(key, {
    onlyIf: request.headers,
    range: request.headers,
  });
  if (!object) {
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', key === 'photos.json' ? 'private, no-cache' : IMAGE_CACHE_CONTROL);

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
