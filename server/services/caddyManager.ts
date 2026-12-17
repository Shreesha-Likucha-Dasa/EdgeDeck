import http from 'node:http';
import https from 'node:https';
import path from 'path';
import { serverConfig } from '../config.ts';
import { PaasApp } from '../types.ts';
import { resolveSafeAppDir } from './pm2Manager.ts';

interface CaddyHttpResponse {
  ok: boolean;
  status: number;
  body: string;
}

/**
 * Uses node:http directly instead of global fetch (undici) so requests to Caddy's
 * Admin API do not attach browser-like `sec-fetch-mode: cors` headers that Caddy
 * rejects with 403 Forbidden.
 */
function caddyRequest(method: string, urlStr: string, payload?: unknown): Promise<CaddyHttpResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'https:' ? https : http;
    const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: Record<string, string | number> = {
      Accept: 'application/json',
    };
    if (bodyStr !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = transport.request(
      parsed,
      { method, headers, timeout: 5000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const status = res.statusCode || 500;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Caddy Admin API request timed out (${method} ${urlStr})`));
    });
    req.on('error', reject);
    if (bodyStr !== undefined) {
      req.write(bodyStr);
    }
    req.end();
  });
}

function routeId(appId: string): string {
  return `edgedeck-${appId}`;
}

function normalizePath(routePath: string): string {
  const clean = routePath.trim().replace(/\/+$/, '');
  return clean.startsWith('/') ? clean : `/${clean}`;
}

export function buildCaddyRouteConfig(app: PaasApp): Record<string, unknown> {
  const basePath = normalizePath(app.routePath);
  const matchPaths = basePath === '/' ? ['/*'] : [basePath, `${basePath}/*`];

  if (app.runtime === 'React Static') {
    const distRoot = path.join(resolveSafeAppDir(app.name), 'dist');
    const handlers: Record<string, unknown>[] = [];

    if (basePath !== '/') {
      handlers.push({
        handler: 'rewrite',
        strip_path_prefix: basePath,
      });
    }

    handlers.push({
      handler: 'rewrite',
      uri: '{http.matchers.file.relative}',
    });

    handlers.push({
      handler: 'file_server',
      root: distRoot,
    });

    return {
      '@id': routeId(app.id),
      match: [{ path: matchPaths }],
      handle: [
        {
          handler: 'subroute',
          routes: [
            {
              handle: [
                ...(basePath !== '/'
                  ? [{ handler: 'rewrite', strip_path_prefix: basePath }]
                  : []),
                {
                  handler: 'subroute',
                  routes: [
                    {
                      match: [
                        {
                          file: {
                            root: distRoot,
                            try_files: ['{http.request.uri.path}', '{http.request.uri.path}/', '/index.html'],
                          },
                        },
                      ],
                      handle: [
                        {
                          handler: 'rewrite',
                          uri: '{http.matchers.file.relative}',
                        },
                      ],
                    },
                    {
                      handle: [
                        {
                          handler: 'file_server',
                          root: distRoot,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
  }

  if (app.stripPrefix && basePath !== '/') {
    return {
      '@id': routeId(app.id),
      match: [{ path: matchPaths }],
      handle: [
        {
          handler: 'subroute',
          routes: [
            {
              match: [{ path: [basePath] }],
              handle: [{ handler: 'rewrite', uri: '/' }],
            },
            {
              handle: [{ handler: 'rewrite', strip_path_prefix: basePath }],
            },
            {
              handle: [
                {
                  handler: 'reverse_proxy',
                  upstreams: [{ dial: `127.0.0.1:${app.internalPort}` }],
                },
              ],
            },
          ],
        },
      ],
    };
  }

  return {
    '@id': routeId(app.id),
    match: [{ path: matchPaths }],
    handle: [
      {
        handler: 'reverse_proxy',
        upstreams: [{ dial: `127.0.0.1:${app.internalPort}` }],
      },
    ],
  };
}

async function resolveActiveCaddyServerName(): Promise<string> {
  try {
    const res = await caddyRequest('GET', `${serverConfig.caddyAdminUrl}/config/apps/http/servers`);
    if (res.ok) {
      const servers = JSON.parse(res.body) as Record<string, unknown>;
      const keys = Object.keys(servers || {});
      if (keys.includes(serverConfig.caddyServerName)) {
        return serverConfig.caddyServerName;
      }
      if (keys.length > 0) {
        return keys[0];
      }
    }
  } catch {
    // Ignore if Caddy Admin API is offline
  }
  return serverConfig.caddyServerName;
}

async function applyRoutesToCaddy(
  newRoutes: Record<string, unknown>[],
  replaceIds: Set<string>
): Promise<{ synced: boolean; count: number; detail?: string }> {
  try {
    const serverName = await resolveActiveCaddyServerName();
    const routesUrl = `${serverConfig.caddyAdminUrl}/config/apps/http/servers/${encodeURIComponent(serverName)}/routes`;

    const existingRes = await caddyRequest('GET', routesUrl);
    if (existingRes.status === 404) {
      const createRes = await caddyRequest('PUT', routesUrl, newRoutes);
      if (!createRes.ok) {
        const detail = `Caddy route create failed (${createRes.status}): ${createRes.body}`;
        console.warn(`[edgedeck] ${detail}`);
        return { synced: false, count: 0, detail };
      }
      return { synced: true, count: newRoutes.length };
    }

    if (!existingRes.ok) {
      const detail = `Caddy server "${serverName}" routes endpoint (${routesUrl}) returned ${existingRes.status}: ${existingRes.body}`;
      console.warn(`[edgedeck] ${detail}`);
      return { synced: false, count: 0, detail };
    }

    const existingRoutes = (JSON.parse(existingRes.body) as Record<string, unknown>[]) || [];
    const preservedRoutes = existingRoutes.filter((r) => !replaceIds.has(String(r['@id'] || '')));
    // Insert app routes before any catch-all dashboard fallback route at index 0
    const updatedRoutes = [...newRoutes, ...preservedRoutes];

    // Caddy's Admin API rejects PUT when `routes` already exists (409/400); PATCH replaces the array.
    const patchRes = await caddyRequest('PATCH', routesUrl, updatedRoutes);

    if (!patchRes.ok) {
      const detail = `Caddy route update failed (${patchRes.status}): ${patchRes.body}`;
      console.warn(`[edgedeck] ${detail}`);
      return { synced: false, count: 0, detail };
    }

    return { synced: true, count: newRoutes.length };
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Caddy Admin API unreachable at localhost:2019';
    console.warn(`[edgedeck] ${detail}`);
    return { synced: false, count: 0, detail };
  }
}

export async function upsertCaddyRoute(app: PaasApp): Promise<{ synced: boolean; detail?: string }> {
  const id = routeId(app.id);
  const routePayload = buildCaddyRouteConfig(app);

  // Clean up any stale route with the same @id before patching the routes array
  await caddyRequest('DELETE', `${serverConfig.caddyAdminUrl}/id/${encodeURIComponent(id)}`).catch(() => undefined);

  const res = await applyRoutesToCaddy([routePayload], new Set([id]));
  return res.synced ? { synced: true } : { synced: false, detail: res.detail };
}

export async function syncAllCaddyRoutes(apps: PaasApp[]): Promise<{ synced: boolean; count: number; detail?: string }> {
  if (!apps.length) return { synced: true, count: 0 };
  const appRoutes = apps.map((app) => buildCaddyRouteConfig(app));
  const replaceIds = new Set(apps.map((app) => routeId(app.id)));
  return applyRoutesToCaddy(appRoutes, replaceIds);
}

export async function removeCaddyRoute(appId: string): Promise<void> {
  const id = routeId(appId);
  try {
    await caddyRequest('DELETE', `${serverConfig.caddyAdminUrl}/id/${encodeURIComponent(id)}`);
  } catch {
    // Best-effort cleanup if Caddy Admin API is unavailable
  }
}
