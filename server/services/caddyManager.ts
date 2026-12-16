import path from 'path';
import { serverConfig } from '../config.ts';
import { PaasApp } from '../types.ts';
import { resolveSafeAppDir } from './pm2Manager.ts';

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
    const res = await fetch(`${serverConfig.caddyAdminUrl}/config/apps/http/servers`);
    if (res.ok) {
      const servers = (await res.json()) as Record<string, unknown>;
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

    const existingRes = await fetch(routesUrl);
    if (existingRes.status === 404) {
      const createRes = await fetch(routesUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newRoutes),
      });
      if (!createRes.ok) {
        const msg = await createRes.text().catch(() => '');
        const detail = `Caddy route create failed (${createRes.status}): ${msg}`;
        console.warn(`[edgedeck] ${detail}`);
        return { synced: false, count: 0, detail };
      }
      return { synced: true, count: newRoutes.length };
    }

    if (!existingRes.ok) {
      const detail = `Caddy server "${serverName}" routes endpoint returned ${existingRes.status}`;
      console.warn(`[edgedeck] ${detail}`);
      return { synced: false, count: 0, detail };
    }

    const existingRoutes = ((await existingRes.json()) as Record<string, unknown>[]) || [];
    const preservedRoutes = existingRoutes.filter((r) => !replaceIds.has(String(r['@id'] || '')));
    // Insert app routes before any catch-all dashboard fallback route at index 0
    const updatedRoutes = [...newRoutes, ...preservedRoutes];

    // Caddy's Admin API rejects PUT when `routes` already exists (409/400); PATCH replaces the array.
    const patchRes = await fetch(routesUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updatedRoutes),
    });

    if (!patchRes.ok) {
      const msg = await patchRes.text().catch(() => '');
      const detail = `Caddy route update failed (${patchRes.status}): ${msg}`;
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
  await fetch(`${serverConfig.caddyAdminUrl}/id/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  }).catch(() => undefined);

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
    await fetch(`${serverConfig.caddyAdminUrl}/id/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  } catch {
    // Best-effort cleanup if Caddy Admin API is unavailable
  }
}
