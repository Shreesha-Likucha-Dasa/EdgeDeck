import { useState } from 'react';
import {
  Copy,
  ExternalLink,
  LayoutGrid,
  List,
  Play,
  Plus,
  RotateCw,
  Search,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { AppAction, AppFilterTab, PaasApp } from '../types/paas';
import { buildPublicUrl, formatUptime } from '../utils/formatters';

interface AppsSectionProps {
  apps: PaasApp[];
  funnelBaseUrl: string;
  filterTab: AppFilterTab;
  onFilterTabChange: (tab: AppFilterTab) => void;
  onInspectApp: (appId: string, initialTab?: 'logs' | 'routing' | 'env') => void;
  onAppAction: (appId: string, action: AppAction) => void;
  onDeleteApp: (appId: string) => void;
  onCopyText: (text: string, label: string) => void;
  onOpenDeploy: () => void;
  busyAppIds: Record<string, boolean>;
}

const FILTER_TABS: { id: AppFilterTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'backend', label: 'Backend APIs' },
  { id: 'frontend', label: 'Frontends' },
  { id: 'websocket', label: 'WebSockets' },
];

function StatusIndicator({ status }: { status: PaasApp['status'] }) {
  if (status === 'Running') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 whitespace-nowrap shrink-0">
        <span className="relative flex h-2 w-2">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
          <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
        </span>
        Running
      </span>
    );
  }
  if (status === 'Building') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 whitespace-nowrap shrink-0">
        <span className="relative flex h-2 w-2">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-60" />
          <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500" />
        </span>
        Building
      </span>
    );
  }
  if (status === 'Crashed') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-400 whitespace-nowrap shrink-0">
        <span className="inline-flex rounded-full h-2 w-2 bg-rose-500" />
        Crashed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 whitespace-nowrap shrink-0">
      <span className="inline-flex rounded-full h-2 w-2 bg-zinc-600" />
      Stopped
    </span>
  );
}

export function AppsSection({
  apps,
  funnelBaseUrl,
  filterTab,
  onFilterTabChange,
  onInspectApp,
  onAppAction,
  onDeleteApp,
  onCopyText,
  onOpenDeploy,
  busyAppIds,
}: AppsSectionProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filteredApps = apps.filter((app) => {
    const matchesTab = filterTab === 'all' || app.category === filterTab;
    const q = searchQuery.trim().toLowerCase();
    const matchesSearch =
      !q ||
      app.name.toLowerCase().includes(q) ||
      app.routePath.toLowerCase().includes(q) ||
      app.runtime.toLowerCase().includes(q) ||
      String(app.internalPort).includes(q);
    return matchesTab && matchesSearch;
  });

  const getTabCount = (tab: AppFilterTab) =>
    tab === 'all' ? apps.length : apps.filter((a) => a.category === tab).length;

  return (
    <section className="space-y-4">
      {/* Toolbar: Filter Tabs + Search + Grid/Table Switch */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Filter deployed applications"
          className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#111114] border border-[#27272A] overflow-x-auto max-w-full"
        >
          {FILTER_TABS.map((tab) => {
            const active = filterTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onFilterTabChange(tab.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-400 ${
                  active
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {tab.label}{' '}
                <span className="ml-1 text-[11px] font-mono tabular-nums text-zinc-500">
                  {getTabCount(tab.id)}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2.5">
          <div className="relative flex-1 sm:w-64">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter name, route, port..."
              className="w-full h-9 pl-8 pr-3 rounded-lg bg-[#111114] border border-[#27272A] text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-500 transition-colors"
            />
          </div>

          <div className="inline-flex items-center p-1 rounded-lg bg-[#111114] border border-[#27272A] shrink-0">
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-label="Grid view"
              className={`p-1.5 rounded-md transition-colors ${
                viewMode === 'grid' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              aria-label="Table view"
              className={`p-1.5 rounded-md transition-colors ${
                viewMode === 'table' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Empty State */}
      {filteredApps.length === 0 && (
        <div className="rounded-xl bg-[#111114] border border-[#27272A] px-6 py-12 text-center">
          <p className="text-sm font-medium text-zinc-200">No applications match your filter</p>
          <p className="text-xs text-zinc-500 mt-1">
            Adjust your filter tab or search query, or deploy a new service onto the 4 GB node.
          </p>
          <div className="mt-4 flex items-center justify-center gap-3">
            {searchQuery || filterTab !== 'all' ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  onFilterTabChange('all');
                }}
                className="px-3.5 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-zinc-300 hover:bg-zinc-900 transition-colors"
              >
                Reset filters
              </button>
            ) : null}
            <button
              type="button"
              onClick={onOpenDeploy}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              Deploy App
            </button>
          </div>
        </div>
      )}

      {/* Grid View */}
      {filteredApps.length > 0 && viewMode === 'grid' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredApps.map((app) => {
            const publicUrl = buildPublicUrl(funnelBaseUrl, app.routePath);
            const ramRatio = Math.min(100, Math.round((app.ramUsedMb / app.ramLimitMb) * 100));
            const ramBarClass =
              app.status !== 'Running'
                ? 'bg-zinc-700'
                : ramRatio >= 85
                ? 'bg-rose-500'
                : ramRatio >= 70
                ? 'bg-amber-500'
                : 'bg-emerald-500';
            const isBusy = Boolean(busyAppIds[app.id]);
            const isConfirmingDelete = confirmDeleteId === app.id;

            return (
              <article
                key={app.id}
                onClick={() => onInspectApp(app.id, 'logs')}
                className="group cursor-pointer rounded-xl bg-[#111114] border border-[#27272A] hover:border-zinc-700 transition-colors p-5 flex flex-col justify-between gap-4"
              >
                {/* Header: Title + Unboxed Metadata + Status */}
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2.5">
                      <h3 className="text-base font-semibold text-zinc-100 truncate group-hover:text-white transition-colors">
                        {app.name}
                      </h3>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
                      <span>{app.runtime}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">:{app.internalPort}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {app.status === 'Running' ? `Up ${formatUptime(app.uptimeSeconds)}` : 'Offline'}
                      </span>
                      {app.websockets && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-sky-400">WebSocket</span>
                        </>
                      )}
                    </div>
                  </div>
                  <StatusIndicator status={app.status} />
                </div>

                {/* Description */}
                <p className="text-xs text-zinc-400 line-clamp-1">{app.description}</p>

                {/* Public Endpoint + Port Mapping */}
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#09090B] border border-[#27272A]"
                >
                  <button
                    type="button"
                    onClick={() => onCopyText(publicUrl, `${app.name} endpoint`)}
                    className="flex items-center gap-2 min-w-0 text-left group/url focus-visible:outline-none"
                    title="Click to copy permanent Funnel URL"
                  >
                    <span className="text-xs font-mono text-zinc-200 truncate group-hover/url:text-emerald-400 transition-colors">
                      {publicUrl}
                    </span>
                    <Copy className="w-3 h-3 text-zinc-500 group-hover/url:text-zinc-300 shrink-0" />
                  </button>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
                      -&gt; :{app.internalPort}
                    </span>
                    <a
                      href={publicUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Open ${app.name} in new tab`}
                      className="text-zinc-500 hover:text-zinc-200 transition-colors p-0.5"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                </div>

                {/* Per-App RAM Mini-Bar */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-zinc-500">Memory Allocation</span>
                    <span className="font-mono tabular-nums text-zinc-300">
                      {app.ramUsedMb} MB{' '}
                      <span className="text-zinc-500">/ {app.ramLimitMb} MB</span>
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-zinc-900 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${ramBarClass}`}
                      style={{ width: `${app.status === 'Running' ? ramRatio : 0}%` }}
                    />
                  </div>
                </div>

                {/* Quick Action Row */}
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="pt-3 border-t border-[#27272A] flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-1.5">
                    {app.status === 'Running' ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onAppAction(app.id, 'stop')}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800/80 border border-[#27272A] transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        <Square className="w-3 h-3" />
                        Stop
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onAppAction(app.id, 'start')}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-emerald-300 hover:text-emerald-200 hover:bg-emerald-500/10 border border-[#27272A] transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        <Play className="w-3 h-3" />
                        Start
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onAppAction(app.id, 'restart')}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800/80 border border-[#27272A] transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <RotateCw className={`w-3 h-3 ${isBusy ? 'animate-spin' : ''}`} />
                      Restart
                    </button>

                    <button
                      type="button"
                      onClick={() => onInspectApp(app.id, 'logs')}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800/80 border border-[#27272A] transition-colors whitespace-nowrap shrink-0"
                    >
                      <Terminal className="w-3 h-3" />
                      Logs
                    </button>

                    <button
                      type="button"
                      onClick={() => onInspectApp(app.id, 'env')}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800/80 border border-[#27272A] transition-colors whitespace-nowrap shrink-0"
                    >
                      <SlidersHorizontal className="w-3 h-3" />
                      Env
                    </button>
                  </div>

                  {isConfirmingDelete ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          onDeleteApp(app.id);
                          setConfirmDeleteId(null);
                        }}
                        className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-rose-500/15 text-rose-300 border border-rose-500/40 hover:bg-rose-500/25 transition-colors whitespace-nowrap shrink-0"
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2 py-1.5 rounded-md text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(app.id)}
                      aria-label={`Delete ${app.name}`}
                      className="p-1.5 rounded-md text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Compact Table View */}
      {filteredApps.length > 0 && viewMode === 'table' && (
        <div className="rounded-xl bg-[#111114] border border-[#27272A] overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[820px]">
            <thead>
              <tr className="border-b border-[#27272A] text-[11px] font-medium text-zinc-500">
                <th className="py-3 px-4">Service</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Public Route &amp; Port</th>
                <th className="py-3 px-4 text-right">Memory</th>
                <th className="py-3 px-4 text-right">Uptime</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#27272A] text-xs">
              {filteredApps.map((app) => {
                const publicUrl = buildPublicUrl(funnelBaseUrl, app.routePath);
                const isBusy = Boolean(busyAppIds[app.id]);
                const isConfirmingDelete = confirmDeleteId === app.id;

                return (
                  <tr
                    key={app.id}
                    onClick={() => onInspectApp(app.id, 'logs')}
                    className="cursor-pointer hover:bg-zinc-900/50 transition-colors"
                  >
                    <td className="py-3 px-4">
                      <div className="font-medium text-zinc-100">{app.name}</div>
                      <div className="text-[11px] text-zinc-500">
                        {app.runtime}
                        {app.websockets ? ' · WebSocket' : ''}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <StatusIndicator status={app.status} />
                    </td>
                    <td className="py-3 px-4" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center gap-2 font-mono">
                        <button
                          type="button"
                          onClick={() => onCopyText(publicUrl, `${app.name} endpoint`)}
                          className="text-zinc-200 hover:text-emerald-400 transition-colors truncate max-w-[260px]"
                        >
                          {app.routePath}
                        </button>
                        <span className="text-zinc-500">-&gt; :{app.internalPort}</span>
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-zinc-300">
                      {app.ramUsedMb} / {app.ramLimitMb} MB
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-zinc-400">
                      {app.status === 'Running' ? formatUptime(app.uptimeSeconds) : 'Offline'}
                    </td>
                    <td className="py-3 px-4 text-right" onClick={(e) => e.stopPropagation()}>
                      <div className="inline-flex items-center justify-end gap-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            onAppAction(app.id, app.status === 'Running' ? 'stop' : 'start')
                          }
                          className="p-1.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                          title={app.status === 'Running' ? 'Stop' : 'Start'}
                        >
                          {app.status === 'Running' ? (
                            <Square className="w-3.5 h-3.5" />
                          ) : (
                            <Play className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onAppAction(app.id, 'restart')}
                          className="p-1.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                          title="Restart"
                        >
                          <RotateCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
                        </button>
                        <button
                          type="button"
                          onClick={() => onInspectApp(app.id, 'logs')}
                          className="p-1.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                          title="View Logs"
                        >
                          <Terminal className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onInspectApp(app.id, 'env')}
                          className="p-1.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
                          title="Env Vars"
                        >
                          <SlidersHorizontal className="w-3.5 h-3.5" />
                        </button>
                        {isConfirmingDelete ? (
                          <button
                            type="button"
                            onClick={() => {
                              onDeleteApp(app.id);
                              setConfirmDeleteId(null);
                            }}
                            className="px-2 py-1 rounded text-[11px] font-medium bg-rose-500/20 text-rose-300"
                          >
                            Confirm
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(app.id)}
                            className="p-1.5 rounded text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                            title="Delete"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
