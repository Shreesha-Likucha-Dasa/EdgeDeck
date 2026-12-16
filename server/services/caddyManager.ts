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

export async function upsertCaddyRoute(app: PaasApp): Promise<{ synced: boolean; detail?: string }> {
  const id = routeId(app.id);
  const routePayload = buildCaddyRouteConfig(app);

  try {
    // First remove existing route with same @id if present
    await fetch(`${serverConfig.caddyAdminUrl}/id/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }).catch(() => undefined);

    const serverName = await resolveActiveCaddyServerName();
    const routesUrl = `${serverConfig.caddyAdminUrl}/config/apps/http/servers/${encodeURIComponent(serverName)}/routes`;

    const existingRes = await fetch(routesUrl);
    if (!existingRes.ok) {
      return {
        synced: false,
        detail: `Caddy server "${serverName}" routes endpoint returned ${existingRes.status}`,
      };
    }

    const existingRoutes = ((await existingRes.json()) as Record<string, unknown>[]) || [];
    // Insert app route before any catch-all dashboard route at index 0
    const updatedRoutes = [
      routePayload,
      ...existingRoutes.filter((r) => r['@id'] !== id),
    ];

    const putRes = await fetch(routesUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updatedRoutes),
    });

    if (!putRes.ok) {
      const msg = await putRes.text().catch(() => '');
      return { synced: false, detail: `Caddy route update failed (${putRes.status}): ${msg}` };
    }

    return { synced: true };
  } catch (err) {
    return {
      synced: false,
      detail: err instanceof Error ? err.message : 'Caddy Admin API unreachable at localhost:2019',
    };
  }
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
