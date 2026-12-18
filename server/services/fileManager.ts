import AdmZip from 'adm-zip';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { serverConfig } from '../config.ts';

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

const PREVIEWABLE_EXTS = new Set([
  '.txt', '.log', '.json', '.md', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx',
  '.jsx', '.css', '.html', '.xml', '.yml', '.yaml', '.toml', '.ini', '.conf',
  '.cfg', '.env', '.sh', '.bash', '.csv', '.sql', '.svg',
]);

const PREVIEWABLE_NAMES = new Set([
  'procfile', '.env', '.gitignore', 'dockerfile', 'makefile', 'readme', 'license',
]);

export function isPreviewableFilename(name: string): boolean {
  const lower = name.toLowerCase();
  if (PREVIEWABLE_NAMES.has(lower) || lower.startsWith('.env')) {
    return true;
  }
  return PREVIEWABLE_EXTS.has(path.extname(lower));
}

function formatMode(mode: number, isDir: boolean): string {
  const perms = [
    mode & 0o400 ? 'r' : '-',
    mode & 0o200 ? 'w' : '-',
    mode & 0o100 ? 'x' : '-',
    mode & 0o040 ? 'r' : '-',
    mode & 0o020 ? 'w' : '-',
    mode & 0o010 ? 'x' : '-',
    mode & 0o004 ? 'r' : '-',
    mode & 0o002 ? 'w' : '-',
    mode & 0o001 ? 'x' : '-',
  ].join('');
  return (isDir ? 'd' : '-') + perms;
}

export function getFileRoots(): FileRootBookmark[] {
  const candidates: FileRootBookmark[] = [
    { label: 'Apps Dir', path: path.resolve(serverConfig.appsDir) },
    { label: 'Home', path: path.resolve(os.homedir()) },
    { label: 'EdgeDeck State', path: path.resolve(path.dirname(serverConfig.stateFile)) },
    { label: '/tmp', path: '/tmp' },
  ];
  const seen = new Set<string>();
  const unique: FileRootBookmark[] = [];
  for (const c of candidates) {
    if (!seen.has(c.path)) {
      seen.add(c.path);
      unique.push(c);
    }
  }
  return unique;
}

export function resolveFsPath(rawPath?: string): string {
  const fsRootLock = (process.env.PAAS_FS_ROOT || '').trim();
  const baseDefault = path.resolve(serverConfig.appsDir);
  const candidate = rawPath && rawPath.trim() ? rawPath.trim() : baseDefault;
  const resolved = path.resolve(candidate);

  if (fsRootLock) {
    const locked = path.resolve(fsRootLock);
    if (resolved !== locked && !resolved.startsWith(locked + path.sep)) {
      throw new Error(`Access restricted outside ${locked}`);
    }
  }
  return resolved;
}

function getProtectedDeletePaths(): Set<string> {
  return new Set([
    '/',
    '/bin',
    '/boot',
    '/dev',
    '/etc',
    '/home',
    '/lib',
    '/lib64',
    '/proc',
    '/root',
    '/sbin',
    '/srv',
    '/sys',
    '/tmp',
    '/usr',
    '/var',
    path.resolve(os.homedir()),
    path.resolve(serverConfig.appsDir),
    path.resolve(path.dirname(serverConfig.stateFile)),
  ]);
}

export async function listDirectory(rawPath?: string): Promise<FileListResponse> {
  let target = resolveFsPath(rawPath);
  try {
    await fs.access(target);
  } catch {
    if (!rawPath) {
      await fs.mkdir(target, { recursive: true });
    } else {
      throw new Error(`Directory not found: ${target}`);
    }
  }

  const st = await fs.stat(target);
  if (!st.isDirectory()) {
    target = path.dirname(target);
  }

  const dirEntries = await fs.readdir(target, { withFileTypes: true });
  const entries: ServerFileEntry[] = [];

  for (const ent of dirEntries) {
    const full = path.join(target, ent.name);
    try {
      const info = await fs.stat(full);
      const isDir = info.isDirectory();
      entries.push({
        name: ent.name,
        path: full,
        isDir,
        sizeBytes: isDir ? 0 : info.size,
        modifiedAt: info.mtime.toISOString(),
        permissions: formatMode(info.mode, isDir),
        previewable: !isDir && isPreviewableFilename(ent.name) && info.size <= 512 * 1024,
      });
    } catch {
      // Skip broken symlinks or unreadable entries
    }
  }

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const parent = path.dirname(target);
  return {
    currentPath: target,
    parentPath: parent !== target ? parent : null,
    roots: getFileRoots(),
    entries,
  };
}

export async function createDirectory(parentPath: string, name: string): Promise<string> {
  const cleanName = name.trim();
  if (!cleanName || cleanName.includes('/') || cleanName.includes('\\') || cleanName === '.' || cleanName === '..') {
    throw new Error('Folder name cannot be empty or contain slashes.');
  }
  const base = resolveFsPath(parentPath);
  const target = path.resolve(base, cleanName);
  if (!target.startsWith(base + path.sep)) {
    throw new Error('Invalid folder path.');
  }
  await fs.mkdir(target, { recursive: true });
  return target;
}

export async function renameEntry(oldPathRaw: string, newNameRaw: string): Promise<string> {
  const oldPath = resolveFsPath(oldPathRaw);
  const newName = newNameRaw.trim();
  if (!newName || newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') {
    throw new Error('New name cannot be empty or contain slashes.');
  }
  if (getProtectedDeletePaths().has(oldPath)) {
    throw new Error(`Cannot rename protected directory: ${oldPath}`);
  }
  const parent = path.dirname(oldPath);
  const target = path.resolve(parent, newName);
  await fs.rename(oldPath, target);
  return target;
}

export async function deleteEntry(rawPath: string): Promise<void> {
  const target = resolveFsPath(rawPath);
  if (getProtectedDeletePaths().has(target)) {
    throw new Error(`Cannot delete protected system or root path: ${target}`);
  }
  await fs.rm(target, { recursive: true, force: true });
}

export async function readTextFile(rawPath: string): Promise<{ path: string; name: string; content: string }> {
  const target = resolveFsPath(rawPath);
  const info = await fs.stat(target);
  if (info.isDirectory()) {
    throw new Error('Cannot read a directory as text.');
  }
  if (info.size > 512 * 1024) {
    throw new Error('File exceeds 512 KB preview/edit limit; please download it instead.');
  }
  const content = await fs.readFile(target, 'utf8');
  return { path: target, name: path.basename(target), content };
}

export async function writeTextFile(rawPath: string, content: string): Promise<void> {
  const target = resolveFsPath(rawPath);
  await fs.writeFile(target, content, 'utf8');
}

export async function buildFolderZipBuffer(dirPath: string): Promise<Buffer> {
  const resolved = resolveFsPath(dirPath);
  const zip = new AdmZip();
  let fileCount = 0;

  async function addDir(currentDir: string, relPrefix: string): Promise<void> {
    const items = await fs.readdir(currentDir, { withFileTypes: true });
    for (const item of items) {
      const full = path.join(currentDir, item.name);
      const rel = relPrefix ? path.posix.join(relPrefix, item.name) : item.name;
      if (item.isDirectory()) {
        await addDir(full, rel);
      } else if (item.isFile()) {
        fileCount++;
        if (fileCount > 15000) {
          throw new Error('Folder exceeds 15,000 files archive limit.');
        }
        const data = await fs.readFile(full);
        zip.addFile(rel, data);
      }
    }
  }

  await addDir(resolved, '');
  return zip.toBuffer();
}

export async function extractZipArchive(rawZipPath: string): Promise<string> {
  const zipPath = resolveFsPath(rawZipPath);
  const destDir = path.dirname(zipPath);
  const resolvedDest = path.resolve(destDir);
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();
  if (entries.length > 15000) {
    throw new Error('Zip archive exceeds 15,000 file limit.');
  }

  for (const entry of entries) {
    const cleanEntryName = entry.entryName.replace(/^\/+/, '');
    if (!cleanEntryName || cleanEntryName.startsWith('__MACOSX/')) continue;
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
  return resolvedDest;
}

export async function saveUploadedFiles(
  destDirRaw: string,
  uploaded: { tempPath: string; originalName: string; relativePath?: string }[]
): Promise<string[]> {
  const destDir = resolveFsPath(destDirRaw);
  await fs.mkdir(destDir, { recursive: true });
  const savedPaths: string[] = [];

  for (const item of uploaded) {
    const relRaw = (item.relativePath || item.originalName || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relRaw) continue;
    const targetPath = path.resolve(destDir, relRaw);
    if (!targetPath.startsWith(destDir + path.sep)) {
      throw new Error(`Unsafe relative upload path: ${relRaw}`);
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    // Copy + remove temp file so cross-filesystem moves (/tmp -> /home or /srv) succeed cleanly
    await fs.copyFile(item.tempPath, targetPath);
    await fs.rm(item.tempPath, { force: true }).catch(() => undefined);
    savedPaths.push(targetPath);
  }
  return savedPaths;
}
