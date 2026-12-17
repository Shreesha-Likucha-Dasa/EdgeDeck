import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileArchive,
  GitBranch,
  Loader2,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { AppRuntime, DeployAppPayload, EnvVar } from '../types/paas';
import { loadServerConfig, paasApi } from '../services/paasApi';
import { buildPublicUrl, normalizeRoutePath } from '../utils/formatters';

interface DeployModalProps {
  isOpen: boolean;
  onClose: () => void;
  funnelBaseUrl: string;
  currentUsedRamMb: number;
  totalRamMb: number;
  mode: 'mock' | 'live';
  onDeployComplete: (payload: DeployAppPayload) => Promise<void>;
}

function suggestDefaultRoute(name: string, runtime: AppRuntime, websockets: boolean): string {
  const slug =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-|-$/g, '') || 'service';
  if (websockets) return `/ws/${slug}`;
  if (runtime === 'React Static') return `/app/${slug}`;
  return `/api/${slug}`;
}

function detectRuntimeFromRepo(url: string): AppRuntime {
  const lower = url.toLowerCase();
  if (lower.includes('fastapi') || lower.includes('flask') || lower.includes('django') || lower.includes('py')) {
    return 'Python';
  }
  if (lower.includes('react') || lower.includes('vite') || lower.includes('portfolio') || lower.includes('static')) {
    return 'React Static';
  }
  return 'Node.js';
}

export function DeployModal({
  isOpen,
  onClose,
  funnelBaseUrl,
  currentUsedRamMb,
  totalRamMb,
  mode,
  onDeployComplete,
}: DeployModalProps) {
  const [sourceTab, setSourceTab] = useState<'zip' | 'git'>('zip');
  const [name, setName] = useState('');
  const [runtime, setRuntime] = useState<AppRuntime>('Node.js');
  const [repoUrl, setRepoUrl] = useState('https://github.com/devnode/edge-metrics-api');
  const [branch, setBranch] = useState('main');
  const [bundleFile, setBundleFile] = useState<{ name: string; sizeKb: number; file: File } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [routeEdited, setRouteEdited] = useState(false);
  const [routePath, setRoutePath] = useState('/api/service');
  const [startCommand, setStartCommand] = useState('');
  const [ramLimitMb, setRamLimitMb] = useState(256);
  const [websockets, setWebsockets] = useState(false);
  const [stripPrefix, setStripPrefix] = useState(true);
  const [envVars, setEnvVars] = useState<EnvVar[]>([{ key: 'NODE_ENV', value: 'production' }]);

  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectNotes, setInspectNotes] = useState<string[]>([]);
  const [inspectWarnings, setInspectWarnings] = useState<string[]>([]);

  const [isDeploying, setIsDeploying] = useState(false);
  const [buildLogs, setBuildLogs] = useState<string[]>([]);
  const [deployDone, setDeployDone] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!routeEdited) {
      setRoutePath(suggestDefaultRoute(name, runtime, websockets));
    }
  }, [name, runtime, websockets, routeEdited]);

  if (!isOpen) return null;

  const resetForm = () => {
    setName('');
    setRuntime('Node.js');
    setBundleFile(null);
    setRouteEdited(false);
    setStartCommand('');
    setRamLimitMb(256);
    setWebsockets(false);
    setStripPrefix(true);
    setEnvVars([{ key: 'NODE_ENV', value: 'production' }]);
    setIsInspecting(false);
    setInspectNotes([]);
    setInspectWarnings([]);
    setBuildLogs([]);
    setDeployDone(false);
    setDeployError(null);
    setIsDeploying(false);
  };

  const handleClose = () => {
    if (isDeploying) return;
    resetForm();
    onClose();
  };

  const handleZipSelection = async (file: File | undefined) => {
    if (!file) return;
    const sizeKb = Math.max(12, Math.round(file.size / 1024));
    setBundleFile({ name: file.name, sizeKb, file });
    setDeployError(null);
    setInspectNotes([]);
    setInspectWarnings([]);

    if (!name.trim()) {
      const inferred = file.name.replace(/\.zip$/i, '').replace(/[^a-zA-Z0-9-]+/g, '-').toLowerCase();
      setName(inferred);
      if (file.name.toLowerCase().includes('dist') || file.name.toLowerCase().includes('react')) {
        setRuntime('React Static');
        setRamLimitMb(128);
      }
    }

    if (mode !== 'live') return;

    setIsInspecting(true);
    try {
      const cfg = loadServerConfig();
      if (cfg.mode === 'live') {
        const res = await paasApi.inspectBundle(cfg, file);
        setName(res.name);
        setRuntime(res.runtime);
        setRoutePath(res.routePath);
        setRouteEdited(true);
        setStartCommand(res.startCommand);
        setStripPrefix(res.stripPrefix);
        setRamLimitMb(res.ramLimitMb);
        setWebsockets(res.websockets);
        if (res.env && res.env.length > 0) {
          setEnvVars(res.env);
        } else if (res.runtime === 'Node.js') {
          setEnvVars([{ key: 'NODE_ENV', value: 'production' }]);
        } else {
          setEnvVars([]);
        }
        setInspectNotes(res.notes || []);
        setInspectWarnings(res.warnings || []);
      }
    } catch {
      // Non-fatal: deploy endpoint also auto-detects on upload
    } finally {
      setIsInspecting(false);
    }
  };

  const projectedPercent = Math.min(
    100,
    Math.round(((currentUsedRamMb + Math.round(ramLimitMb * 0.45)) / totalRamMb) * 100)
  );

  const previewUrl = buildPublicUrl(
    funnelBaseUrl,
    normalizeRoutePath(routePath, name || 'service')
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = (name.trim() || (sourceTab === 'zip' ? 'static-bundle' : 'edge-service'))
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-');

    if (mode === 'live' && sourceTab === 'zip' && !bundleFile?.file) {
      setDeployError('Please select or drop a .zip bundle before deploying in Live Server mode.');
      return;
    }

    const payload: DeployAppPayload = {
      name: cleanName,
      runtime,
      sourceType: sourceTab,
      repoUrl: sourceTab === 'git' ? repoUrl.trim() : undefined,
      branch: sourceTab === 'git' ? branch.trim() || 'main' : undefined,
      bundleName: sourceTab === 'zip' ? bundleFile?.name || `${cleanName}-bundle.zip` : undefined,
      bundleSizeKb: sourceTab === 'zip' ? bundleFile?.sizeKb || 420 : undefined,
      bundleFile: sourceTab === 'zip' ? bundleFile?.file : undefined,
      routePath: normalizeRoutePath(routePath, cleanName),
      startCommand: startCommand.trim(),
      ramLimitMb,
      websockets,
      stripPrefix,
      env: envVars.filter((row) => row.key.trim() !== ''),
    };

    setIsDeploying(true);
    setDeployError(null);
    setDeployDone(false);

    if (mode === 'live') {
      setBuildLogs([
        `[1/3] Dispatching deployment payload for "${cleanName}" to ${funnelBaseUrl}...`,
      ]);
      try {
        await onDeployComplete(payload);
        setBuildLogs((prev) => [
          ...prev,
          `[2/3] Service unit created with ${ramLimitMb} MB cgroup cap.`,
          `[3/3] Caddy route ${payload.routePath} active -> Running`,
        ]);
        setDeployDone(true);
        setTimeout(() => {
          resetForm();
          onClose();
        }, 700);
      } catch (err) {
        setDeployError(err instanceof Error ? err.message : 'Deployment failed');
        setIsDeploying(false);
      }
      return;
    }

    // Mock Mode realistic step-by-step build & Caddy route-binding stream
    const steps = [
      sourceTab === 'zip'
        ? `[1/5] Streaming ${payload.bundleName} (${payload.bundleSizeKb} KB) to /srv/apps/${cleanName}...`
        : `[1/5] Cloning ${payload.repoUrl} (branch: ${payload.branch})...`,
      runtime === 'React Static'
        ? `[2/5] Verified static index.html + hashed assets (React Static runtime)...`
        : `[2/5] Auto-detected ${runtime} runtime · installing production dependencies...`,
      `[3/5] Applying systemd cgroup memory.max=${ramLimitMb}M & assigning internal port...`,
      `[4/5] Binding Caddy route ${payload.routePath}*${websockets ? ' (WebSocket upgrade ON)' : ''} & reloading TLS Funnel...`,
      `[5/5] Health check GET ${payload.routePath} returned 200 OK · Service Running`,
    ];

    setBuildLogs([steps[0]]);
    for (let i = 1; i < steps.length; i++) {
      await new Promise((res) => setTimeout(res, 420));
      setBuildLogs((prev) => [...prev, steps[i]]);
    }

    await onDeployComplete(payload);
    setDeployDone(true);
    setIsDeploying(false);

    setTimeout(() => {
      resetForm();
      onClose();
    }, 650);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="deploy-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-[#111114]/95 backdrop-blur-xl border border-[#27272A] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#27272A]">
          <div>
            <h2 id="deploy-modal-title" className="text-base font-semibold text-zinc-100">
              Deploy Application
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Package a service with a hard cgroup RAM ceiling and automatic Caddy Funnel route.
            </p>
          </div>
          <button
            type="button"
            disabled={isDeploying}
            onClick={handleClose}
            aria-label="Close deploy modal"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Source Switcher */}
          <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#09090B] border border-[#27272A]">
            <button
              type="button"
              onClick={() => setSourceTab('zip')}
              className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md text-xs font-medium transition-colors ${
                sourceTab === 'zip'
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <FileArchive className="w-3.5 h-3.5" />
              Upload Bundle (.zip)
            </button>
            <button
              type="button"
              onClick={() => setSourceTab('git')}
              className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md text-xs font-medium transition-colors ${
                sourceTab === 'git'
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <GitBranch className="w-3.5 h-3.5" />
              Git Repository
            </button>
          </div>

          {/* Tab Content */}
          {sourceTab === 'zip' ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                handleZipSelection(e.dataTransfer.files?.[0]);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`cursor-pointer rounded-xl border border-dashed p-6 text-center transition-colors ${
                isDragging
                  ? 'border-emerald-400 bg-emerald-500/5'
                  : 'border-[#27272A] bg-[#09090B] hover:border-zinc-600'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip"
                className="hidden"
                onChange={(e) => handleZipSelection(e.target.files?.[0])}
              />
              <Upload className="w-6 h-6 text-zinc-400 mx-auto mb-2" />
              {bundleFile ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-emerald-400 font-mono">
                    {bundleFile.name} ({bundleFile.sizeKb} KB)
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    {isInspecting
                      ? 'Auto-detecting runtime, entry point, and routing...'
                      : 'Click or drop another .zip to replace'}
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-zinc-200">
                    Drop a React <span className="font-mono">dist/</span> or Node/Python source{' '}
                    <span className="font-mono">.zip</span>
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    Or leave empty in Mock Mode to simulate a bundle upload
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2 space-y-1.5">
                <label className="text-xs font-medium text-zinc-300">Repository URL</label>
                <input
                  type="text"
                  value={repoUrl}
                  onChange={(e) => {
                    setRepoUrl(e.target.value);
                    setRuntime(detectRuntimeFromRepo(e.target.value));
                  }}
                  placeholder="https://github.com/user/repo"
                  className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-zinc-300">Branch</label>
                <input
                  type="text"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  placeholder="main"
                  className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
              </div>
            </div>
          )}

          {/* Runtime & Name */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300">App Name</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. bookmarks-api"
                className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300">Runtime</label>
              <select
                value={runtime}
                onChange={(e) => setRuntime(e.target.value as AppRuntime)}
                className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs text-zinc-100 focus:outline-none focus:border-zinc-500"
              >
                <option value="Node.js">Node.js (v22 LTS)</option>
                <option value="Python">Python (3.12 / Uvicorn)</option>
                <option value="React Static">React Static (Caddy file_server)</option>
              </select>
            </div>
          </div>

          {/* Public Route Preview + Start Command */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300">Caddy Path Route</label>
              <input
                type="text"
                value={routePath}
                onChange={(e) => {
                  setRouteEdited(true);
                  setRoutePath(e.target.value);
                }}
                placeholder="/api/service"
                className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
              />
              <p className="text-[11px] font-mono text-emerald-400/90 truncate">
                Live URL: {previewUrl}
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300">
                Start Command <span className="text-zinc-500 font-normal">(optional)</span>
              </label>
              <input
                type="text"
                value={startCommand}
                onChange={(e) => setStartCommand(e.target.value)}
                placeholder={
                  runtime === 'Python'
                    ? 'uvicorn main:app --port $PORT'
                    : runtime === 'React Static'
                    ? 'caddy file-server --root dist'
                    : 'node dist/server.js'
                }
                className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
              />
              <p className="text-[11px] text-zinc-500">
                12-Factor auto-detect reads Procfile, package.json, or pyproject.toml
              </p>
            </div>
          </div>

          {/* Memory Limit Slider & WebSocket Toggle */}
          <div className="rounded-xl bg-[#09090B] border border-[#27272A] p-4 space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">Memory Limit (cgroup ceiling)</span>
                <span className="font-mono tabular-nums text-zinc-100 font-semibold">
                  {ramLimitMb} MB
                  <span className="text-zinc-500 font-normal ml-2">
                    (Projected node load: {projectedPercent}%)
                  </span>
                </span>
              </div>
              <input
                type="range"
                min={128}
                max={1024}
                step={64}
                value={ramLimitMb}
                onChange={(e) => setRamLimitMb(Number(e.target.value))}
                className="w-full accent-emerald-500 cursor-pointer"
              />
              <div className="flex justify-between text-[11px] font-mono text-zinc-500">
                <span>128 MB</span>
                <span>512 MB</span>
                <span>1,024 MB</span>
              </div>
            </div>

            <div className="pt-3 border-t border-[#27272A] flex items-center justify-between gap-4">
              <div>
                <p className="text-xs font-medium text-zinc-200">WebSocket Upgrade Support</p>
                <p className="text-[11px] text-zinc-500">
                  Configures Caddy Connection/Upgrade pass-through headers
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={websockets}
                onClick={() => setWebsockets((v) => !v)}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border border-[#27272A] transition-colors ${
                  websockets ? 'bg-emerald-500' : 'bg-zinc-800'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white transition-transform mt-[1px] ${
                    websockets ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {runtime !== 'React Static' && (
              <div className="pt-3 border-t border-[#27272A] flex items-center justify-between gap-4">
                <div>
                  <p className="text-xs font-medium text-zinc-200">Strip Path Prefix</p>
                  <p className="text-[11px] text-zinc-500">
                    ON: forwards <span className="font-mono">/</span> to apps built for root; OFF: keeps route prefix &amp; injects <span className="font-mono">BASE_PATH</span>
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={stripPrefix}
                  onClick={() => setStripPrefix((v) => !v)}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border border-[#27272A] transition-colors ${
                    stripPrefix ? 'bg-emerald-500' : 'bg-zinc-800'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white transition-transform mt-[1px] ${
                      stripPrefix ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            )}
          </div>

          {(inspectNotes.length > 0 || inspectWarnings.length > 0) && (
            <div className="rounded-xl bg-[#09090B] border border-[#27272A] p-3.5 space-y-1.5">
              {inspectNotes.map((note, idx) => (
                <p key={`n-${idx}`} className="text-[11px] text-emerald-300/90">
                  • {note}
                </p>
              ))}
              {inspectWarnings.map((warn, idx) => (
                <p key={`w-${idx}`} className="text-[11px] text-amber-300">
                  ⚠ {warn}
                </p>
              ))}
            </div>
          )}

          {/* Environment Variables Editor */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-300">Environment Variables</label>
              <button
                type="button"
                onClick={() => setEnvVars((prev) => [...prev, { key: '', value: '' }])}
                className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                Add variable
              </button>
            </div>
            <div className="space-y-2">
              {envVars.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(e) =>
                      setEnvVars((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item))
                      )
                    }
                    placeholder="KEY"
                    className="w-2/5 h-8 px-2.5 rounded-md bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                  />
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) =>
                      setEnvVars((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, value: e.target.value } : item
                        )
                      )
                    }
                    placeholder="value"
                    className="flex-1 h-8 px-2.5 rounded-md bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                  />
                  <button
                    type="button"
                    onClick={() => setEnvVars((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1.5 text-zinc-500 hover:text-rose-400 transition-colors"
                    aria-label="Remove environment variable"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Live Build Progress Log */}
          {buildLogs.length > 0 && (
            <div className="rounded-xl bg-[#09090B] border border-[#27272A] p-3.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-zinc-400 mb-1">
                <span className="font-medium">Remote Build &amp; Caddy Route Binding</span>
                {deployDone ? (
                  <span className="inline-flex items-center gap-1 text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Live
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-amber-400">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Deploying
                  </span>
                )}
              </div>
              {buildLogs.map((line, i) => (
                <p key={i} className="text-xs font-mono text-zinc-300 leading-relaxed">
                  {line}
                </p>
              ))}
            </div>
          )}

          {deployError && (
            <p className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2">
              {deployError}
            </p>
          )}

          {/* Footer */}
          <div className="pt-3 border-t border-[#27272A] flex items-center justify-end gap-2.5">
            <button
              type="button"
              disabled={isDeploying}
              onClick={handleClose}
              className="px-4 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-zinc-300 hover:bg-zinc-900 transition-colors disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isDeploying}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white transition-colors disabled:opacity-60"
            >
              {isDeploying ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Deploying...
                </>
              ) : (
                'Deploy to Lubuntu Node'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
