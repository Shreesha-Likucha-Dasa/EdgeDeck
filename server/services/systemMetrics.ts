import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import { promisify } from 'util';
import { serverConfig } from '../config.ts';
import { PaasApp, SystemMetrics } from '../types.ts';

const execFileAsync = promisify(execFile);

let prevCpuSnapshot = getCpuTimes();
let cachedVersions: { caddyVersion: string; tailscaleVersion: string; osPretty: string } | null = null;

function getCpuTimes(): { idle: number; total: number } {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function sampleCpuPercent(): number {
  const current = getCpuTimes();
  const idleDiff = current.idle - prevCpuSnapshot.idle;
  const totalDiff = current.total - prevCpuSnapshot.total;
  prevCpuSnapshot = current;

  if (totalDiff <= 0) return 0;
  const busy = Math.max(0, Math.min(100, (1 - idleDiff / totalDiff) * 100));
  return Number(busy.toFixed(1));
}

async function readLinuxMemory(): Promise<{
  totalRamMb: number;
  usedRamMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
}> {
  try {
    const raw = await fs.readFile('/proc/meminfo', 'utf8');
    const values: Record<string, number> = {};
    for (const line of raw.split('\n')) {
      const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/);
      if (match) {
        values[match[1]] = Number(match[2]);
      }
    }
    const memTotalKb = values['MemTotal'] || Math.round(os.totalmem() / 1024);
    const memAvailKb =
      values['MemAvailable'] ??
      (values['MemFree'] || 0) + (values['Buffers'] || 0) + (values['Cached'] || 0);
    const swapTotalKb = values['SwapTotal'] || 0;
    const swapFreeKb = values['SwapFree'] || 0;

    return {
      totalRamMb: Math.round(memTotalKb / 1024),
      usedRamMb: Math.max(0, Math.round((memTotalKb - memAvailKb) / 1024)),
      swapTotalMb: Math.round(swapTotalKb / 1024),
      swapUsedMb: Math.max(0, Math.round((swapTotalKb - swapFreeKb) / 1024)),
    };
  } catch {
    const totalMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    return {
      totalRamMb: totalMb,
      usedRamMb: Math.max(0, totalMb - freeMb),
      swapTotalMb: 0,
      swapUsedMb: 0,
    };
  }
}

async function readDiskStats(): Promise<{ diskTotalGb: number; diskFreeGb: number }> {
  try {
    const { stdout } = await execFileAsync('df', ['-k', '/'], { shell: false, timeout: 3000 });
    const lines = stdout.trim().split('\n');
    const last = lines[lines.length - 1]?.trim().split(/\s+/);
    if (last && last.length >= 4) {
      const totalKb = Number(last[1]);
      const availKb = Number(last[3]);
      if (!Number.isNaN(totalKb) && !Number.isNaN(availKb)) {
        return {
          diskTotalGb: Number((totalKb / (1024 * 1024)).toFixed(1)),
          diskFreeGb: Number((availKb / (1024 * 1024)).toFixed(1)),
        };
      }
    }
  } catch {
    // Fallback if df is unavailable
  }
  return { diskTotalGb: 0, diskFreeGb: 0 };
}

async function detectHostVersions(): Promise<{
  caddyVersion: string;
  tailscaleVersion: string;
  osPretty: string;
}> {
  if (cachedVersions) return cachedVersions;

  let caddyVersion = 'Caddy (not detected)';
  let tailscaleVersion = 'Tailscale (not detected)';
  let osPretty = `${os.type()} ${os.release()}`;

  try {
    const { stdout } = await execFileAsync('caddy', ['version'], { shell: false, timeout: 2000 });
    const token = stdout.trim().split(/\s+/)[0];
    if (token) caddyVersion = `Caddy ${token}`;
  } catch {
    // Caddy binary optional in dev
  }

  try {
    const { stdout } = await execFileAsync('tailscale', ['version'], {
      shell: false,
      timeout: 2000,
    });
    const firstLine = stdout.trim().split('\n')[0]?.trim();
    if (firstLine) tailscaleVersion = `Tailscale v${firstLine}`;
  } catch {
    // Tailscale binary optional in dev
  }

  try {
    const osRelease = await fs.readFile('/etc/os-release', 'utf8');
    const match = osRelease.match(/^PRETTY_NAME="([^"]+)"/m);
    if (match?.[1]) osPretty = match[1];
  } catch {
    // Non-Linux fallback
  }

  cachedVersions = { caddyVersion, tailscaleVersion, osPretty };
  return cachedVersions;
}

export async function collectSystemMetrics(apps: PaasApp[]): Promise<SystemMetrics> {
  const [mem, disk, versions] = await Promise.all([
    readLinuxMemory(),
    readDiskStats(),
    detectHostVersions(),
  ]);

  const cpuPercent = sampleCpuPercent();
  const load = os.loadavg();
  const appsRam = apps.reduce(
    (sum, a) => sum + (a.status === 'Running' ? a.ramUsedMb : 0),
    0
  );

  return {
    hostname: os.hostname(),
    os: versions.osPretty,
    arch: `${os.arch()} · ${os.cpus().length} vCPU`,
    funnelBaseUrl: serverConfig.funnelBaseUrl,
    caddyVersion: versions.caddyVersion,
    tailscaleVersion: versions.tailscaleVersion,
    totalRamMb: mem.totalRamMb,
    osBaseRamMb: Math.max(0, mem.usedRamMb - appsRam),
    usedRamMb: mem.usedRamMb,
    swapTotalMb: mem.swapTotalMb,
    swapUsedMb: mem.swapUsedMb,
    cpuPercent,
    diskTotalGb: disk.diskTotalGb,
    diskFreeGb: disk.diskFreeGb,
    loadAvg: [
      Number((load[0] || 0).toFixed(2)),
      Number((load[1] || 0).toFixed(2)),
      Number((load[2] || 0).toFixed(2)),
    ],
  };
}
