import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Copy,
  FolderOpen,
  GitBranch,
  Globe,
  LayoutDashboard,
  Menu,
  Plus,
  Radio,
  Server,
  Settings,
  X,
} from 'lucide-react';
import {
  BASE_SYSTEM_METRICS,
  createInitialHistory,
  INITIAL_DEPLOYMENTS,
  INITIAL_MOCK_APPS,
  INITIAL_MOCK_LOGS,
} from './data/mockPaasData';
import { loadServerConfig, paasApi, saveServerConfig } from './services/paasApi';
import {
  AppAction,
  AppFilterTab,
  DeployAppPayload,
  DeploymentRecord,
  EnvVar,
  LogEntry,
  MetricPoint,
  PaasApp,
  ServerConfig,
  SidebarSection,
  SystemMetrics,
} from './types/paas';
import { RamGuardianHeader } from './components/RamGuardianHeader';
import { AppsSection } from './components/AppsSection';
import { DeploymentsView } from './components/DeploymentsView';
import { RoutesView } from './components/RoutesView';
import { FilesView } from './components/FilesView';
import { SystemHealthView } from './components/SystemHealthView';
import { DeployModal } from './components/DeployModal';
import { AppInspectorDrawer } from './components/AppInspectorDrawer';
import { SettingsModal } from './components/SettingsModal';
import { ToastContainer, ToastMessage } from './components/ToastContainer';

const NAV_ITEMS: { id: SidebarSection | 'settings'; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'deployments', label: 'Deployments', icon: GitBranch },
  { id: 'routes', label: 'Routes & Endpoints', icon: Globe },
  { id: 'files', label: 'Files', icon: FolderOpen },
  { id: 'health', label: 'System Health', icon: Activity },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const VIEW_LABELS: Record<SidebarSection, string> = {
  overview: 'Overview',
  deployments: 'Deployments',
  routes: 'Routes & Endpoints',
  files: 'Files',
  health: 'System Health',
};

function computeSystemFromApps(
  apps: PaasApp[],
  baseUrl: string,
  prevCpu?: number
): SystemMetrics {
  const appsRam = apps.reduce(
    (sum, app) => sum + (app.status === 'Running' ? app.ramUsedMb : 0),
    0
  );
  const appsCpu = apps.reduce(
    (sum, app) => sum + (app.status === 'Running' ? app.cpuPercent : 0),
    0
  );
  const usedRamMb = Math.min(
    BASE_SYSTEM_METRICS.totalRamMb,
    BASE_SYSTEM_METRICS.osBaseRamMb + appsRam
  );
  const ramRatio = usedRamMb / BASE_SYSTEM_METRICS.totalRamMb;
  const swapUsedMb = ramRatio > 0.7 ? Math.round(184 + (ramRatio - 0.7) * 1400) : 142;

  return {
    ...BASE_SYSTEM_METRICS,
    funnelBaseUrl: baseUrl,
    usedRamMb,
    swapUsedMb,
    cpuPercent: Number((prevCpu ?? Math.max(4.5, 4.2 + appsCpu)).toFixed(1)),
  };
}

export default function App() {
  const [serverConfig, setServerConfig] = useState<ServerConfig>(() => loadServerConfig());
  const [activeSection, setActiveSection] = useState<SidebarSection>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [apps, setApps] = useState<PaasApp[]>(() =>
    serverConfig.mode === 'mock' ? INITIAL_MOCK_APPS : []
  );
  const [deployments, setDeployments] = useState<DeploymentRecord[]>(() =>
    serverConfig.mode === 'mock' ? INITIAL_DEPLOYMENTS : []
  );
  const [logsByApp, setLogsByApp] = useState<Record<string, LogEntry[]>>(() =>
    serverConfig.mode === 'mock' ? INITIAL_MOCK_LOGS : {}
  );

  const initialSystem = useMemo(
    () =>
      computeSystemFromApps(
        serverConfig.mode === 'mock' ? INITIAL_MOCK_APPS : [],
        serverConfig.serverBaseUrl
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [system, setSystem] = useState<SystemMetrics>(initialSystem);
  const [history, setHistory] = useState<MetricPoint[]>(() =>
    createInitialHistory(initialSystem.usedRamMb, initialSystem.cpuPercent)
  );

  const [filterTab, setFilterTab] = useState<AppFilterTab>('all');
  const [busyAppIds, setBusyAppIds] = useState<Record<string, boolean>>({});
  const [liveError, setLiveError] = useState<string | null>(null);

  const [deployModalOpen, setDeployModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [inspectorState, setInspectorState] = useState<{
    appId: string;
    tab: 'logs' | 'routing' | 'env';
  } | null>(null);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const pushToast = useCallback(
    (title: string, description?: string, tone: ToastMessage['tone'] = 'info') => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, title, description, tone }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3200);
    },
    []
  );

  const handleCopyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        pushToast(`Copied ${label}`, text, 'success');
      } catch {
        pushToast(`Unable to copy ${label}`, 'Clipboard permission denied', 'warning');
      }
    },
    [pushToast]
  );

  const appendLog = useCallback((appId: string, entry: LogEntry) => {
    setLogsByApp((prev) => {
      const existing = prev[appId] ?? [];
      return {
        ...prev,
        [appId]: [...existing.slice(-199), entry],
      };
    });
  }, []);

  const clearLogs = useCallback((appId: string) => {
    setLogsByApp((prev) => ({
      ...prev,
      [appId]: [],
    }));
  }, []);

  // Live Server polling when in Live Mode
  const refreshLiveState = useCallback(async (cfg: ServerConfig) => {
    if (cfg.mode !== 'live') return;
    try {
      const [sysData, appsData] = await Promise.all([
        paasApi.getSystem(cfg),
        paasApi.getApps(cfg),
      ]);
      setSystem(sysData);
      setApps(appsData);
      setDeployments(
        [...appsData]
          .sort(
            (a, b) =>
              new Date(b.lastDeployedAt).getTime() - new Date(a.lastDeployedAt).getTime()
          )
          .map((app) => ({
            id: `dep-${app.id}`,
            appId: app.id,
            appName: app.name,
            runtime: app.runtime,
            sourceType: app.sourceType,
            sourceSummary: app.sourceRef,
            artifactRef: app.sourceType === 'zip' ? 'zip-bundle' : 'git',
            durationSec: 0,
            status: app.status === 'Crashed' ? 'Failed' : 'Succeeded',
            timestamp: new Date(app.lastDeployedAt).toLocaleString([], {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            }),
            ramLimitMb: app.ramLimitMb,
          }))
      );
      setLiveError(null);
      const nowLabel = new Date().toLocaleTimeString([], {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      setHistory((prev) => [
        ...prev.slice(-24),
        {
          timestamp: nowLabel,
          ramMb: sysData.usedRamMb,
          ramPercent: Number(((sysData.usedRamMb / sysData.totalRamMb) * 100).toFixed(1)),
          cpuPercent: sysData.cpuPercent,
        },
      ]);
    } catch (err) {
      setLiveError(
        err instanceof Error ? err.message : 'Unable to reach Live Server /_paas endpoints'
      );
    }
  }, []);

  // Mock Mode real-time telemetry tick + Live Mode polling
  useEffect(() => {
    if (serverConfig.mode === 'live') {
      refreshLiveState(serverConfig);
      const interval = setInterval(() => refreshLiveState(serverConfig), 4000);
      return () => clearInterval(interval);
    }

    setLiveError(null);
    const interval = setInterval(() => {
      setApps((prevApps) => {
        const nextApps = prevApps.map((app) => {
          if (app.status !== 'Running') return app;
          const deltaRam = Math.round((Math.random() - 0.48) * 10);
          const nextRam = Math.max(
            24,
            Math.min(app.ramLimitMb - 12, app.ramUsedMb + deltaRam)
          );
          const nextCpu = Number(
            Math.max(0.6, Math.min(48, app.cpuPercent + (Math.random() - 0.5) * 2.4)).toFixed(1)
          );
          return {
            ...app,
            ramUsedMb: nextRam,
            cpuPercent: nextCpu,
            uptimeSeconds: app.uptimeSeconds + 3,
          };
        });

        const nextSys = computeSystemFromApps(nextApps, serverConfig.serverBaseUrl);
        setSystem(nextSys);
        const nowLabel = new Date().toLocaleTimeString([], {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        setHistory((prevHist) => [
          ...prevHist.slice(-24),
          {
            timestamp: nowLabel,
            ramMb: nextSys.usedRamMb,
            ramPercent: Number(((nextSys.usedRamMb / nextSys.totalRamMb) * 100).toFixed(1)),
            cpuPercent: nextSys.cpuPercent,
          },
        ]);
        return nextApps;
      });
    }, 2500);

    return () => clearInterval(interval);
  }, [serverConfig, refreshLiveState]);

  const handleSaveServerConfig = async (next: ServerConfig) => {
    saveServerConfig(next);
    setServerConfig(next);

    if (next.mode === 'mock') {
      setApps(INITIAL_MOCK_APPS);
      setDeployments(INITIAL_DEPLOYMENTS);
      setLogsByApp(INITIAL_MOCK_LOGS);
      const restored = computeSystemFromApps(INITIAL_MOCK_APPS, next.serverBaseUrl);
      setSystem(restored);
      setHistory(createInitialHistory(restored.usedRamMb, restored.cpuPercent));
      setLiveError(null);
      pushToast('Switched to Mock Mode', 'Using local 4-app Lubuntu simulation', 'info');
    } else {
      setApps([]);
      setDeployments([]);
      setLogsByApp({});
      setSystem((prev) => ({ ...prev, funnelBaseUrl: next.serverBaseUrl }));
      await refreshLiveState(next);
      pushToast('Live Server configured', next.serverBaseUrl, 'success');
    }
  };

  const handleAppAction = async (appId: string, action: AppAction) => {
    setBusyAppIds((prev) => ({ ...prev, [appId]: true }));
    try {
      if (serverConfig.mode === 'live') {
        const updated = await paasApi.runAppAction(serverConfig, appId, action);
        setApps((prev) => prev.map((a) => (a.id === appId ? updated : a)));
        pushToast(`${updated.name}: ${action} completed`, undefined, 'success');
        return;
      }

      await new Promise((r) => setTimeout(r, 320));
      setApps((prev) => {
        const next = prev.map((app) => {
          if (app.id !== appId) return app;
          if (action === 'stop') {
            return { ...app, status: 'Stopped' as const, ramUsedMb: 0, cpuPercent: 0, uptimeSeconds: 0 };
          }
          const baselineRam =
            app.runtime === 'React Static'
              ? 88
              : Math.min(app.ramLimitMb - 40, Math.round(app.ramLimitMb * 0.56));
          return {
            ...app,
            status: 'Running' as const,
            ramUsedMb: app.ramUsedMb > 0 ? app.ramUsedMb : baselineRam,
            cpuPercent: app.runtime === 'React Static' ? 1.5 : 8.2,
            uptimeSeconds: action === 'restart' ? 1 : Math.max(1, app.uptimeSeconds),
          };
        });
        setSystem(computeSystemFromApps(next, serverConfig.serverBaseUrl));
        return next;
      });

      const target = apps.find((a) => a.id === appId);
      const nowTime = new Date().toLocaleTimeString([], { hour12: false });
      appendLog(appId, {
        id: `act-${Date.now()}`,
        timestamp: nowTime,
        stream: 'system',
        message:
          action === 'stop'
            ? 'Service stopped via EdgeDeck control plane (RSS reclaimed).'
            : action === 'restart'
            ? 'Service restarted gracefully · Caddy upstream health OK.'
            : 'Service started · cgroup memory limit enforced.',
      });
      pushToast(
        `${target?.name ?? 'Service'} ${action === 'stop' ? 'stopped' : action === 'restart' ? 'restarted' : 'started'}`,
        undefined,
        'success'
      );
    } catch (err) {
      pushToast(
        `Action "${action}" failed`,
        err instanceof Error ? err.message : undefined,
        'error'
      );
    } finally {
      setBusyAppIds((prev) => ({ ...prev, [appId]: false }));
    }
  };

  const handleDeleteApp = async (appId: string) => {
    const target = apps.find((a) => a.id === appId);
    try {
      if (serverConfig.mode === 'live') {
        await paasApi.deleteApp(serverConfig, appId);
      }
      setApps((prev) => {
        const next = prev.filter((a) => a.id !== appId);
        setSystem(computeSystemFromApps(next, serverConfig.serverBaseUrl));
        return next;
      });
      if (inspectorState?.appId === appId) {
        setInspectorState(null);
      }
      pushToast(`Removed ${target?.name ?? 'application'}`, 'Caddy route & systemd unit cleaned up', 'info');
    } catch (err) {
      pushToast(
        'Delete failed',
        err instanceof Error ? err.message : undefined,
        'error'
      );
    }
  };

  const handleDeployApp = async (payload: DeployAppPayload) => {
    if (serverConfig.mode === 'live') {
      const created = await paasApi.deployApp(serverConfig, payload);
      setApps((prev) => [created, ...prev]);
      pushToast(`Deployed ${created.name}`, created.routePath, 'success');
      return;
    }

    const usedPorts = new Set(apps.map((a) => a.internalPort));
    let nextPort = 4001;
    while (usedPorts.has(nextPort)) nextPort++;

    const initialRam =
      payload.runtime === 'React Static'
        ? Math.min(payload.ramLimitMb, 64)
        : Math.min(payload.ramLimitMb - 24, Math.round(payload.ramLimitMb * 0.48));

    const newApp: PaasApp = {
      id: `app-${Date.now()}`,
      name: payload.name,
      description:
        payload.sourceType === 'zip'
          ? `Deployed from ${payload.bundleName}`
          : `Deployed from ${payload.repoUrl}`,
      runtime: payload.runtime,
      category: payload.websockets
        ? 'websocket'
        : payload.runtime === 'React Static'
        ? 'frontend'
        : 'backend',
      status: 'Running',
      routePath: payload.routePath,
      internalPort: nextPort,
      ramUsedMb: initialRam,
      ramLimitMb: payload.ramLimitMb,
      cpuPercent: payload.runtime === 'React Static' ? 1.4 : 6.8,
      uptimeSeconds: 2,
      websockets: payload.websockets,
      startCommand:
        payload.startCommand ||
        (payload.runtime === 'Python'
          ? `uvicorn main:app --host 127.0.0.1 --port ${nextPort}`
          : payload.runtime === 'React Static'
          ? `caddy file-server --root /srv/apps/${payload.name}/dist --listen :${nextPort}`
          : `node dist/server.js --port ${nextPort}`),
      sourceType: payload.sourceType,
      sourceRef:
        payload.sourceType === 'zip'
          ? payload.bundleName || `${payload.name}.zip`
          : `${payload.repoUrl} (${payload.branch || 'main'})`,
      lastDeployedAt: new Date().toISOString(),
      env: payload.env.length > 0 ? payload.env : [{ key: 'PORT', value: String(nextPort) }],
    };

    setApps((prev) => {
      const next = [newApp, ...prev];
      setSystem(computeSystemFromApps(next, serverConfig.serverBaseUrl));
      return next;
    });

    setDeployments((prev) => [
      {
        id: `dep-${Date.now()}`,
        appId: newApp.id,
        appName: newApp.name,
        runtime: newApp.runtime,
        sourceType: newApp.sourceType,
        sourceSummary: newApp.sourceRef,
        artifactRef: payload.sourceType === 'zip' ? 'zip-bundle' : 'HEAD',
        durationSec: 6,
        status: 'Succeeded',
        timestamp: 'Just now',
        ramLimitMb: newApp.ramLimitMb,
      },
      ...prev,
    ]);

    const nowTime = new Date().toLocaleTimeString([], { hour12: false });
    setLogsByApp((prev) => ({
      ...prev,
      [newApp.id]: [
        {
          id: `init-1-${newApp.id}`,
          timestamp: nowTime,
          stream: 'system',
          message: `Mounted cgroup memory.max=${newApp.ramLimitMb}M on internal port :${nextPort}`,
        },
        {
          id: `init-2-${newApp.id}`,
          timestamp: nowTime,
          stream: 'system',
          message: `Caddy bound ${serverConfig.serverBaseUrl}${newApp.routePath} -> 127.0.0.1:${nextPort}`,
        },
        {
          id: `init-3-${newApp.id}`,
          timestamp: nowTime,
          stream: 'stdout',
          message: `[${newApp.name}] Service ready and accepting traffic.`,
        },
      ],
    }));

    pushToast(`${newApp.name} is live`, `${serverConfig.serverBaseUrl}${newApp.routePath}`, 'success');
  };

  const handleSaveEnvAndLimits = async (
    appId: string,
    env: EnvVar[],
    ramLimitMb: number
  ) => {
    if (serverConfig.mode === 'live') {
      const updated = await paasApi.updateEnvAndLimits(serverConfig, appId, { env, ramLimitMb });
      setApps((prev) => prev.map((a) => (a.id === appId ? updated : a)));
      pushToast(`Updated ${updated.name} configuration`, `RAM cap: ${ramLimitMb} MB`, 'success');
      return;
    }

    setApps((prev) =>
      prev.map((app) =>
        app.id === appId
          ? {
              ...app,
              env,
              ramLimitMb,
              ramUsedMb: app.status === 'Running' ? Math.min(app.ramUsedMb, ramLimitMb) : 0,
            }
          : app
      )
    );
    appendLog(appId, {
      id: `env-${Date.now()}`,
      timestamp: new Date().toLocaleTimeString([], { hour12: false }),
      stream: 'system',
      message: `Updated ${env.length} environment variables and set cgroup memory cap to ${ramLimitMb} MB.`,
    });
    pushToast('Configuration saved', `Memory cap set to ${ramLimitMb} MB`, 'success');
  };

  const handleInspectHeaviestApp = () => {
    const heaviest = [...apps].sort((a, b) => b.ramUsedMb - a.ramUsedMb)[0];
    if (heaviest) {
      setInspectorState({ appId: heaviest.id, tab: 'env' });
    }
  };

  const inspectedApp = inspectorState
    ? apps.find((a) => a.id === inspectorState.appId) ?? null
    : null;

  const funnelUrl = system.funnelBaseUrl || serverConfig.serverBaseUrl;

  const SidebarContent = (
    <div className="flex flex-col h-full bg-[#09090B] border-r border-[#27272A]">
      {/* Brand Wordmark */}
      <div className="h-16 px-5 flex items-center justify-between border-b border-[#27272A]">
        <div className="flex items-center gap-2.5">
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
            className="text-emerald-400 shrink-0"
          >
            <rect x="3" y="4" width="18" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.75" />
            <rect x="3" y="14" width="18" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.75" />
            <circle cx="7" cy="7" r="1" fill="currentColor" />
            <circle cx="7" cy="17" r="1" fill="currentColor" />
          </svg>
          <span className="text-sm font-semibold tracking-tight text-zinc-100 whitespace-nowrap">
            EdgeDeck
          </span>
        </div>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          className="lg:hidden p-1 text-zinc-400 hover:text-zinc-100"
          aria-label="Close navigation"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Navigation Links */}
      <nav aria-label="Primary sidebar" className="flex-1 p-3 space-y-1">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = item.id !== 'settings' && activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                if (item.id === 'settings') {
                  setSettingsModalOpen(true);
                } else {
                  setActiveSection(item.id);
                }
                setMobileNavOpen(false);
              }}
              className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                isActive
                  ? 'bg-[#111114] text-zinc-100 border border-[#27272A]'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#111114]/60 border border-transparent'
              }`}
            >
              <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-emerald-400' : 'text-zinc-500'}`} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Node Summary Footer */}
      <div className="p-4 border-t border-[#27272A] space-y-1.5 text-xs">
        <div className="font-medium text-zinc-200 truncate">{system.hostname}</div>
        <div className="text-[11px] text-zinc-500 font-mono truncate">
          {system.os} · {system.totalRamMb} MB RAM
        </div>
        {system.battery && (
          <div className="text-[11px] text-zinc-500 font-mono truncate">
            Battery: {system.battery.percent}% ({system.battery.status})
          </div>
        )}
        <div className="text-[11px] text-zinc-500 truncate">
          {system.caddyVersion} · {system.tailscaleVersion}
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#09090B] text-zinc-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-60 shrink-0 sticky top-0 h-screen">
        {SidebarContent}
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex bg-black/70 backdrop-blur-xs">
          <div className="w-64 h-full">{SidebarContent}</div>
          <div className="flex-1" onClick={() => setMobileNavOpen(false)} />
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 h-16 px-4 sm:px-6 bg-[#09090B]/90 backdrop-blur-md border-b border-[#27272A] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-2 -ml-2 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
            >
              <Menu className="w-4 h-4" />
            </button>

            <div className="flex items-center gap-2 text-xs whitespace-nowrap shrink-0">
              <span className="hidden sm:inline text-zinc-500">LubuntuCloud</span>
              <span className="hidden sm:inline text-zinc-600">/</span>
              <span className="font-semibold text-zinc-100">{VIEW_LABELS[activeSection]}</span>
            </div>

            {/* Live Tailscale Funnel Base URL Copy Control */}
            <button
              type="button"
              onClick={() => handleCopyText(funnelUrl, 'Tailscale Funnel URL')}
              title="Copy Tailscale Funnel base URL"
              className="hidden md:inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#111114] border border-[#27272A] hover:border-zinc-700 text-xs font-mono text-zinc-300 transition-colors max-w-xs truncate"
            >
              <span className="truncate">{funnelUrl}</span>
              <Copy className="w-3 h-3 text-zinc-500 shrink-0" />
            </button>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {/* Mock / Live Server Connection Control */}
            <button
              type="button"
              onClick={() => setSettingsModalOpen(true)}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#111114] border border-[#27272A] hover:border-zinc-700 text-xs font-medium transition-colors whitespace-nowrap shrink-0"
            >
              {serverConfig.mode === 'live' ? (
                <>
                  <Server className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-300">Live Server</span>
                </>
              ) : (
                <>
                  <Radio className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-zinc-300">Mock Mode</span>
                </>
              )}
            </button>

            {/* Primary CTA */}
            <button
              type="button"
              onClick={() => setDeployModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              Deploy App
            </button>
          </div>
        </header>

        {/* Live Mode Connection Error Advisory (if unreachable) */}
        {liveError && serverConfig.mode === 'live' && (
          <div className="mx-4 sm:mx-6 mt-4 rounded-xl bg-rose-500/10 border border-rose-500/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-200">
            <span>
              Live Server unreachable at <span className="font-mono">{serverConfig.serverBaseUrl}</span>: {liveError}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSettingsModalOpen(true)}
                className="px-2.5 py-1 rounded-md border border-rose-500/40 hover:bg-rose-500/20 font-medium"
              >
                Configure URL
              </button>
              <button
                type="button"
                onClick={() =>
                  handleSaveServerConfig({ ...serverConfig, mode: 'mock' })
                }
                className="px-2.5 py-1 rounded-md bg-zinc-100 text-zinc-950 font-semibold hover:bg-white"
              >
                Fallback to Mock Mode
              </button>
            </div>
          </div>
        )}

        {/* Main Viewport */}
        <main className="flex-1 p-4 sm:p-6 max-w-[1400px] w-full mx-auto space-y-6">
          {(activeSection === 'overview' || activeSection === 'health') && (
            <RamGuardianHeader
              system={system}
              apps={apps}
              history={history}
              onInspectHeaviestApp={handleInspectHeaviestApp}
            />
          )}

          {activeSection === 'overview' && (
            <AppsSection
              apps={apps}
              funnelBaseUrl={funnelUrl}
              filterTab={filterTab}
              onFilterTabChange={setFilterTab}
              onInspectApp={(appId, tab = 'logs') => setInspectorState({ appId, tab })}
              onAppAction={handleAppAction}
              onDeleteApp={handleDeleteApp}
              onCopyText={handleCopyText}
              onOpenDeploy={() => setDeployModalOpen(true)}
              busyAppIds={busyAppIds}
            />
          )}

          {activeSection === 'deployments' && (
            <DeploymentsView
              deployments={deployments}
              onRedeploy={(appId) => handleAppAction(appId, 'restart')}
              onInspectApp={(appId) => setInspectorState({ appId, tab: 'logs' })}
            />
          )}

          {activeSection === 'routes' && (
            <RoutesView
              apps={apps}
              funnelBaseUrl={funnelUrl}
              onCopyText={handleCopyText}
              onInspectApp={(appId) => setInspectorState({ appId, tab: 'routing' })}
            />
          )}

          {activeSection === 'files' && (
            <FilesView serverConfig={serverConfig} onNotify={pushToast} />
          )}

          {activeSection === 'health' && (
            <SystemHealthView
              system={system}
              apps={apps}
              history={history}
              onInspectApp={(appId) => setInspectorState({ appId, tab: 'env' })}
            />
          )}
        </main>
      </div>

      {/* Overlays */}
      <DeployModal
        isOpen={deployModalOpen}
        onClose={() => setDeployModalOpen(false)}
        funnelBaseUrl={funnelUrl}
        currentUsedRamMb={system.usedRamMb}
        totalRamMb={system.totalRamMb}
        mode={serverConfig.mode}
        onDeployComplete={handleDeployApp}
      />

      <AppInspectorDrawer
        app={inspectedApp}
        initialTab={inspectorState?.tab ?? 'logs'}
        funnelBaseUrl={funnelUrl}
        serverConfig={serverConfig}
        logs={inspectedApp ? logsByApp[inspectedApp.id] ?? [] : []}
        onAppendLog={appendLog}
        onClearLogs={clearLogs}
        onClose={() => setInspectorState(null)}
        onAppAction={handleAppAction}
        onSaveEnvAndLimits={handleSaveEnvAndLimits}
        onCopyText={handleCopyText}
      />

      <SettingsModal
        isOpen={settingsModalOpen}
        config={serverConfig}
        onClose={() => setSettingsModalOpen(false)}
        onSaveConfig={handleSaveServerConfig}
      />

      <ToastContainer
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </div>
  );
}
