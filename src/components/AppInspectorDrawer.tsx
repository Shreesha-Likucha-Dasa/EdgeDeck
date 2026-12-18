import { useEffect, useRef, useState } from 'react';
import {
  Copy,
  Eye,
  EyeOff,
  Pause,
  Play,
  Plus,
  RotateCw,
  Save,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { AppAction, EnvVar, LogEntry, PaasApp, ServerConfig } from '../types/paas';
import { paasApi } from '../services/paasApi';
import { buildCaddyBlock, buildPublicUrl, formatUptime } from '../utils/formatters';

interface AppInspectorDrawerProps {
  app: PaasApp | null;
  initialTab: 'logs' | 'routing' | 'env';
  funnelBaseUrl: string;
  serverConfig: ServerConfig;
  logs: LogEntry[];
  onAppendLog: (appId: string, entry: LogEntry) => void;
  onClearLogs: (appId: string) => void;
  onClose: () => void;
  onAppAction: (appId: string, action: AppAction) => void;
  onSaveEnvAndLimits: (appId: string, env: EnvVar[], ramLimitMb: number) => Promise<void>;
  onCopyText: (text: string, label: string) => void;
}

export function AppInspectorDrawer({
  app,
  initialTab,
  funnelBaseUrl,
  serverConfig,
  logs,
  onAppendLog,
  onClearLogs,
  onClose,
  onAppAction,
  onSaveEnvAndLimits,
  onCopyText,
}: AppInspectorDrawerProps) {
  const [activeTab, setActiveTab] = useState<'logs' | 'routing' | 'env'>(initialTab);
  const [logSearch, setLogSearch] = useState('');
  const [streamFilter, setStreamFilter] = useState<'all' | 'stdout' | 'stderr'>('all');
  const [autoScroll, setAutoScroll] = useState(true);

  const [draftEnv, setDraftEnv] = useState<EnvVar[]>([]);
  const [draftRamLimit, setDraftRamLimit] = useState(512);
  const [revealedKeys, setRevealedKeys] = useState<Record<number, boolean>>({});
  const [isEnvDirty, setIsEnvDirty] = useState(false);
  const [isSavingEnv, setIsSavingEnv] = useState(false);

  const terminalEndRef = useRef<HTMLDivElement>(null);
  const lastLoadedAppIdRef = useRef<string | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, app?.id]);

  useEffect(() => {
    if (!app) {
      lastLoadedAppIdRef.current = null;
      setIsEnvDirty(false);
      return;
    }
    const switchedApp = lastLoadedAppIdRef.current !== app.id;
    if (switchedApp || !isEnvDirty) {
      lastLoadedAppIdRef.current = app.id;
      setDraftEnv(app.env.map((e) => ({ ...e })));
      setDraftRamLimit(app.ramLimitMb);
      if (switchedApp) {
        setRevealedKeys({});
        setIsEnvDirty(false);
      }
    }
  }, [app, isEnvDirty]);

  useEffect(() => {
    if (autoScroll && activeTab === 'logs') {
      terminalEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logs, autoScroll, activeTab]);

  // Live WebSocket stream in Live Mode; realistic tailing in Mock Mode
  useEffect(() => {
    if (!app) return;

    if (serverConfig.mode === 'live') {
      let socket: WebSocket | null = null;
      try {
        socket = paasApi.connectLogsSocket(serverConfig, app.id, {
          onOpen: () => {
            onAppendLog(app.id, {
              id: `ws-open-${Date.now()}`,
              timestamp: new Date().toLocaleTimeString([], { hour12: false }),
              stream: 'system',
              message: `Connected to wss log stream for ${app.name}`,
            });
          },
          onMessage: (line) => {
            onAppendLog(app.id, {
              id: `ws-${Date.now()}-${Math.random()}`,
              timestamp: new Date().toLocaleTimeString([], { hour12: false }),
              stream: line.toLowerCase().includes('err') ? 'stderr' : 'stdout',
              message: line,
            });
          },
          onError: () => {
            onAppendLog(app.id, {
              id: `ws-err-${Date.now()}`,
              timestamp: new Date().toLocaleTimeString([], { hour12: false }),
              stream: 'stderr',
              message: 'WebSocket log stream connection error. Check Server Base URL & Bearer token.',
            });
          },
        });
      } catch {
        // Ignore invalid URL errors in live socket attempt
      }
      return () => {
        socket?.close();
      };
    }

    if (app.status !== 'Running') return;

    const sampleMessages: Record<string, string[]> = {
      Python: [
        `INFO:     127.0.0.1:${49000 + Math.floor(Math.random() * 999)} - "GET ${app.routePath}/items HTTP/1.1" 200 OK (3.2ms)`,
        `INFO:     SQLite WAL checkpoint clean · RSS ${app.ramUsedMb}MB / ${app.ramLimitMb}MB`,
      ],
      'Node.js': [
        `[ws] heartbeat ack latency=1.8ms active_clients=${8 + Math.floor(Math.random() * 10)}`,
        `[http] GET ${app.routePath}/health 200 1.4ms`,
      ],
      'React Static': [
        `200 GET ${app.routePath}/assets/main.css (brotli, 6.4 KB)`,
        `304 GET ${app.routePath}/ (conditional cache hit)`,
      ],
    };

    const timer = setInterval(() => {
      const pool = sampleMessages[app.runtime] ?? [`[app] health check OK`];
      const msg = pool[Math.floor(Math.random() * pool.length)];
      onAppendLog(app.id, {
        id: `sim-${Date.now()}-${Math.random()}`,
        timestamp: new Date().toLocaleTimeString([], { hour12: false }),
        stream: 'stdout',
        message: msg,
      });
    }, 3600);

    return () => clearInterval(timer);
  }, [app?.id, app?.status, serverConfig, onAppendLog]);

  if (!app) return null;

  const publicUrl = buildPublicUrl(funnelBaseUrl, app.routePath);
  const caddyBlock = buildCaddyBlock(app);
  const curlSnippet = app.websockets
    ? `npx wscat -c ${publicUrl.replace(/^https:/, 'wss:')}`
    : `curl -i ${publicUrl}`;

  const filteredLogs = logs.filter((entry) => {
    const matchesStream = streamFilter === 'all' || entry.stream === streamFilter;
    const q = logSearch.trim().toLowerCase();
    const matchesQuery = !q || entry.message.toLowerCase().includes(q);
    return matchesStream && matchesQuery;
  });

  const handleSaveEnv = async () => {
    setIsSavingEnv(true);
    try {
      await onSaveEnvAndLimits(
        app.id,
        draftEnv.filter((r) => r.key.trim() !== ''),
        draftRamLimit
      );
      setIsEnvDirty(false);
    } finally {
      setIsSavingEnv(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="flex-1" onClick={onClose} />
      <aside
        aria-label={`${app.name} inspector`}
        className="w-full max-w-2xl h-full bg-[#111114]/95 backdrop-blur-xl border-l border-[#27272A] flex flex-col shadow-2xl"
      >
        {/* Drawer Header */}
        <div className="px-6 py-4 border-b border-[#27272A] flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h2 className="text-base font-semibold text-zinc-100 truncate">{app.name}</h2>
              <span className="text-xs font-mono text-zinc-400">
                {app.status} · :{app.internalPort}
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-0.5 truncate">
              {app.runtime} · Up {formatUptime(app.uptimeSeconds)} · {app.sourceRef}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onAppAction(app.id, app.status === 'Running' ? 'stop' : 'start')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-[#27272A] text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors"
            >
              {app.status === 'Running' ? (
                <>
                  <Square className="w-3 h-3" />
                  Stop
                </>
              ) : (
                <>
                  <Play className="w-3 h-3" />
                  Start
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => onAppAction(app.id, 'restart')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-[#27272A] text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors"
            >
              <RotateCw className="w-3 h-3" />
              Restart
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close inspector"
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Tab Strip */}
        <div className="px-6 border-b border-[#27272A] flex items-center gap-6">
          {(
            [
              { id: 'logs', label: 'Live Logs' },
              { id: 'routing', label: 'Endpoints & Routing' },
              { id: 'env', label: 'Environment & Limits' },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`py-3 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-emerald-400 text-zinc-100'
                    : 'border-transparent text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Tab Content */}
        <div className="flex-1 overflow-hidden flex flex-col">
          {activeTab === 'logs' && (
            <div className="flex-1 flex flex-col overflow-hidden p-5 gap-3">
              {/* Log Controls */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={logSearch}
                      onChange={(e) => setLogSearch(e.target.value)}
                      placeholder="Filter log lines..."
                      className="w-full h-8 pl-8 pr-2.5 rounded-md bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                    />
                  </div>
                  <select
                    value={streamFilter}
                    onChange={(e) =>
                      setStreamFilter(e.target.value as 'all' | 'stdout' | 'stderr')
                    }
                    className="h-8 px-2 rounded-md bg-[#09090B] border border-[#27272A] text-xs text-zinc-300 focus:outline-none"
                  >
                    <option value="all">All streams</option>
                    <option value="stdout">stdout</option>
                    <option value="stderr">stderr</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAutoScroll((v) => !v)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-[#27272A] text-xs font-medium transition-colors ${
                      autoScroll
                        ? 'text-emerald-300 bg-emerald-500/10'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {autoScroll ? (
                      <>
                        <Pause className="w-3 h-3" />
                        Auto-scroll ON
                      </>
                    ) : (
                      <>
                        <Play className="w-3 h-3" />
                        Paused
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => onClearLogs(app.id)}
                    className="px-2.5 py-1.5 rounded-md border border-[#27272A] text-xs text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                  >
                    Clear
                  </button>
                </div>
              </div>

              {/* Terminal Viewport */}
              <div className="flex-1 overflow-y-auto rounded-xl bg-[#09090B] border border-[#27272A] p-4 font-mono text-xs space-y-1.5">
                {filteredLogs.length === 0 ? (
                  <p className="text-zinc-600">No log lines match your filter.</p>
                ) : (
                  filteredLogs.map((entry) => (
                    <div key={entry.id} className="flex items-start gap-2.5 leading-relaxed">
                      <span className="text-zinc-600 shrink-0 tabular-nums">{entry.timestamp}</span>
                      <span
                        className={`shrink-0 uppercase text-[10px] mt-0.5 ${
                          entry.stream === 'stderr'
                            ? 'text-rose-400'
                            : entry.stream === 'system'
                            ? 'text-amber-400'
                            : 'text-emerald-500'
                        }`}
                      >
                        {entry.stream}
                      </span>
                      <span
                        className={`break-all ${
                          entry.stream === 'stderr'
                            ? 'text-rose-200'
                            : entry.stream === 'system'
                            ? 'text-zinc-400'
                            : 'text-zinc-200'
                        }`}
                      >
                        {entry.message}
                      </span>
                    </div>
                  ))
                )}
                <div ref={terminalEndRef} />
              </div>
            </div>
          )}

          {activeTab === 'routing' && (
            <div className="flex-1 overflow-y-auto p-6 space-y-5">
              <div className="rounded-xl bg-[#09090B] border border-[#27272A] divide-y divide-[#27272A]">
                <div className="p-4 flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-[11px] text-zinc-500">Permanent Tailscale Funnel URL</p>
                    <p className="text-xs font-mono text-zinc-100 mt-1 truncate">{publicUrl}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onCopyText(publicUrl, `${app.name} URL`)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-[#27272A] text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 shrink-0"
                  >
                    <Copy className="w-3 h-3" />
                    Copy
                  </button>
                </div>

                <div className="p-4 grid grid-cols-2 gap-4 text-xs">
                  <div>
                    <p className="text-[11px] text-zinc-500">Caddy Path Matcher</p>
                    <p className="font-mono text-zinc-200 mt-1">{app.routePath}*</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-zinc-500">Internal Upstream</p>
                    <p className="font-mono text-zinc-200 mt-1 tabular-nums">
                      127.0.0.1:{app.internalPort}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-zinc-500">WebSocket Upgrade</p>
                    <p className={`mt-1 font-medium ${app.websockets ? 'text-sky-400' : 'text-zinc-400'}`}>
                      {app.websockets ? 'Enabled (Upgrade / Connection)' : 'Disabled (Standard HTTP)'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-zinc-500">Start Command</p>
                    <p className="font-mono text-zinc-300 mt-1 truncate" title={app.startCommand}>
                      {app.startCommand}
                    </p>
                  </div>
                </div>
              </div>

              {/* Caddy Route Block */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300">Caddy Route Block</span>
                  <button
                    type="button"
                    onClick={() => onCopyText(caddyBlock, 'Caddy route block')}
                    className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100"
                  >
                    <Copy className="w-3 h-3" />
                    Copy snippet
                  </button>
                </div>
                <pre className="p-4 rounded-xl bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-300 overflow-x-auto leading-relaxed">
                  {caddyBlock}
                </pre>
              </div>

              {/* Curl / Test Command */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300">Quick Endpoint Test</span>
                  <button
                    type="button"
                    onClick={() => onCopyText(curlSnippet, 'test command')}
                    className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-100"
                  >
                    <Copy className="w-3 h-3" />
                    Copy command
                  </button>
                </div>
                <pre className="p-3.5 rounded-xl bg-[#09090B] border border-[#27272A] text-xs font-mono text-emerald-300 overflow-x-auto">
                  {curlSnippet}
                </pre>
              </div>
            </div>
          )}

          {activeTab === 'env' && (
            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              {/* Memory Cap Adjuster */}
              <div className="rounded-xl bg-[#09090B] border border-[#27272A] p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-zinc-200">Container / cgroup Memory Limit</span>
                  <span className="font-mono tabular-nums text-zinc-100 font-semibold">
                    {draftRamLimit} MB
                  </span>
                </div>
                <input
                  type="range"
                  min={128}
                  max={1024}
                  step={64}
                  value={draftRamLimit}
                  onChange={(e) => {
                    setIsEnvDirty(true);
                    setDraftRamLimit(Number(e.target.value));
                  }}
                  className="w-full accent-emerald-500 cursor-pointer"
                />
                <div className="flex justify-between text-[11px] font-mono text-zinc-500">
                  <span>128 MB</span>
                  <span>Current RSS: {app.ramUsedMb} MB</span>
                  <span>1,024 MB</span>
                </div>
              </div>

              {/* Env Vars */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300">
                    Environment Variables ({draftEnv.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setIsEnvDirty(true);
                      setDraftEnv((prev) => [...prev, { key: '', value: '' }]);
                    }}
                    className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add variable
                  </button>
                </div>

                <div className="space-y-2">
                  {draftEnv.map((row, idx) => {
                    const revealed = Boolean(revealedKeys[idx]);
                    return (
                      <div key={idx} className="flex items-center gap-2">
                        <input
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          data-lpignore="true"
                          data-1p-ignore="true"
                          value={row.key}
                          onChange={(e) => {
                            setIsEnvDirty(true);
                            setDraftEnv((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, key: e.target.value } : item
                              )
                            );
                          }}
                          placeholder="KEY"
                          className="w-2/5 h-9 px-2.5 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                        />
                        <div className="relative flex-1">
                          <input
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            data-lpignore="true"
                            data-1p-ignore="true"
                            value={row.value}
                            onChange={(e) => {
                              setIsEnvDirty(true);
                              setDraftEnv((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, value: e.target.value } : item
                                )
                              );
                            }}
                            style={
                              !revealed
                                ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties)
                                : undefined
                            }
                            placeholder="value"
                            className="w-full h-9 pl-2.5 pr-8 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setRevealedKeys((prev) => ({ ...prev, [idx]: !prev[idx] }))
                            }
                            aria-label={revealed ? 'Hide value' : 'Reveal value'}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
                          >
                            {revealed ? (
                              <EyeOff className="w-3.5 h-3.5" />
                            ) : (
                              <Eye className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setIsEnvDirty(true);
                            setDraftEnv((prev) => prev.filter((_, i) => i !== idx));
                          }}
                          aria-label="Delete variable"
                          className="p-2 text-zinc-500 hover:text-rose-400 transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="pt-4 border-t border-[#27272A] flex justify-end">
                <button
                  type="button"
                  disabled={isSavingEnv}
                  onClick={handleSaveEnv}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white transition-colors disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  {isSavingEnv ? 'Saving...' : 'Save Changes & Apply Cap'}
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
