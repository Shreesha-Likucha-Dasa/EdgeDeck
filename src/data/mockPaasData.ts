import { DeploymentRecord, LogEntry, MetricPoint, PaasApp, SystemMetrics } from '../types/paas';

export const DEFAULT_FUNNEL_URL = 'https://lubuntu-node.tail8a2f.ts.net';

export const INITIAL_MOCK_APPS: PaasApp[] = [
  {
    id: 'app-notes-api',
    name: 'notes-api',
    description: 'FastAPI markdown notes & SQLite full-text search service',
    runtime: 'Python',
    category: 'backend',
    status: 'Running',
    routePath: '/api/notes',
    internalPort: 4001,
    ramUsedMb: 468,
    ramLimitMb: 768,
    cpuPercent: 9.4,
    uptimeSeconds: 1234800, // 14d 7h
    websockets: false,
    startCommand: 'uvicorn main:app --host 127.0.0.1 --port 4001 --workers 2',
    sourceType: 'git',
    sourceRef: 'github.com/devnode/notes-fastapi (main)',
    lastDeployedAt: '2026-12-02T09:14:00Z',
    env: [
      { key: 'PORT', value: '4001' },
      { key: 'DATABASE_URL', value: 'sqlite:///var/lib/edgedeck/notes/db.sqlite3' },
      { key: 'JWT_SECRET', value: 'edg_live_98f7a1c02b3d4e89a67c541e09b8' },
      { key: 'LOG_LEVEL', value: 'info' },
    ],
  },
  {
    id: 'app-pulse-chat',
    name: 'pulse-chat-ws',
    description: 'Node.js real-time room broker & presence WebSocket server',
    runtime: 'Node.js',
    category: 'websocket',
    status: 'Running',
    routePath: '/ws/chat',
    internalPort: 4002,
    ramUsedMb: 540,
    ramLimitMb: 768,
    cpuPercent: 14.2,
    uptimeSeconds: 518400, // 6d
    websockets: true,
    startCommand: 'node --max-old-space-size=640 dist/server.js',
    sourceType: 'git',
    sourceRef: 'github.com/devnode/pulse-chat (main)',
    lastDeployedAt: '2026-12-10T16:40:00Z',
    env: [
      { key: 'NODE_ENV', value: 'production' },
      { key: 'PORT', value: '4002' },
      { key: 'WS_HEARTBEAT_MS', value: '15000' },
      { key: 'REDIS_PREFIX', value: 'pulse:' },
    ],
  },
  {
    id: 'app-studio-portfolio',
    name: 'studio-portfolio',
    description: 'Static React SPA served directly via Caddy file_server',
    runtime: 'React Static',
    category: 'frontend',
    status: 'Running',
    routePath: '/app/studio',
    internalPort: 4003,
    ramUsedMb: 94,
    ramLimitMb: 256,
    cpuPercent: 1.8,
    uptimeSeconds: 2073600, // 24d
    websockets: false,
    startCommand: 'caddy file-server --root /srv/apps/studio-portfolio/dist --listen :4003',
    sourceType: 'zip',
    sourceRef: 'studio-portfolio-dist-v4.zip',
    lastDeployedAt: '2026-11-22T11:05:00Z',
    env: [
      { key: 'VITE_PUBLIC_API', value: 'https://lubuntu-node.tail8a2f.ts.net/api/notes' },
      { key: 'CACHE_CONTROL', value: 'public, max-age=3600' },
    ],
  },
  {
    id: 'app-ocr-worker',
    name: 'invoice-ocr-worker',
    description: 'On-demand Tesseract Python receipt parser (idled to save RAM)',
    runtime: 'Python',
    category: 'backend',
    status: 'Stopped',
    routePath: '/worker/ocr',
    internalPort: 4004,
    ramUsedMb: 0,
    ramLimitMb: 512,
    cpuPercent: 0,
    uptimeSeconds: 0,
    websockets: false,
    startCommand: 'gunicorn -w 1 -b 127.0.0.1:4004 worker:app',
    sourceType: 'git',
    sourceRef: 'github.com/devnode/invoice-ocr (main)',
    lastDeployedAt: '2026-12-12T20:30:00Z',
    env: [
      { key: 'PORT', value: '4004' },
      { key: 'TESSDATA_PREFIX', value: '/usr/share/tesseract-ocr/5/tessdata' },
      { key: 'WEBHOOK_SECRET', value: 'whsec_7a912cc40e8291f88a34b2' },
    ],
  },
];

export const BASE_SYSTEM_METRICS: Omit<SystemMetrics, 'usedRamMb' | 'cpuPercent'> = {
  hostname: 'lubuntu-node',
  os: 'Lubuntu 24.04.1 LTS (6.8.0-49-generic)',
  arch: 'x86_64 · 4 vCPU',
  funnelBaseUrl: DEFAULT_FUNNEL_URL,
  caddyVersion: 'Caddy v2.8.4',
  tailscaleVersion: 'Tailscale v1.76.6',
  totalRamMb: 4096,
  osBaseRamMb: 620,
  swapTotalMb: 2048,
  swapUsedMb: 184,
  diskTotalGb: 128,
  diskFreeGb: 43.6,
  loadAvg: [0.64, 0.58, 0.51],
  battery: {
    percent: 84,
    status: 'Charging',
    isCharging: true,
    powerSource: 'AC',
  },
};

export function createInitialHistory(initialRamMb: number, initialCpu: number): MetricPoint[] {
  const points: MetricPoint[] = [];
  const now = Date.now();
  for (let i = 24; i >= 0; i--) {
    const t = new Date(now - i * 3000);
    const label = t.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const jitterRam = Math.round((Math.sin(i * 0.6) * 28) + (Math.cos(i * 1.1) * 14));
    const ramMb = Math.max(800, Math.min(4096, initialRamMb + jitterRam));
    const cpu = Number(Math.max(4, Math.min(92, initialCpu + Math.sin(i * 0.7) * 4.5 + Math.cos(i * 1.3) * 2.2)).toFixed(1));
    points.push({
      timestamp: label,
      ramMb,
      ramPercent: Number(((ramMb / 4096) * 100).toFixed(1)),
      cpuPercent: cpu,
    });
  }
  return points;
}

export const INITIAL_MOCK_LOGS: Record<string, LogEntry[]> = {
  'app-notes-api': [
    { id: 'l1', timestamp: '01:02:11', stream: 'system', message: 'cgroup v2 memory.max enforced at 768M (systemd unit edgedeck-notes-api.service)' },
    { id: 'l2', timestamp: '01:02:12', stream: 'stdout', message: 'INFO:     Started server process [14822]' },
    { id: 'l3', timestamp: '01:02:12', stream: 'stdout', message: 'INFO:     Waiting for application startup.' },
    { id: 'l4', timestamp: '01:02:12', stream: 'stdout', message: 'INFO:     Uvicorn running on http://127.0.0.1:4001 (Press CTRL+C to quit)' },
    { id: 'l5', timestamp: '01:04:45', stream: 'stdout', message: 'INFO:     127.0.0.1:51402 - "GET /api/notes/health HTTP/1.1" 200 OK (2.1ms)' },
    { id: 'l6', timestamp: '01:06:18', stream: 'stdout', message: 'INFO:     127.0.0.1:51418 - "GET /api/notes?tag=caddy HTTP/1.1" 200 OK (8.4ms)' },
  ],
  'app-pulse-chat': [
    { id: 'c1', timestamp: '01:01:04', stream: 'system', message: 'Caddy reverse_proxy upgrade enabled for /ws/chat -> 127.0.0.1:4002' },
    { id: 'c2', timestamp: '01:01:05', stream: 'stdout', message: '[pulse-chat] Listening on 127.0.0.1:4002 (max-old-space-size=640MB)' },
    { id: 'c3', timestamp: '01:03:22', stream: 'stdout', message: '[ws] client connected id=usr_94a1 room=general (active=14)' },
    { id: 'c4', timestamp: '01:05:50', stream: 'stdout', message: '[ws] heartbeat sweep completed: 14 alive, 0 stale sockets pruned' },
    { id: 'c5', timestamp: '01:06:41', stream: 'stderr', message: '[warn] slow frame serialized for room=media-sync (44ms)' },
  ],
  'app-studio-portfolio': [
    { id: 's1', timestamp: '00:55:10', stream: 'system', message: 'Serving static dist/ bundle from /srv/apps/studio-portfolio/dist' },
    { id: 's2', timestamp: '00:59:14', stream: 'stdout', message: '200 GET /app/studio/assets/index-D9x82A.js (zstd, 18.2 KB)' },
    { id: 's3', timestamp: '01:04:02', stream: 'stdout', message: '304 GET /app/studio/ (cached ETag match)' },
  ],
  'app-ocr-worker': [
    { id: 'o1', timestamp: '20:30:14', stream: 'system', message: 'Received SIGTERM from EdgeDeck RAM Guardian (manual idle stop)' },
    { id: 'o2', timestamp: '20:30:15', stream: 'stdout', message: '[gunicorn] Handling signal: term — shutting down worker pid=9214' },
    { id: 'o3', timestamp: '20:30:15', stream: 'system', message: 'Released 380 MB RSS back to host pool.' },
  ],
};

export const INITIAL_DEPLOYMENTS: DeploymentRecord[] = [
  {
    id: 'dep-104',
    appId: 'app-ocr-worker',
    appName: 'invoice-ocr-worker',
    runtime: 'Python',
    sourceType: 'git',
    sourceSummary: 'github.com/devnode/invoice-ocr (main)',
    artifactRef: 'commit 8d3f2a1',
    durationSec: 28,
    status: 'Succeeded',
    timestamp: '2026-12-12 20:30 UTC',
    ramLimitMb: 512,
  },
  {
    id: 'dep-103',
    appId: 'app-pulse-chat',
    appName: 'pulse-chat-ws',
    runtime: 'Node.js',
    sourceType: 'git',
    sourceSummary: 'github.com/devnode/pulse-chat (main)',
    artifactRef: 'commit 41b9e0c',
    durationSec: 19,
    status: 'Succeeded',
    timestamp: '2026-12-10 16:40 UTC',
    ramLimitMb: 768,
  },
  {
    id: 'dep-102',
    appId: 'app-notes-api',
    appName: 'notes-api',
    runtime: 'Python',
    sourceType: 'git',
    sourceSummary: 'github.com/devnode/notes-fastapi (main)',
    artifactRef: 'commit c901d4f',
    durationSec: 22,
    status: 'Succeeded',
    timestamp: '2026-12-02 09:14 UTC',
    ramLimitMb: 768,
  },
  {
    id: 'dep-101',
    appId: 'app-studio-portfolio',
    appName: 'studio-portfolio',
    runtime: 'React Static',
    sourceType: 'zip',
    sourceSummary: 'studio-portfolio-dist-v4.zip',
    artifactRef: 'sha256:9e41b0',
    durationSec: 4,
    status: 'Succeeded',
    timestamp: '2026-11-22 11:05 UTC',
    ramLimitMb: 256,
  },
];
