import AdmZip from 'adm-zip';
import fs from 'fs/promises';
import path from 'path';
import { AppRuntime, EnvVar } from '../types.ts';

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

interface EdgedeckManifest {
  name?: string;
  runtime?: string;
  start?: string;
  startCommand?: string;
  route?: string;
  routePath?: string;
  stripPrefix?: boolean;
  ramLimitMb?: number;
  websockets?: boolean;
  env?: Record<string, string> | EnvVar[];
}

const IGNORE_ROOT_ENTRIES = new Set(['__MACOSX', '.DS_Store']);

/**
 * If a zip archive wrapped everything inside a single top-level folder
 * (common when right-clicking a folder to compress), lift its contents up to appDir.
 */
export async function unwrapSingleTopFolder(appDir: string): Promise<boolean> {
  const entries = (await fs.readdir(appDir, { withFileTypes: true })).filter(
    (e) => !IGNORE_ROOT_ENTRIES.has(e.name)
  );
  if (entries.length !== 1 || !entries[0].isDirectory()) {
    return false;
  }
  const innerDir = path.join(appDir, entries[0].name);
  const innerEntries = await fs.readdir(innerDir);
  for (const name of innerEntries) {
    const src = path.join(innerDir, name);
    const dst = path.join(appDir, name);
    await fs.rename(src, dst);
  }
  await fs.rm(innerDir, { recursive: true, force: true });
  return true;
}

async function listProjectFiles(rootDir: string, maxDepth = 3): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, relPrefix: string, depth: number) {
    if (depth > maxDepth) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (
        IGNORE_ROOT_ENTRIES.has(ent.name) ||
        ent.name === 'node_modules' ||
        ent.name === '.git' ||
        ent.name === '.venv' ||
        ent.name === '__pycache__'
      ) {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(path.join(dir, ent.name), rel, depth + 1);
      } else if (ent.isFile()) {
        results.push(rel);
      }
    }
  }
  await walk(rootDir, '', 0);
  return results;
}

async function readSnippet(filePath: string, maxBytes = 64 * 1024): Promise<string> {
  try {
    const fh = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/\.zip$/i, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'my-app';
}

export async function inspectProjectDirectory(
  appDir: string,
  hintName = 'my-app'
): Promise<BundleInspectionResult> {
  const files = await listProjectFiles(appDir, 2);
  const fileSet = new Set(files);
  const notes: string[] = [];
  const warnings: string[] = [];

  // 1. Optional edgedeck.json manifest
  let manifest: EdgedeckManifest | null = null;
  if (fileSet.has('edgedeck.json')) {
    try {
      manifest = JSON.parse(await fs.readFile(path.join(appDir, 'edgedeck.json'), 'utf8')) as EdgedeckManifest;
      notes.push('Loaded configuration from edgedeck.json.');
    } catch {
      warnings.push('Found edgedeck.json, but could not parse it as valid JSON.');
    }
  }

  // 2. Locate Procfile, package.json, requirements.txt, Python servers, static dist
  let pkgPath = fileSet.has('package.json') ? 'package.json' : '';
  if (!pkgPath) {
    pkgPath = files.find((f) => /^[a-zA-Z0-9_-]+\/package\.json$/.test(f)) || '';
  }
  const hasPkg = Boolean(pkgPath);

  const hasReq = fileSet.has('requirements.txt');
  const topPyFiles = files.filter((f) => !f.includes('/') && f.endsWith('.py'));
  const subPyFiles = files.filter((f) => /^[^/]+\/[^/]+\.py$/.test(f));

  const nodeEntryCandidates = [
    'server.mjs',
    'server.js',
    'index.mjs',
    'index.js',
    'app.mjs',
    'app.js',
  ];
  let detectedNodeEntry = nodeEntryCandidates.find((c) => fileSet.has(c)) || '';
  if (!detectedNodeEntry) {
    detectedNodeEntry =
      files.find((f) =>
        /^[a-zA-Z0-9_-]+\/(server|index|app)\.(mjs|js)$/.test(f)
      ) || '';
  }

  const hasStaticIndex =
    fileSet.has('dist/index.html') ||
    fileSet.has('build/index.html') ||
    fileSet.has('index.html');

  // 3. Determine runtime
  let runtime: AppRuntime = 'Node.js';
  if (manifest?.runtime === 'Python' || manifest?.runtime === 'React Static' || manifest?.runtime === 'Node.js') {
    runtime = manifest.runtime;
  } else if (hasReq || topPyFiles.length > 0) {
    runtime = 'Python';
  } else if (hasPkg || detectedNodeEntry) {
    runtime = 'Node.js';
  } else if (hasStaticIndex) {
    runtime = 'React Static';
  } else if (subPyFiles.length > 0) {
    runtime = 'Python';
  }

  // 4. Determine startCommand
  let startCommand = (manifest?.startCommand || manifest?.start || '').trim();
  let primaryCodeFile = '';

  if (!startCommand && fileSet.has('Procfile')) {
    const proc = await readSnippet(path.join(appDir, 'Procfile'), 4096);
    const webLine = proc.split('\n').find((l) => l.trim().startsWith('web:'));
    if (webLine) {
      startCommand = webLine.replace(/^web:\s*/, '').trim();
      notes.push('Auto-detected start command from Procfile.');
    }
  }

  if (!startCommand && runtime === 'Python') {
    const preferredNames = ['main.py', 'app.py', 'server.py'];
    let pyTarget = preferredNames.find((p) => fileSet.has(p)) || '';
    if (!pyTarget) {
      // Look for any top-level Python file that starts an HTTP/ASGI server
      for (const candidate of topPyFiles) {
        const src = await readSnippet(path.join(appDir, candidate));
        if (
          /ThreadingHTTPServer|HTTPServer|FastAPI|Flask|uvicorn|serve_forever|app\.run/.test(src)
        ) {
          pyTarget = candidate;
          break;
        }
      }
      if (!pyTarget && topPyFiles.length === 1) {
        pyTarget = topPyFiles[0];
      }
    }
    if (pyTarget) {
      primaryCodeFile = pyTarget;
      const src = await readSnippet(path.join(appDir, pyTarget));
      if (/\bFastAPI\s*\(/.test(src) && !/uvicorn\.run\s*\(/.test(src)) {
        const mod = pyTarget.replace(/\.py$/, '').replace(/\//g, '.');
        startCommand = `uvicorn ${mod}:app --host 127.0.0.1 --port $PORT`;
      } else {
        const extra = src.includes('--no-browser') ? ' --no-browser' : '';
        startCommand = `python3 ${pyTarget}${extra}`;
      }
      notes.push(`Auto-detected Python entry: ${pyTarget}`);
    }
  } else if (!startCommand && runtime === 'Node.js') {
    if (pkgPath) {
      const pkgDir = path.dirname(pkgPath);
      try {
        const pkg = JSON.parse(await fs.readFile(path.join(appDir, pkgPath), 'utf8')) as {
          main?: string;
          scripts?: Record<string, string>;
        };
        if (pkgPath === 'package.json') {
          if (pkg.scripts?.start) {
            startCommand = 'npm start';
            notes.push('Auto-detected "npm start" from package.json.');
          } else if (pkg.main) {
            startCommand = `node ${pkg.main}`;
            primaryCodeFile = pkg.main;
          }
        } else if (pkg.main) {
          const joined = path.posix.join(pkgDir, pkg.main);
          startCommand = `node ${joined}`;
          primaryCodeFile = joined;
          notes.push(`Auto-detected Node entry inside subfolder: ${joined}`);
        }
      } catch {
        // Ignore malformed package.json
      }
    }
    if (!startCommand && detectedNodeEntry) {
      startCommand = `node ${detectedNodeEntry}`;
      primaryCodeFile = detectedNodeEntry;
      notes.push(`Auto-detected Node entry: ${detectedNodeEntry}`);
    }
  } else if (runtime === 'React Static') {
    startCommand = 'caddy file-server --root dist';
    notes.push('Detected static web bundle.');
  }

  // Locate primary code file for static inspection if startCommand was from package.json/Procfile
  if (!primaryCodeFile && runtime !== 'React Static') {
    if (detectedNodeEntry) primaryCodeFile = detectedNodeEntry;
    else if (topPyFiles.length > 0) primaryCodeFile = topPyFiles[0];
  }

  // 5. Inspect source snippets for PORT, BASE_PATH, WebSockets
  const inspectTargets = new Set<string>(files.filter((f) => /\.(py|js|mjs|ts|html)$/i.test(f)).slice(0, 20));
  if (primaryCodeFile) inspectTargets.add(primaryCodeFile);

  let usesBasePath = false;
  let usesPortEnv = false;
  let usesWebsockets = Boolean(manifest?.websockets);

  for (const rel of inspectTargets) {
    const snippet = await readSnippet(path.join(appDir, rel), 48 * 1024);
    if (!snippet) continue;
    if (/BASE_PATH|ROOT_PATH|X-Forwarded-Prefix/i.test(snippet)) {
      usesBasePath = true;
    }
    if (/process\.env\.PORT|environ(?:\.get)?\s*\(\s*["']PORT["']|env_int\s*\(\s*["']PORT["']|os\.Getenv\s*\(\s*"PORT"/.test(snippet)) {
      usesPortEnv = true;
    }
    if (/\bWebSocketServer\b|\bsocket\.io\b|\bnew WebSocket\b/.test(snippet)) {
      usesWebsockets = true;
    }
  }

  const cleanName = sanitizeSlug(manifest?.name || hintName);
  const stripPrefix =
    typeof manifest?.stripPrefix === 'boolean'
      ? manifest.stripPrefix
      : runtime === 'React Static'
      ? true
      : !usesBasePath;

  const defaultRoute = usesWebsockets
    ? `/ws/${cleanName}`
    : runtime === 'React Static'
    ? `/app/${cleanName}`
    : `/${cleanName}`;
  const routePath = (manifest?.routePath || manifest?.route || defaultRoute).trim();

  if (runtime !== 'React Static') {
    if (usesBasePath && !stripPrefix) {
      notes.push(`Detected BASE_PATH support — EdgeDeck will auto-inject BASE_PATH=${routePath}.`);
    } else if (stripPrefix) {
      notes.push(`No BASE_PATH handler found — enabled Strip Path Prefix so your app serves at "/" seamlessly.`);
    }
    if (!usesPortEnv) {
      warnings.push('No PORT environment variable read detected — make sure your server listens on process.env.PORT / os.environ.get("PORT").');
    }
  }

  const env: EnvVar[] = [];
  if (manifest?.env) {
    if (Array.isArray(manifest.env)) {
      for (const row of manifest.env) {
        if (row?.key) env.push({ key: String(row.key), value: String(row.value ?? '') });
      }
    } else {
      for (const [k, v] of Object.entries(manifest.env)) {
        env.push({ key: k, value: String(v ?? '') });
      }
    }
  }
  if (runtime !== 'React Static' && !stripPrefix && !env.some((e) => e.key === 'BASE_PATH')) {
    env.push({ key: 'BASE_PATH', value: routePath });
  }

  const ramLimitMb =
    typeof manifest?.ramLimitMb === 'number'
      ? Math.min(1024, Math.max(128, manifest.ramLimitMb))
      : runtime === 'React Static'
      ? 128
      : 256;

  return {
    name: cleanName,
    runtime,
    routePath,
    startCommand,
    stripPrefix,
    ramLimitMb,
    websockets: usesWebsockets,
    usesBasePath,
    usesPortEnv,
    env,
    warnings,
    notes,
  };
}

export async function inspectZipBuffer(zipPath: string, originalName: string): Promise<BundleInspectionResult> {
  const tmpDir = await fs.mkdtemp(path.join(path.dirname(zipPath), 'inspect-'));
  try {
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries();
    if (entries.length > 10000) {
      throw new Error('Zip archive exceeds 10,000 file safety limit.');
    }
    const resolvedDest = path.resolve(tmpDir);
    for (const entry of entries) {
      const cleanName = entry.entryName.replace(/^\/+/, '');
      if (!cleanName || cleanName.startsWith('__MACOSX/')) continue;
      // Only extract lightweight metadata/code files for quick inspection
      if (entry.isDirectory) continue;
      const ext = path.extname(cleanName).toLowerCase();
      const base = path.basename(cleanName);
      const isInteresting =
        ['.json', '.py', '.js', '.mjs', '.ts', '.html', '.txt'].includes(ext) ||
        base === 'Procfile';
      if (!isInteresting) continue;
      const targetPath = path.resolve(resolvedDest, cleanName);
      if (!targetPath.startsWith(resolvedDest + path.sep)) continue;
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, entry.getData().subarray(0, 64 * 1024));
    }
    await unwrapSingleTopFolder(tmpDir);
    return await inspectProjectDirectory(tmpDir, originalName);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
