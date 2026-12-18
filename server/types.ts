export type AppRuntime = 'Node.js' | 'Python' | 'React Static';
export type AppStatus = 'Running' | 'Building' | 'Stopped' | 'Crashed';
export type AppCategory = 'backend' | 'frontend' | 'websocket';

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

export interface PersistedState {
  version: number;
  apps: PaasApp[];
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
