import { PaasApp } from '../types/paas';

export function formatUptime(seconds: number): string {
  if (seconds <= 0) return 'Offline';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

export function formatRamMb(mb: number): string {
  return `${mb.toLocaleString('en-US')} MB`;
}

export function normalizeRoutePath(input: string, fallbackName = 'app'): string {
  const cleaned = input.trim().replace(/\s+/g, '-').toLowerCase();
  if (!cleaned) return `/app/${fallbackName}`;
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

export function buildPublicUrl(baseUrl: string, routePath: string): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const cleanPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
  return `${cleanBase}${cleanPath}`;
}

export function buildCaddyBlock(app: PaasApp): string {
  const matcherPath = app.routePath === '/' ? '/*' : `${app.routePath}*`;
  const lines = [
    `handle ${matcherPath} {`,
    `    reverse_proxy 127.0.0.1:${app.internalPort} {`,
  ];
  if (app.websockets) {
    lines.push(`        header_up Upgrade {http.request.header.Upgrade}`);
    lines.push(`        header_up Connection {http.request.header.Connection}`);
  } else {
    lines.push(`        header_up X-Forwarded-Prefix ${app.routePath}`);
  }
  lines.push(`    }`);
  lines.push(`}`);
  return lines.join('\n');
}
