import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { MetricPoint, PaasApp, SystemMetrics } from '../types/paas';

interface SystemHealthViewProps {
  system: SystemMetrics;
  apps: PaasApp[];
  history: MetricPoint[];
  onInspectApp: (appId: string) => void;
}

export function SystemHealthView({
  system,
  apps,
  history,
  onInspectApp,
}: SystemHealthViewProps) {
  const allocatedBudgetMb = apps.reduce((acc, app) => acc + app.ramLimitMb, 0);
  const runningApps = apps.filter((a) => a.status === 'Running');

  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-base font-semibold text-zinc-100">System Health &amp; Node Specs</h2>
        <p className="text-xs text-zinc-400 mt-0.5">
          Hardware limits, kernel memory budgets, and per-service cgroup allocation on {system.hostname}.
        </p>
      </div>

      {/* Host Metadata Strip */}
      <div className="rounded-xl bg-[#111114] border border-[#27272A] grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-[#27272A]">
        <div className="p-4">
          <span className="text-xs text-zinc-500">Operating System</span>
          <p className="text-sm font-medium text-zinc-100 mt-1">{system.os}</p>
          <p className="text-xs text-zinc-500 mt-0.5 font-mono">{system.arch}</p>
        </div>
        <div className="p-4">
          <span className="text-xs text-zinc-500">Ingress Stack</span>
          <p className="text-sm font-medium text-zinc-100 mt-1">{system.caddyVersion}</p>
          <p className="text-xs text-zinc-500 mt-0.5 font-mono">{system.tailscaleVersion}</p>
        </div>
        <div className="p-4">
          <span className="text-xs text-zinc-500">Load Average (1m / 5m / 15m)</span>
          <p className="text-sm font-medium text-zinc-100 mt-1 font-mono tabular-nums">
            {system.loadAvg.map((v) => v.toFixed(2)).join('  ·  ')}
          </p>
          <p className="text-xs text-zinc-500 mt-0.5">{system.arch}</p>
        </div>
        <div className="p-4">
          <span className="text-xs text-zinc-500">Committed RAM Caps</span>
          <p className="text-sm font-medium text-zinc-100 mt-1 font-mono tabular-nums">
            {allocatedBudgetMb.toLocaleString('en-US')} MB / {system.totalRamMb.toLocaleString('en-US')} MB
          </p>
          <p className="text-xs text-zinc-500 mt-0.5">
            {allocatedBudgetMb > system.totalRamMb * 0.85
              ? 'High overcommit ratio'
              : 'Safe cgroup commitment'}
          </p>
        </div>
        <div className="p-4 col-span-2 lg:col-span-1">
          <span className="text-xs text-zinc-500">Battery &amp; Power</span>
          {system.battery ? (
            <>
              <p
                className={`text-sm font-medium mt-1 font-mono tabular-nums ${
                  system.battery.isCharging
                    ? 'text-emerald-300'
                    : system.battery.percent <= 20
                    ? 'text-rose-400'
                    : 'text-zinc-100'
                }`}
              >
                {system.battery.percent}% · {system.battery.status}
              </p>
              <p className="text-xs text-zinc-500 mt-0.5 font-mono">
                {[
                  system.battery.powerSource || 'Battery',
                  system.battery.estimatedHours ? `~${system.battery.estimatedHours}h left` : null,
                  system.battery.temperatureC !== undefined ? `${system.battery.temperatureC}°C` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-zinc-100 mt-1">AC Power</p>
              <p className="text-xs text-zinc-500 mt-0.5">No battery sensor</p>
            </>
          )}
        </div>
      </div>

      {/* Expanded RAM & CPU Telemetry Chart */}
      <div className="rounded-xl bg-[#111114] border border-[#27272A] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">Host Resource Timeline</h3>
            <p className="text-xs text-zinc-500">Live 2.5s sampling window across RAM &amp; CPU</p>
          </div>
          <div className="flex items-center gap-4 text-xs font-mono text-zinc-400">
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-0.5 bg-emerald-400 inline-block" />
              RAM Utilization (%)
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-0.5 bg-sky-400 inline-block" />
              CPU Utilization (%)
            </span>
          </div>
        </div>

        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={history} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
              <defs>
                <linearGradient id="healthRamGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#10b981" stopOpacity={0.25} />
                  <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                </linearGradient>
                <linearGradient id="healthCpuGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#38bdf8" stopOpacity={0.2} />
                  <stop offset="95%" stopColor="#38bdf8" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#27272A" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="timestamp"
                stroke="#52525b"
                tick={{ fill: '#71717a', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                minTickGap={24}
              />
              <YAxis
                domain={[0, 100]}
                stroke="#52525b"
                tick={{ fill: '#71717a', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                unit="%"
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#111114',
                  borderColor: '#27272A',
                  borderRadius: '8px',
                  fontSize: '12px',
                  fontFamily: 'JetBrains Mono, monospace',
                }}
              />
              <Area
                type="monotone"
                dataKey="ramPercent"
                name="RAM %"
                stroke="#10b981"
                strokeWidth={2}
                fill="url(#healthRamGrad)"
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="cpuPercent"
                name="CPU %"
                stroke="#38bdf8"
                strokeWidth={1.75}
                fill="url(#healthCpuGrad)"
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Per-Process RAM Breakdown */}
      <div className="rounded-xl bg-[#111114] border border-[#27272A] p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-zinc-100">Active Memory Consumers</h3>
          <span className="text-xs font-mono text-zinc-500 tabular-nums">
            {runningApps.length} active processes + OS kernel
          </span>
        </div>

        <div className="divide-y divide-[#27272A]">
          <div className="py-3 flex items-center justify-between text-xs">
            <div>
              <span className="font-medium text-zinc-200">Lubuntu Kernel + Caddy + Tailscaled</span>
              <span className="ml-2 text-zinc-500">System baseline</span>
            </div>
            <span className="font-mono tabular-nums text-zinc-300">{system.osBaseRamMb} MB</span>
          </div>

          {[...apps]
            .sort((a, b) => b.ramUsedMb - a.ramUsedMb)
            .map((app) => {
              const sharePct = Math.round((app.ramUsedMb / system.totalRamMb) * 100);
              return (
                <div
                  key={app.id}
                  className="py-3 flex items-center justify-between gap-4 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onInspectApp(app.id)}
                        className="font-medium text-zinc-200 hover:text-emerald-400 transition-colors"
                      >
                        {app.name}
                      </button>
                      <span className="text-zinc-500">
                        {app.runtime} · {app.status}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full max-w-md rounded-full bg-zinc-900 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-emerald-500/80 transition-all duration-300"
                        style={{ width: `${Math.min(100, (app.ramUsedMb / app.ramLimitMb) * 100)}%` }}
                      />
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <span className="text-zinc-200">{app.ramUsedMb} MB</span>
                    <span className="text-zinc-500"> / {app.ramLimitMb} MB ({sharePct}%)</span>
                  </div>
                </div>
              );
            })}
        </div>
      </div>
    </section>
  );
}
