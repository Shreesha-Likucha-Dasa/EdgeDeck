import AdmZip from 'adm-zip';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import { promisify } from 'util';
import { serverConfig } from '../config.ts';
import { AppCategory, AppRuntime, EnvVar, PaasApp } from '../types.ts';
import { removeCaddyRoute, upsertCaddyRoute } from './caddyManager.ts';
import {
  deletePm2App,
  parseSafeStartCommand,
  resolveSafeAppDir,
  startOrUpdatePm2App,
} from './pm2Manager.ts';
import { allocateFreePort, mutateState, readState } from './stateStore.ts';
import { inspectProjectDirectory, unwrapSingleTopFolder } from './zipInspector.ts';

const execFileAsync = promisify(execFile);

const APP_NAME_REGEX = /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]?$/;
const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,80}$/;

export interface DeployInput {
  name: string;
  runtime: AppRuntime;
  sourceType: 'git' | 'zip';
  repoUrl?: string;
  branch?: string;
  bundleName?: string;
  zipFilePath?: string;
  routePath?: string;
  startCommand?: string;
  ramLimitMb?: number;
  websockets?: boolean;
  stripPrefix?: boolean;
  env?: EnvVar[];
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === 'metadata.google.internal') {
    return true;
  }
  const ipVer = net.isIP(lower);
  if (ipVer === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 127) return true;
    if (parts[0] === 10) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 0) return true;
  }
  if (ipVer === 6) {
    if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

export function validateRepoUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid Git repository URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Repository URL must use https:// or http://.');
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error('Repository host cannot target localhost or private network addresses.');
  }
  return parsed.toString();
}

function sanitizeRoutePath(routePath: string | undefined, appName: string, runtime: AppRuntime, websockets: boolean): string {
  const fallback = websockets
    ? `/ws/${appName}`
    : runtime === 'React Static'
    ? `/app/${appName}`
    : `/api/${appName}`;
  const raw = (routePath || fallback).trim().replace(/\s+/g, '-').toLowerCase();
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  if (!/^\/[a-z0-9/_-]*$/.test(normalized) || normalized.includes('..')) {
    throw new Error('Invalid routePath. Use lowercase URL segments like /api/notes.');
  }
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

async function extractZipSafely(zipPath: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const resolvedDest = path.resolve(destDir);
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();

  if (entries.length > 10000) {
    throw new Error('Zip archive exceeds 10,000 file safety limit.');
  }

  for (const entry of entries) {
    const cleanEntryName = entry.entryName.replace(/^\/+/, '');
    if (!cleanEntryName) continue;

    const targetPath = path.resolve(resolvedDest, cleanEntryName);
    if (!targetPath.startsWith(resolvedDest + path.sep) && targetPath !== resolvedDest) {
      throw new Error(`Unsafe zip entry path detected: ${entry.entryName}`);
    }

    if (entry.isDirectory) {
      await fs.mkdir(targetPath, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, entry.getData());
    }
  }
}

async function normalizeStaticDistDir(appDir: string): Promise<void> {
  const distDir = path.join(appDir, 'dist');
  try {
    const stat = await fs.stat(path.join(distDir, 'index.html'));
    if (stat.isFile()) return;
  } catch {
    // Check if index.html is at appDir root or inside build/
  }

  try {
    const rootIndex = await fs.stat(path.join(appDir, 'index.html'));
    if (rootIndex.isFile()) {
      await fs.mkdir(distDir, { recursive: true });
      const items = await fs.readdir(appDir);
      for (const item of items) {
        if (item === 'dist') continue;
        await fs.rename(path.join(appDir, item), path.join(distDir, item));
      }
      return;
    }
  } catch {
    // Check build/ folder
  }

  try {
    const buildDir = path.join(appDir, 'build');
    const buildStat = await fs.stat(path.join(buildDir, 'index.html'));
    if (buildStat.isFile()) {
      await fs.rename(buildDir, distDir);
    }
  } catch {
    await fs.mkdir(distDir, { recursive: true });
  }
}

async function cloneOrPullGit(repoUrl: string, branch: string, appDir: string): Promise<void> {
  if (!BRANCH_REGEX.test(branch) || branch.startsWith('-')) {
    throw new Error('Invalid Git branch name.');
  }

  const gitMeta = path.join(appDir, '.git');
  let hasGit = false;
  try {
    const st = await fs.stat(gitMeta);
    hasGit = st.isDirectory();
  } catch {
    hasGit = false;
  }

  if (hasGit) {
    await execFileAsync('git', ['-C', appDir, 'fetch', 'origin', branch], {
      shell: false,
      timeout: 60000,
    });
    await execFileAsync('git', ['-C', appDir, 'checkout', branch], {
      shell: false,
      timeout: 15000,
    });
    await execFileAsync('git', ['-C', appDir, 'pull', '--ff-only', 'origin', branch], {
      shell: false,
      timeout: 60000,
    });
  } else {
    await fs.rm(appDir, { recursive: true, force: true });
    await fs.mkdir(path.dirname(appDir), { recursive: true });
    await execFileAsync(
      'git',
      ['clone', '--depth', '1', '--branch', branch, '--', repoUrl, appDir],
      { shell: false, timeout: 90000 }
    );
  }
}

async function detectStartCommand(appDir: string, runtime: AppRuntime, port: number): Promise<string> {
  if (runtime === 'React Static') {
    return `caddy file-server --root ${path.join(appDir, 'dist')}`;
  }

  // 1. Check Procfile
  try {
    const procfile = await fs.readFile(path.join(appDir, 'Procfile'), 'utf8');
    const webLine = procfile.split('\n').find((l) => l.trim().startsWith('web:'));
    if (webLine) {
      return webLine.replace(/^web:\s*/, '').trim();
    }
  } catch {
    // No Procfile
  }

  // 2. Runtime-specific defaults
  if (runtime === 'Python') {
    for (const candidate of ['main.py', 'app.py', 'server.py']) {
      try {
        await fs.stat(path.join(appDir, candidate));
        const moduleName = candidate.replace(/\.py$/, '');
        return `uvicorn ${moduleName}:app --host 127.0.0.1 --port ${port}`;
      } catch {
        // continue
      }
    }
    return `uvicorn main:app --host 127.0.0.1 --port ${port}`;
  }

  // Node.js
  try {
    const pkgRaw = await fs.readFile(path.join(appDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { main?: string; scripts?: Record<string, string> };
    if (pkg.scripts?.start) {
      return 'npm start';
    }
    if (pkg.main) {
      return `node ${pkg.main}`;
    }
  } catch {
    // Fallback
  }

  return 'node index.js';
}

async function installAppDependencies(appDir: string, runtime: AppRuntime): Promise<void> {
  if (runtime === 'React Static') return;

  if (runtime === 'Node.js') {
    try {
      await fs.stat(path.join(appDir, 'package.json'));
      await execFileAsync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: appDir,
        shell: false,
        timeout: 120000,
      });
    } catch {
      // Skip if no package.json
    }
    return;
  }

  if (runtime === 'Python') {
    try {
      await fs.stat(path.join(appDir, 'requirements.txt'));
      const venvDir = path.join(appDir, '.venv');
      await execFileAsync('python3', ['-m', 'venv', venvDir], {
        cwd: appDir,
        shell: false,
        timeout: 30000,
      });
      await execFileAsync(
        path.join(venvDir, 'bin', 'pip'),
        ['install', '--no-cache-dir', '-r', 'requirements.txt'],
        { cwd: appDir, shell: false, timeout: 120000 }
      );
    } catch {
      // Skip if no requirements.txt
    }
  }
}

export async function deployApplication(input: DeployInput): Promise<PaasApp> {
  const cleanName = (input.name || '').trim().toLowerCase();
  if (!APP_NAME_REGEX.test(cleanName)) {
    throw new Error(
      'App name must be 1-50 lowercase alphanumeric characters or hyphens (e.g. notes-api).'
    );
  }

  const runtime: AppRuntime =
    input.runtime === 'Python' || input.runtime === 'React Static' ? input.runtime : 'Node.js';
  const websockets = Boolean(input.websockets);
  const ramLimitMb = Math.min(1024, Math.max(128, Number(input.ramLimitMb || 256)));
  const routePath = sanitizeRoutePath(input.routePath, cleanName, runtime, websockets);

  const appDir = resolveSafeAppDir(cleanName);
  await fs.mkdir(serverConfig.appsDir, { recursive: true });

  let sourceRef = '';
  if (input.sourceType === 'zip') {
    if (!input.zipFilePath) {
      throw new Error('A .zip archive upload is required for zip deployments.');
    }
    await fs.rm(appDir, { recursive: true, force: true });
    await extractZipSafely(input.zipFilePath, appDir);
    await unwrapSingleTopFolder(appDir);
    if (runtime === 'React Static') {
      await normalizeStaticDistDir(appDir);
    }
    sourceRef = input.bundleName || path.basename(input.zipFilePath);
  } else {
    if (!input.repoUrl) {
      throw new Error('Repository URL is required for Git deployments.');
    }
    const safeRepo = validateRepoUrl(input.repoUrl);
    const branch = (input.branch || 'main').trim();
    await cloneOrPullGit(safeRepo, branch, appDir);
    if (runtime === 'React Static') {
      await normalizeStaticDistDir(appDir);
    }
    sourceRef = `${safeRepo} (${branch})`;
  }

  const inspected = await inspectProjectDirectory(appDir, cleanName);
  const stripPrefix =
    typeof input.stripPrefix === 'boolean' ? input.stripPrefix : inspected.stripPrefix;

  await installAppDependencies(appDir, runtime);

  const state = await readState();
  const existing = state.apps.find((a) => a.name === cleanName);
  const internalPort = existing ? existing.internalPort : await allocateFreePort(state.apps);

  const rawStartCommand =
    (input.startCommand || '').trim() ||
    inspected.startCommand ||
    (await detectStartCommand(appDir, runtime, internalPort));
  const startCommand = rawStartCommand
    .replace(/\$\{PORT\}/g, String(internalPort))
    .replace(/\$PORT\b/g, String(internalPort));

  if (runtime !== 'React Static') {
    parseSafeStartCommand(startCommand);
  }

  const sanitizedEnv: EnvVar[] = Array.isArray(input.env)
    ? input.env
        .filter((e) => e && typeof e.key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(e.key.trim()))
        .map((e) => ({ key: e.key.trim(), value: String(e.value ?? '') }))
    : [];

  if (runtime !== 'React Static' && !stripPrefix && routePath !== '/' && !sanitizedEnv.some((e) => e.key === 'BASE_PATH')) {
    sanitizedEnv.push({ key: 'BASE_PATH', value: routePath });
  }
  if (runtime !== 'React Static' && !sanitizedEnv.some((e) => e.key === 'HOST')) {
    sanitizedEnv.push({ key: 'HOST', value: '127.0.0.1' });
  }
  if (runtime !== 'React Static' && !sanitizedEnv.some((e) => e.key === 'NO_BROWSER')) {
    sanitizedEnv.push({ key: 'NO_BROWSER', value: '1' });
  }

  const category: AppCategory = websockets
    ? 'websocket'
    : runtime === 'React Static'
    ? 'frontend'
    : 'backend';

  const appRecord: PaasApp = {
    id: existing?.id || `app-${cleanName}`,
    name: cleanName,
    description:
      input.sourceType === 'zip'
        ? `Deployed from ${sourceRef}`
        : `Deployed from ${sourceRef}`,
    runtime,
    category,
    status: 'Running',
    routePath,
    internalPort,
    ramUsedMb: runtime === 'React Static' ? 0 : existing?.ramUsedMb || 0,
    ramLimitMb,
    cpuPercent: 0,
    uptimeSeconds: 1,
    websockets,
    stripPrefix,
    startCommand,
    sourceType: input.sourceType,
    sourceRef,
    lastDeployedAt: new Date().toISOString(),
    env: sanitizedEnv.length > 0 ? sanitizedEnv : [{ key: 'PORT', value: String(internalPort) }],
  };

  if (runtime !== 'React Static') {
    await startOrUpdatePm2App(appRecord);
  }

  const caddySync = await upsertCaddyRoute(appRecord);
  if (!caddySync.synced && caddySync.detail && /failed|returned/i.test(caddySync.detail)) {
    throw new Error(caddySync.detail);
  }

  await mutateState((draft) => {
    const idx = draft.apps.findIndex((a) => a.id === appRecord.id);
    if (idx >= 0) {
      draft.apps[idx] = appRecord;
    } else {
      draft.apps.unshift(appRecord);
    }
  });

  return appRecord;
}

export async function removeApplication(appId: string): Promise<void> {
  const state = await readState();
  const target = state.apps.find((a) => a.id === appId);
  if (!target) {
    throw new Error(`Application "${appId}" not found.`);
  }

  if (target.runtime !== 'React Static') {
    await deletePm2App(target.name);
  }
  await removeCaddyRoute(target.id);

  const appDir = resolveSafeAppDir(target.name);
  await fs.rm(appDir, { recursive: true, force: true });

  await mutateState((draft) => {
    draft.apps = draft.apps.filter((a) => a.id !== appId);
  });
}
