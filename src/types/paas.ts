export type AppRuntime = 'Node.js' | 'Python' | 'React Static';

export type AppStatus = 'Running' | 'Building' | 'Stopped' | 'Crashed';

export type AppCategory = 'backend' | 'frontend' | 'websocket';

export type AppFilterTab = 'all' | 'backend' | 'frontend' | 'websocket';

export type SidebarSection = 'overview' | 'deployments' | 'routes' | 'files' | 'health';

export interface EnvVar {
  key: string;
  value: string;
}

export interface PaasApp {
  id: string;
  name: string;
  description: string;
  runtime: AppRuntime;
  category: AppCategory;
  status: AppStatus;
  routePath: string;
  internalPort: number;
  ramUsedMb: number;
  ramLimitMb: number;
  cpuPercent: number;
  uptimeSeconds: number;
  websockets: boolean;
  stripPrefix?: boolean;
  startCommand: string;
  sourceType: 'git' | 'zip';
  sourceRef: string;
  lastDeployedAt: string;
  env: EnvVar[];
}

export interface BatteryMetrics {
  percent: number;
  status: string;
  isCharging: boolean;
  powerSource?: string;
  temperatureC?: number;
  estimatedHours?: number;
}

export interface SystemMetrics {
  hostname: string;
  os: string;
  arch: string;
  funnelBaseUrl: string;
  caddyVersion: string;
  tailscaleVersion: string;
  totalRamMb: number;
  osBaseRamMb: number;
  usedRamMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
  cpuPercent: number;
  diskTotalGb: number;
  diskFreeGb: number;
  loadAvg: [number, number, number];
  battery?: BatteryMetrics | null;
}

export interface MetricPoint {
  timestamp: string;
  ramPercent: number;
  cpuPercent: number;
  ramMb: number;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  message: string;
}

export interface DeploymentRecord {
  id: string;
  appId: string;
  appName: string;
  runtime: AppRuntime;
  sourceType: 'git' | 'zip';
  sourceSummary: string;
  artifactRef: string;
  durationSec: number;
  status: 'Succeeded' | 'Failed' | 'Building';
  timestamp: string;
  ramLimitMb: number;
}

export interface DeployAppPayload {
  name: string;
  runtime: AppRuntime;
  sourceType: 'git' | 'zip';
  repoUrl?: string;
  branch?: string;
  bundleName?: string;
  bundleSizeKb?: number;
  bundleFile?: File;
  routePath: string;
  startCommand: string;
  ramLimitMb: number;
  websockets: boolean;
  stripPrefix?: boolean;
  env: EnvVar[];
}

export interface BundleInspectionResult {
  name: string;
  runtime: AppRuntime;
  routePath: string;
  startCommand: string;
  stripPrefix: boolean;
  ramLimitMb: number;
  websockets: boolean;
  usesBasePath: boolean;
  usesPortEnv: boolean;
  env: EnvVar[];
  warnings: string[];
  notes: string[];
}

export type AppAction = 'start' | 'stop' | 'restart';

export interface ServerConfig {
  mode: 'mock' | 'live';
  serverBaseUrl: string;
  apiKey: string;
}

export interface FileRootBookmark {
  label: string;
  path: string;
}

export interface ServerFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt: string;
  permissions: string;
  previewable: boolean;
}

export interface FileListResponse {
  currentPath: string;
  parentPath: string | null;
  roots: FileRootBookmark[];
  entries: ServerFileEntry[];
}
