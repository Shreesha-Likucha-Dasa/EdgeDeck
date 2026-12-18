import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowUp,
  Download,
  Edit3,
  Eye,
  File,
  Folder,
  FolderPlus,
  FolderUp,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { paasApi } from '../services/paasApi';
import { FileListResponse, ServerConfig, ServerFileEntry } from '../types/paas';

interface FilesViewProps {
  serverConfig: ServerConfig;
  onNotify: (title: string, description?: string, tone?: 'info' | 'success' | 'warning' | 'error') => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

interface MockNode {
  isDir: boolean;
  content?: string;
  modifiedAt: string;
}

function createInitialMockFs(): Record<string, MockNode> {
  const now = new Date().toISOString();
  return {
    '/srv': { isDir: true, modifiedAt: now },
    '/srv/apps': { isDir: true, modifiedAt: now },
    '/srv/apps/notes-api': { isDir: true, modifiedAt: now },
    '/srv/apps/notes-api/server.js': {
      isDir: false,
      content: 'import express from "express";\nconst app = express();\napp.listen(process.env.PORT || 4001);\n',
      modifiedAt: now,
    },
    '/srv/apps/notes-api/package.json': {
      isDir: false,
      content: '{\n  "name": "notes-api",\n  "version": "1.0.0"\n}\n',
      modifiedAt: now,
    },
    '/srv/paas': { isDir: true, modifiedAt: now },
    '/srv/paas/state.json': {
      isDir: false,
      content: '{\n  "version": 1,\n  "apps": []\n}\n',
      modifiedAt: now,
    },
    '/tmp': { isDir: true, modifiedAt: now },
  };
}

export function FilesView({ serverConfig, onNotify }: FilesViewProps) {
  const [data, setData] = useState<FileListResponse | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  const [renameTarget, setRenameTarget] = useState<ServerFileEntry | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<ServerFileEntry | null>(null);

  const [editorState, setEditorState] = useState<{
    path: string;
    name: string;
    content: string;
    saving: boolean;
  } | null>(null);

  const [mockFs, setMockFs] = useState<Record<string, MockNode>>(() => createInitialMockFs());

  const fileUploadRef = useRef<HTMLInputElement>(null);
  const folderUploadRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (folderUploadRef.current) {
      folderUploadRef.current.setAttribute('webkitdirectory', '');
      folderUploadRef.current.setAttribute('directory', '');
    }
  }, []);

  const buildMockListing = useCallback(
    (dirPath = '/srv/apps', fsSnapshot = mockFs): FileListResponse => {
      const clean = dirPath.replace(/\/+$/, '') || '/';
      const prefix = clean === '/' ? '/' : `${clean}/`;
      const seen = new Set<string>();
      const entries: ServerFileEntry[] = [];

      for (const [fullPath, node] of Object.entries(fsSnapshot)) {
        if (!fullPath.startsWith(prefix) || fullPath === clean) continue;
        const rest = fullPath.slice(prefix.length);
        if (rest.includes('/')) continue;
        if (seen.has(rest)) continue;
        seen.add(rest);
        entries.push({
          name: rest,
          path: fullPath,
          isDir: node.isDir,
          sizeBytes: node.isDir ? 0 : (node.content || '').length,
          modifiedAt: node.modifiedAt,
          permissions: node.isDir ? 'drwxr-xr-x' : '-rw-r--r--',
          previewable: !node.isDir,
        });
      }

      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      const parent = clean === '/' ? null : clean.slice(0, clean.lastIndexOf('/')) || '/';
      return {
        currentPath: clean,
        parentPath: parent,
        roots: [
          { label: 'Apps Dir', path: '/srv/apps' },
          { label: 'EdgeDeck State', path: '/srv/paas' },
          { label: '/tmp', path: '/tmp' },
        ],
        entries,
      };
    },
    [mockFs]
  );

  const loadDirectory = useCallback(
    async (targetPath?: string) => {
      setLoading(true);
      setError(null);
      try {
        if (serverConfig.mode === 'mock') {
          const mockRes = buildMockListing(targetPath || data?.currentPath || '/srv/apps');
          setData(mockRes);
          setPathInput(mockRes.currentPath);
          return;
        }
        const res = await paasApi.listFiles(serverConfig, targetPath);
        setData(res);
        setPathInput(res.currentPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to load directory.';
        setError(msg);
      } finally {
        setLoading(false);
      }
    },
    [serverConfig, buildMockListing, data?.currentPath]
  );

  useEffect(() => {
    loadDirectory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverConfig.mode, serverConfig.serverBaseUrl]);

  const filteredEntries = useMemo(() => {
    if (!data) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return data.entries;
    return data.entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [data, searchQuery]);

  const currentPath = data?.currentPath || '';

  const handleUploadFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !currentPath) return;
    const items = Array.from(fileList).map((f) => ({
      file: f,
      relativePath: f.webkitRelativePath || f.name,
    }));

    setBusyAction(`Uploading ${items.length} item(s)...`);
    try {
      if (serverConfig.mode === 'mock') {
        const nextFs = { ...mockFs };
        const now = new Date().toISOString();
        for (const item of items) {
          const rel = (item.relativePath || item.file.name).replace(/^\/+/, '');
          const parts = rel.split('/');
          let cur = currentPath === '/' ? '' : currentPath;
          for (let i = 0; i < parts.length - 1; i++) {
            cur = `${cur}/${parts[i]}`;
            if (!nextFs[cur]) nextFs[cur] = { isDir: true, modifiedAt: now };
          }
          const full = `${currentPath === '/' ? '' : currentPath}/${rel}`;
          const text = await item.file.text().catch(() => '');
          nextFs[full] = { isDir: false, content: text, modifiedAt: now };
        }
        setMockFs(nextFs);
        setData(buildMockListing(currentPath, nextFs));
        onNotify('Mock upload complete', `${items.length} file(s) added`, 'success');
        return;
      }

      const res = await paasApi.uploadFiles(serverConfig, currentPath, items);
      onNotify('Upload complete', `${res.uploaded} file(s) uploaded to ${currentPath}`, 'success');
      await loadDirectory(currentPath);
    } catch (err) {
      onNotify('Upload failed', err instanceof Error ? err.message : undefined, 'error');
    } finally {
      setBusyAction(null);
      if (fileUploadRef.current) fileUploadRef.current.value = '';
      if (folderUploadRef.current) folderUploadRef.current.value = '';
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || !currentPath) return;

    setBusyAction('Creating folder...');
    try {
      if (serverConfig.mode === 'mock') {
        const target = `${currentPath === '/' ? '' : currentPath}/${trimmed}`;
        const nextFs = { ...mockFs, [target]: { isDir: true, modifiedAt: new Date().toISOString() } };
        setMockFs(nextFs);
        setData(buildMockListing(currentPath, nextFs));
      } else {
        await paasApi.createFolder(serverConfig, currentPath, trimmed);
        await loadDirectory(currentPath);
      }
      setNewFolderName('');
      setNewFolderOpen(false);
      onNotify('Folder created', trimmed, 'success');
    } catch (err) {
      onNotify('Create folder failed', err instanceof Error ? err.message : undefined, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    setBusyAction('Renaming...');
    try {
      if (serverConfig.mode === 'mock') {
        const nextName = renameValue.trim();
        const nextPath = `${currentPath === '/' ? '' : currentPath}/${nextName}`;
        const nextFs: Record<string, MockNode> = {};
        for (const [k, v] of Object.entries(mockFs)) {
          if (k === renameTarget.path) {
            nextFs[nextPath] = v;
          } else if (k.startsWith(renameTarget.path + '/')) {
            nextFs[nextPath + k.slice(renameTarget.path.length)] = v;
          } else {
            nextFs[k] = v;
          }
        }
        setMockFs(nextFs);
        setData(buildMockListing(currentPath, nextFs));
      } else {
        await paasApi.renameFileOrFolder(serverConfig, renameTarget.path, renameValue.trim());
        await loadDirectory(currentPath);
      }
      onNotify('Renamed', `${renameTarget.name} → ${renameValue.trim()}`, 'success');
      setRenameTarget(null);
    } catch (err) {
      onNotify('Rename failed', err instanceof Error ? err.message : undefined, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!confirmDelete) return;
    setBusyAction(`Deleting ${confirmDelete.name}...`);
    try {
      if (serverConfig.mode === 'mock') {
        const nextFs: Record<string, MockNode> = {};
        for (const [k, v] of Object.entries(mockFs)) {
          if (k === confirmDelete.path || k.startsWith(confirmDelete.path + '/')) continue;
          nextFs[k] = v;
        }
        setMockFs(nextFs);
        setData(buildMockListing(currentPath, nextFs));
      } else {
        await paasApi.deleteFileOrFolder(serverConfig, confirmDelete.path);
        await loadDirectory(currentPath);
      }
      onNotify('Deleted', confirmDelete.name, 'info');
      setConfirmDelete(null);
    } catch (err) {
      onNotify('Delete failed', err instanceof Error ? err.message : undefined, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownload = async (entry: ServerFileEntry) => {
    setBusyAction(entry.isDir ? `Zipping ${entry.name}...` : `Downloading ${entry.name}...`);
    try {
      if (serverConfig.mode === 'mock') {
        const text = mockFs[entry.path]?.content ?? `Mock export for ${entry.path}`;
        const blob = new Blob([text], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = entry.isDir ? `${entry.name}.zip` : entry.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return;
      }
      await paasApi.downloadFileOrFolder(
        serverConfig,
        entry.path,
        entry.isDir ? `${entry.name}.zip` : entry.name
      );
      onNotify('Download started', entry.isDir ? `${entry.name}.zip` : entry.name, 'success');
    } catch (err) {
      onNotify('Download failed', err instanceof Error ? err.message : undefined, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenPreview = async (entry: ServerFileEntry) => {
    try {
      if (serverConfig.mode === 'mock') {
        setEditorState({
          path: entry.path,
          name: entry.name,
          content: mockFs[entry.path]?.content || '',
          saving: false,
        });
        return;
      }
      const res = await paasApi.readFileText(serverConfig, entry.path);
      setEditorState({
        path: res.path,
        name: res.name,
        content: res.content,
        saving: false,
      });
    } catch (err) {
      onNotify('Unable to open file', err instanceof Error ? err.message : undefined, 'error');
    }
  };

  const handleSaveEditor = async () => {
    if (!editorState) return;
    setEditorState((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      if (serverConfig.mode === 'mock') {
        const nextFs = {
          ...mockFs,
          [editorState.path]: {
            isDir: false,
            content: editorState.content,
            modifiedAt: new Date().toISOString(),
          },
        };
        setMockFs(nextFs);
        setData(buildMockListing(currentPath, nextFs));
      } else {
        await paasApi.writeFileText(serverConfig, editorState.path, editorState.content);
        await loadDirectory(currentPath);
      }
      onNotify('File saved', editorState.name, 'success');
      setEditorState(null);
    } catch (err) {
      onNotify('Save failed', err instanceof Error ? err.message : undefined, 'error');
      setEditorState((prev) => (prev ? { ...prev, saving: false } : null));
    }
  };

  const handleExtractZip = async (entry: ServerFileEntry) => {
    setBusyAction(`Extracting ${entry.name}...`);
    try {
      if (serverConfig.mode === 'mock') {
        onNotify('Mock extract complete', `Extracted ${entry.name} into ${currentPath}`, 'success');
        return;
      }
      const res = await paasApi.extractZipFile(serverConfig, entry.path);
      onNotify('Archive extracted', `Extracted into ${res.extractedTo}`, 'success');
      await loadDirectory(currentPath);
    } catch (err) {
      onNotify('Extract failed', err instanceof Error ? err.message : undefined, 'error');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Hidden file / folder inputs */}
      <input
        ref={fileUploadRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => handleUploadFileList(e.target.files)}
      />
      <input
        ref={folderUploadRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => handleUploadFileList(e.target.files)}
      />

      {/* Top Controls Card */}
      <div className="rounded-2xl bg-[#111114] border border-[#27272A] p-4 space-y-3">
        {/* Quick Root Bookmarks */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] uppercase tracking-wider text-zinc-500 font-medium mr-1">
            Locations:
          </span>
          {(data?.roots || []).map((root) => {
            const active = currentPath === root.path;
            return (
              <button
                key={root.path}
                type="button"
                onClick={() => loadDirectory(root.path)}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors ${
                  active
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : 'bg-[#09090B] border-[#27272A] text-zinc-300 hover:border-zinc-600'
                }`}
              >
                {root.label}
              </button>
            );
          })}
        </div>

        {/* Path Navigation & Actions */}
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              loadDirectory(pathInput);
            }}
            className="flex-1 flex items-center gap-2"
          >
            <button
              type="button"
              disabled={!data?.parentPath || loading}
              onClick={() => data?.parentPath && loadDirectory(data.parentPath)}
              title="Up one folder"
              className="h-9 px-2.5 rounded-lg bg-[#09090B] border border-[#27272A] text-zinc-300 hover:bg-zinc-900 disabled:opacity-40 transition-colors"
            >
              <ArrowUp className="w-4 h-4" />
            </button>
            <input
              type="text"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              placeholder="/srv/apps"
              className="flex-1 h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
            />
            <button
              type="submit"
              disabled={loading}
              className="h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-medium text-zinc-200 hover:bg-zinc-900 transition-colors"
            >
              Go
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => loadDirectory(currentPath)}
              title="Refresh"
              className="h-9 px-2.5 rounded-lg bg-[#09090B] border border-[#27272A] text-zinc-300 hover:bg-zinc-900 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </form>

          {/* Upload / New Folder Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => fileUploadRef.current?.click()}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white transition-colors disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              Upload Files
            </button>
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => folderUploadRef.current?.click()}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-medium text-zinc-200 hover:bg-zinc-900 transition-colors disabled:opacity-50"
            >
              <FolderUp className="w-3.5 h-3.5 text-emerald-400" />
              Upload Folder
            </button>
            <button
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => {
                setNewFolderOpen((v) => !v);
                setNewFolderName('');
              }}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-medium text-zinc-200 hover:bg-zinc-900 transition-colors disabled:opacity-50"
            >
              <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
              New Folder
            </button>
          </div>
        </div>

        {/* Inline New Folder Bar */}
        {newFolderOpen && (
          <form onSubmit={handleCreateFolder} className="flex items-center gap-2 pt-1">
            <input
              type="text"
              autoFocus
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="New folder name (e.g. data-2026)"
              className="flex-1 sm:max-w-xs h-8 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs text-zinc-100 focus:outline-none focus:border-emerald-500/60"
            />
            <button
              type="submit"
              className="h-8 px-3 rounded-lg bg-emerald-500 text-zinc-950 text-xs font-semibold hover:bg-emerald-400"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => setNewFolderOpen(false)}
              className="h-8 px-2.5 rounded-lg border border-[#27272A] text-xs text-zinc-400 hover:text-zinc-200"
            >
              Cancel
            </button>
          </form>
        )}

        {/* Filter + Status */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter current folder..."
              className="w-full h-8 pl-8 pr-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-600"
            />
          </div>
          <div className="text-[11px] text-zinc-400 flex items-center gap-2">
            {busyAction ? (
              <span className="inline-flex items-center gap-1.5 text-emerald-300">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {busyAction}
              </span>
            ) : (
              <span>
                {filteredEntries.length} item(s) · Drag &amp; drop files anywhere below to upload
              </span>
            )}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* File List / Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          handleUploadFileList(e.dataTransfer.files);
        }}
        className={`rounded-2xl bg-[#111114] border transition-colors overflow-hidden ${
          isDragging ? 'border-emerald-400 bg-emerald-500/5' : 'border-[#27272A]'
        }`}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#27272A] text-[11px] uppercase tracking-wider text-zinc-500">
                <th className="py-3 px-4 font-medium">Name</th>
                <th className="py-3 px-4 font-medium hidden sm:table-cell">Size</th>
                <th className="py-3 px-4 font-medium hidden md:table-cell">Modified</th>
                <th className="py-3 px-4 font-medium hidden lg:table-cell">Permissions</th>
                <th className="py-3 px-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#27272A]/60 text-xs">
              {loading && !data ? (
                <tr>
                  <td colSpan={5} className="py-12 text-center text-zinc-500">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2" />
                    Loading filesystem...
                  </td>
                </tr>
              ) : filteredEntries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-12 text-center text-zinc-500">
                    Empty directory. Upload files/folders or create a new folder above.
                  </td>
                </tr>
              ) : (
                filteredEntries.map((entry) => {
                  const isZip = !entry.isDir && entry.name.toLowerCase().endsWith('.zip');
                  return (
                    <tr
                      key={entry.path}
                      className="hover:bg-zinc-900/50 transition-colors group"
                    >
                      <td className="py-2.5 px-4">
                        {entry.isDir ? (
                          <button
                            type="button"
                            onClick={() => loadDirectory(entry.path)}
                            className="flex items-center gap-2.5 text-left font-medium text-zinc-100 hover:text-emerald-300 transition-colors"
                          >
                            <Folder className="w-4 h-4 text-amber-400 shrink-0" />
                            <span className="truncate max-w-[200px] sm:max-w-xs">{entry.name}</span>
                          </button>
                        ) : (
                          <div className="flex items-center gap-2.5 text-zinc-200">
                            <File className="w-4 h-4 text-zinc-500 shrink-0" />
                            <span className="truncate max-w-[200px] sm:max-w-xs font-mono text-[11px]">
                              {entry.name}
                            </span>
                          </div>
                        )}
                        <div className="sm:hidden text-[10px] text-zinc-500 mt-0.5 pl-6 font-mono">
                          {entry.isDir ? 'Folder' : formatBytes(entry.sizeBytes)}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-zinc-400 hidden sm:table-cell">
                        {entry.isDir ? '—' : formatBytes(entry.sizeBytes)}
                      </td>
                      <td className="py-2.5 px-4 text-zinc-400 hidden md:table-cell">
                        {formatTimestamp(entry.modifiedAt)}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-zinc-500 hidden lg:table-cell">
                        {entry.permissions}
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center justify-end gap-1">
                          {entry.previewable && (
                            <button
                              type="button"
                              onClick={() => handleOpenPreview(entry)}
                              title="View / Edit"
                              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {isZip && (
                            <button
                              type="button"
                              onClick={() => handleExtractZip(entry)}
                              title="Extract .zip here"
                              className="p-1.5 rounded-lg text-zinc-400 hover:text-amber-300 hover:bg-zinc-800"
                            >
                              <Archive className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDownload(entry)}
                            title={entry.isDir ? 'Download folder as .zip' : 'Download file'}
                            className="p-1.5 rounded-lg text-zinc-400 hover:text-emerald-300 hover:bg-zinc-800"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRenameTarget(entry);
                              setRenameValue(entry.name);
                            }}
                            title="Rename"
                            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(entry)}
                            title="Delete"
                            className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-400 hover:bg-zinc-800"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Rename Modal */}
      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
          <form
            onSubmit={handleRenameSubmit}
            className="w-full max-w-md rounded-2xl bg-[#111114] border border-[#27272A] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-100">Rename Item</h3>
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="p-1 text-zinc-400 hover:text-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <input
              type="text"
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="px-3 py-1.5 rounded-lg border border-[#27272A] text-xs text-zinc-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white"
              >
                Rename
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-[#111114] border border-[#27272A] p-5 space-y-4 shadow-2xl">
            <h3 className="text-sm font-semibold text-zinc-100">
              Delete {confirmDelete.isDir ? 'Folder' : 'File'}?
            </h3>
            <p className="text-xs text-zinc-400">
              This will permanently delete{' '}
              <span className="font-mono text-zinc-200">{confirmDelete.path}</span>
              {confirmDelete.isDir ? ' and everything inside it.' : '.'}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="px-3 py-1.5 rounded-lg border border-[#27272A] text-xs text-zinc-300"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeleteConfirm}
                className="px-3.5 py-1.5 rounded-lg bg-rose-500 text-white text-xs font-semibold hover:bg-rose-400"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Text Viewer / Editor Modal */}
      {editorState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm">
          <div className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-2xl bg-[#111114] border border-[#27272A] shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#27272A]">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-zinc-100 truncate">{editorState.name}</h3>
                <p className="text-[11px] font-mono text-zinc-500 truncate">{editorState.path}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditorState(null)}
                className="p-1.5 text-zinc-400 hover:text-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              value={editorState.content}
              onChange={(e) =>
                setEditorState((prev) => (prev ? { ...prev, content: e.target.value } : null))
              }
              spellCheck={false}
              className="flex-1 min-h-[360px] p-4 bg-[#09090B] text-xs font-mono text-zinc-100 focus:outline-none resize-none leading-relaxed"
            />
            <div className="px-5 py-3 border-t border-[#27272A] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditorState(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#27272A] text-xs text-zinc-300"
              >
                Close
              </button>
              <button
                type="button"
                disabled={editorState.saving}
                onClick={handleSaveEditor}
                className="px-4 py-1.5 rounded-lg bg-emerald-500 text-zinc-950 text-xs font-semibold hover:bg-emerald-400 disabled:opacity-50"
              >
                {editorState.saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
