import { execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { serverConfig } from '../config.ts';
import { AppStatus, PaasApp } from '../types.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_EXECUTABLES = new Set([
  'node',
  'npm',
  'npx',
  'tsx',
  'python',
  'python3',
  'uvicorn',
  'gunicorn',
]);

const FORBIDDEN_SHELL_CHARS = /[;&|`$<>()\\\n\r]/;

export interface Pm2ProcessStats {
  name: string;
  status: AppStatus;
  ramUsedMb: number;
  cpuPercent: number;
  uptimeSeconds: number;
}

export function getPm2Name(appName: string): string {
  return `edgedeck-${appName}`;
}

export function resolveSafeAppDir(appName: string): string {
  const base = path.resolve(serverConfig.appsDir);
  const target = path.resolve(base, appName);
  if (!target.startsWith(base + path.sep)) {
    throw new Error(`Invalid application path outside ${base}`);
  }
  return target;
}

export function parseSafeStartCommand(command: string): {
  executable: string;
  args: string[];
} {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error('Start command cannot be empty for Node.js or Python runtimes.');
  }
  if (FORBIDDEN_SHELL_CHARS.test(trimmed)) {
    throw new Error('Start command contains forbidden shell metacharacters.');
  }

  const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!tokens || tokens.length === 0) {
    throw new Error('Unable to parse start command.');
  }

  const cleaned = tokens.map((tok) => tok.replace(/^["']|["']$/g, ''));
  const executable = cleaned[0];
  const baseExe = path.basename(executable);

  if (!ALLOWED_EXECUTABLES.has(baseExe)) {
    throw new Error(
      `Executable "${baseExe}" is not in the allowed runtime list (${Array.from(ALLOWED_EXECUTABLES).join(', ')}).`
    );
  }

  return { executable, args: cleaned.slice(1) };
}

interface RawPm2Entry {
  name?: string;
  pm2_env?: {
    status?: string;
    pm_uptime?: number;
  };
  monit?: {
    memory?: number;
    cpu?: number;
  };
}

export async function listPm2Processes(): Promise<Map<string, Pm2ProcessStats>> {
  const map = new Map<string, Pm2ProcessStats>();
  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], {
      shell: false,
      timeout: 5000,
    });
    const list = JSON.parse(stdout) as RawPm2Entry[];
    const now = Date.now();

    for (const item of list) {
      if (!item.name) continue;
      const rawStatus = item.pm2_env?.status || 'stopped';
      let status: AppStatus = 'Stopped';
      if (rawStatus === 'online') status = 'Running';
      else if (rawStatus === 'errored') status = 'Crashed';
      else if (rawStatus === 'launching') status = 'Building';

      const uptimeMs =
        status === 'Running' && item.pm2_env?.pm_uptime
          ? Math.max(0, now - item.pm2_env.pm_uptime)
          : 0;

      map.set(item.name, {
        name: item.name,
        status,
        ramUsedMb: Math.round((item.monit?.memory || 0) / (1024 * 1024)),
        cpuPercent: Number((item.monit?.cpu || 0).toFixed(1)),
        uptimeSeconds: Math.floor(uptimeMs / 1000),
      });
    }
  } catch {
    // PM2 may not be initialized or running in non-Linux dev environments
  }
  return map;
}

export async function syncAppsWithPm2(apps: PaasApp[]): Promise<PaasApp[]> {
  const pm2Map = await listPm2Processes();
  return apps.map((app) => {
    if (app.runtime === 'React Static') {
      return app;
    }
    const stats = pm2Map.get(getPm2Name(app.name));
    if (!stats) {
      return {
        ...app,
        status: app.status === 'Building' ? 'Building' : 'Stopped',
        ramUsedMb: 0,
        cpuPercent: 0,
        uptimeSeconds: 0,
      };
    }
    return {
      ...app,
      status: stats.status,
      ramUsedMb: stats.ramUsedMb,
      cpuPercent: stats.cpuPercent,
      uptimeSeconds: stats.uptimeSeconds,
    };
  });
}

export async function startOrUpdatePm2App(app: PaasApp): Promise<void> {
  if (app.runtime === 'React Static') return;

  const appDir = resolveSafeAppDir(app.name);
  const pm2Name = getPm2Name(app.name);
  const { executable, args } = parseSafeStartCommand(app.startCommand);

  // If Python .venv exists inside appDir and executable is python/uvicorn/gunicorn, use venv binary
  let resolvedExe = executable;
  const venvBin = path.join(appDir, '.venv', 'bin', path.basename(executable));
  if (fs.existsSync(venvBin)) {
    resolvedExe = venvBin;
  }

  const userEnv: Record<string, string> = {};
  for (const row of app.env) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.key)) {
      userEnv[row.key] = row.value;
    }
  }

  const mergedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    NO_BROWSER: '1',
    ...(app.stripPrefix || app.routePath === '/' ? {} : { BASE_PATH: app.routePath }),
    ...userEnv,
    PORT: String(app.internalPort),
  };

  // Delete previous process instance cleanly so memory limit & args always refresh
  try {
    await execFileAsync('pm2', ['delete', pm2Name], { shell: false, timeout: 5000 });
  } catch {
    // Ignore if not registered yet
  }

  const pm2Args = [
    'start',
    resolvedExe,
    '--name',
    pm2Name,
    '--cwd',
    appDir,
    '--max-memory-restart',
    `${app.ramLimitMb}M`,
    '--update-env',
  ];

  if (args.length > 0) {
    pm2Args.push('--', ...args);
  }

  await execFileAsync('pm2', pm2Args, {
    shell: false,
    env: mergedEnv,
    timeout: 15000,
  });

  try {
    await execFileAsync('pm2', ['save'], { shell: false, timeout: 5000 });
  } catch {
    // Best-effort pm2 save
  }
}

export async function stopPm2App(appName: string): Promise<void> {
  await execFileAsync('pm2', ['stop', getPm2Name(appName)], {
    shell: false,
    timeout: 10000,
  });
}

export async function restartPm2App(appName: string): Promise<void> {
  await execFileAsync('pm2', ['restart', getPm2Name(appName), '--update-env'], {
    shell: false,
    timeout: 10000,
  });
}

export async function deletePm2App(appName: string): Promise<void> {
  try {
    await execFileAsync('pm2', ['delete', getPm2Name(appName)], {
      shell: false,
      timeout: 10000,
    });
  } catch {
    // Ignore if process wasn't registered in PM2
  }
}

export function streamPm2Logs(
  appName: string,
  onLine: (line: string) => void,
  onError: (message: string) => void
): () => void {
  const pm2Name = getPm2Name(appName);
  const child = spawn(
    'pm2',
    ['logs', pm2Name, '--raw', '--lines', '50', '--timestamp'],
    { shell: false }
  );

  let stdoutBuffer = '';
  let stderrBuffer = '';

  const flushLines = (chunk: string, isErr: boolean) => {
    const combined = (isErr ? stderrBuffer : stdoutBuffer) + chunk;
    const parts = combined.split(/\r?\n/);
    const remainder = parts.pop() ?? '';
    if (isErr) stderrBuffer = remainder;
    else stdoutBuffer = remainder;

    for (const line of parts) {
      if (line.trim()) {
        onLine(isErr ? `[stderr] ${line}` : line);
      }
    }
  };

  child.stdout?.on('data', (data: Buffer) => flushLines(data.toString('utf8'), false));
  child.stderr?.on('data', (data: Buffer) => flushLines(data.toString('utf8'), true));
  child.on('error', (err) => {
    onError(`Failed to attach PM2 log stream: ${err.message}`);
  });

  return () => {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  };
}
