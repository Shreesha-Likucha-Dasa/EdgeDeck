import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import { promisify } from 'util';
import { serverConfig } from '../config.ts';
import { BatteryMetrics, PaasApp, SystemMetrics } from '../types.ts';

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

async function readOptionalText(filePath: string): Promise<string | null> {
  try {
    return (await fs.readFile(filePath, 'utf8')).trim();
  } catch {
    return null;
  }
}

async function readLinuxBattery(): Promise<BatteryMetrics | null> {
  try {
    const baseDir = '/sys/class/power_supply';
    const entries = await fs.readdir(baseDir);

    let acOnline = false;
    for (const name of entries) {
      if (/^(AC|ADP|ACAD)/i.test(name)) {
        const online = await readOptionalText(`${baseDir}/${name}/online`);
        if (online === '1') {
          acOnline = true;
          break;
        }
      }
    }

    for (const name of entries) {
      const dir = `${baseDir}/${name}`;
      const supplyType = await readOptionalText(`${dir}/type`);
      if (!name.startsWith('BAT') && supplyType !== 'Battery') {
        continue;
      }

      const capRaw = await readOptionalText(`${dir}/capacity`);
      if (capRaw === null) continue;
      const percent = Math.max(0, Math.min(100, Math.round(Number(capRaw))));
      if (Number.isNaN(percent)) continue;

      const status = (await readOptionalText(`${dir}/status`)) || 'Unknown';
      const isCharging = status === 'Charging' || (status === 'Full' && acOnline);
      const powerSource = isCharging || acOnline ? 'AC' : 'Battery';

      let estimatedHours: number | undefined;
      if (status === 'Discharging') {
        const energyNow = Number((await readOptionalText(`${dir}/energy_now`)) || '');
        const powerNow = Number((await readOptionalText(`${dir}/power_now`)) || '');
        if (energyNow > 0 && powerNow > 0) {
          estimatedHours = Number((energyNow / powerNow).toFixed(1));
        } else {
          const chargeNow = Number((await readOptionalText(`${dir}/charge_now`)) || '');
          const currentNow = Number((await readOptionalText(`${dir}/current_now`)) || '');
          if (chargeNow > 0 && currentNow > 0) {
            estimatedHours = Number((chargeNow / currentNow).toFixed(1));
          }
        }
      }

      const tempRaw = await readOptionalText(`${dir}/temp`);
      const temperatureC =
        tempRaw !== null && !Number.isNaN(Number(tempRaw))
          ? Number((Number(tempRaw) / 10).toFixed(1))
          : undefined;

      return {
        percent,
        status,
        isCharging,
        powerSource,
        ...(temperatureC !== undefined ? { temperatureC } : {}),
        ...(estimatedHours !== undefined ? { estimatedHours } : {}),
      };
    }
  } catch {
    // Non-Linux or desktop without power_supply sysfs
  }
  return null;
}

export async function collectSystemMetrics(apps: PaasApp[]): Promise<SystemMetrics> {
  const [mem, disk, versions, battery] = await Promise.all([
    readLinuxMemory(),
    readDiskStats(),
    detectHostVersions(),
    readLinuxBattery(),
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
    battery,
  };
}
