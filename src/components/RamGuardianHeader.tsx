import {
  AlertTriangle,
  Battery,
  BatteryCharging,
  BatteryWarning,
  Cpu,
  HardDrive,
  Layers,
  MemoryStick,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  YAxis,
} from 'recharts';
import { MetricPoint, PaasApp, SystemMetrics } from '../types/paas';

interface RamGuardianHeaderProps {
  system: SystemMetrics;
  apps: PaasApp[];
  history: MetricPoint[];
  onInspectHeaviestApp: () => void;
}

export function RamGuardianHeader({
  system,
  apps,
  history,
  onInspectHeaviestApp,
}: RamGuardianHeaderProps) {
  const ramPercent = Math.min(100, Math.round((system.usedRamMb / system.totalRamMb) * 100));
  const freeRamMb = Math.max(0, system.totalRamMb - system.usedRamMb);
  const runningCount = apps.filter((a) => a.status === 'Running').length;

  const pressureState: 'nominal' | 'elevated' | 'critical' =
    ramPercent >= 85 ? 'critical' : ramPercent >= 70 ? 'elevated' : 'nominal';

  const barColorClass =
    pressureState === 'critical'
      ? 'bg-rose-500'
      : pressureState === 'elevated'
      ? 'bg-amber-500'
      : 'bg-emerald-500';

  const statusTextClass =
    pressureState === 'critical'
      ? 'text-rose-400'
      : pressureState === 'elevated'
      ? 'text-amber-400'
      : 'text-emerald-400';

  const statusLabel =
    pressureState === 'critical'
      ? 'Critical Pressure'
      : pressureState === 'elevated'
      ? 'Elevated Usage'
      : 'Nominal Headroom';

  const chartStroke =
    pressureState === 'critical'
      ? '#f43f5e'
      : pressureState === 'elevated'
      ? '#f59e0b'
      : '#10b981';

  return (
    <section
      aria-label="4 GB RAM Guardian Telemetry"
      className="rounded-xl bg-[#111114] border border-[#27272A] overflow-hidden"
    >
      {/* Warning Banner when memory pressure >= 70% */}
      {pressureState !== 'nominal' && (
        <div
          role="status"
          className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 border-b border-[#27272A] text-xs ${
            pressureState === 'critical'
              ? 'bg-rose-500/10 text-rose-200'
              : 'bg-amber-500/10 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertTriangle
              className={`w-4 h-4 shrink-0 ${
                pressureState === 'critical' ? 'text-rose-400' : 'text-amber-400'
              }`}
            />
            <span className="font-medium">
              {pressureState === 'critical'
                ? `4 GB RAM Guardian Alert: ${ramPercent}% allocated (${freeRamMb} MB free). Kernel OOM killer risk.`
                : `Memory Headroom Advisory: ${ramPercent}% used (${freeRamMb} MB free before swap escalation).`}
            </span>
          </div>
          <button
            type="button"
            onClick={onInspectHeaviestApp}
            className="text-xs font-medium underline underline-offset-4 hover:text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-400 rounded"
          >
            Inspect heaviest service
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 divide-y xl:divide-y-0 xl:divide-x divide-[#27272A]">
        {/* Primary 4 GB Memory Pressure Block */}
        <div className="xl:col-span-5 p-5 flex flex-col justify-between gap-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <MemoryStick className="w-3.5 h-3.5 text-zinc-400" />
                <span>4 GB RAM Guardian</span>
                <span aria-hidden="true">·</span>
                <span className={`font-medium ${statusTextClass}`}>{statusLabel}</span>
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="text-2xl font-semibold tracking-tight text-zinc-100 font-mono tabular-nums">
                  {system.usedRamMb.toLocaleString('en-US')} MB
                </span>
                <span className="text-xs text-zinc-500 font-mono tabular-nums">
                  / {system.totalRamMb.toLocaleString('en-US')} MB ({ramPercent}%)
                </span>
              </div>
            </div>
            <div className="text-right">
              <span className="text-xs text-zinc-500 block">Headroom</span>
              <span className="text-sm font-medium text-zinc-200 font-mono tabular-nums">
                {freeRamMb.toLocaleString('en-US')} MB free
              </span>
            </div>
          </div>

          <div className="space-y-2">
            <div className="h-2.5 w-full rounded-full bg-zinc-900 border border-[#27272A] overflow-hidden">
              <div
                className={`h-full transition-all duration-500 ease-out rounded-full ${barColorClass}`}
                style={{ width: `${ramPercent}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-zinc-500 font-mono tabular-nums">
              <span>OS + Caddy: {system.osBaseRamMb} MB</span>
              <span>Apps RSS: {Math.max(0, system.usedRamMb - system.osBaseRamMb)} MB</span>
              <span>Swap: {system.swapUsedMb} / {system.swapTotalMb} MB</span>
            </div>
          </div>
        </div>

        {/* 4 Compact Telemetry Rows */}
        <div className="xl:col-span-3 grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-1 divide-y sm:divide-y-0 sm:divide-x xl:divide-x-0 xl:divide-y divide-[#27272A]">
          <div className="px-4 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-zinc-400 min-w-0">
              <Cpu className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="truncate">CPU Load</span>
            </div>
            <div className="text-right shrink-0">
              <span className="text-sm font-semibold text-zinc-100 font-mono tabular-nums">
                {system.cpuPercent.toFixed(1)}%
              </span>
              <span className="hidden sm:inline text-[11px] text-zinc-500 font-mono ml-2">
                {system.loadAvg[0].toFixed(2)}
              </span>
            </div>
          </div>

          <div className="px-4 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-zinc-400 min-w-0">
              <HardDrive className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="truncate">Disk Free</span>
            </div>
            <div className="text-right shrink-0">
              <span className="text-sm font-semibold text-zinc-100 font-mono tabular-nums">
                {system.diskFreeGb.toFixed(1)} GB
              </span>
              <span className="hidden sm:inline text-[11px] text-zinc-500 font-mono ml-1.5">
                / {system.diskTotalGb} GB
              </span>
            </div>
          </div>

          <div className="px-4 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-zinc-400 min-w-0">
              <Layers className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="truncate">Active Apps</span>
            </div>
            <div className="text-right shrink-0">
              <span className="text-sm font-semibold text-zinc-100 font-mono tabular-nums">
                {runningCount}
              </span>
              <span className="text-[11px] text-zinc-500 font-mono ml-1">
                / {apps.length}
              </span>
            </div>
          </div>

          <div className="px-4 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs text-zinc-400 min-w-0">
              {system.battery?.isCharging ? (
                <BatteryCharging className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              ) : system.battery && system.battery.percent <= 20 ? (
                <BatteryWarning className="w-3.5 h-3.5 text-rose-400 shrink-0" />
              ) : (
                <Battery className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              )}
              <span className="truncate">Battery</span>
            </div>
            <div className="text-right shrink-0">
              {system.battery ? (
                <>
                  <span
                    className={`text-sm font-semibold font-mono tabular-nums ${
                      system.battery.isCharging
                        ? 'text-emerald-300'
                        : system.battery.percent <= 20
                        ? 'text-rose-400'
                        : 'text-zinc-100'
                    }`}
                  >
                    {system.battery.percent}%
                  </span>
                  <span className="hidden sm:inline text-[11px] text-zinc-500 font-mono ml-1.5">
                    {system.battery.estimatedHours
                      ? `${system.battery.estimatedHours}h`
                      : system.battery.status}
                  </span>
                </>
              ) : (
                <span className="text-xs font-mono text-zinc-400">AC Power</span>
              )}
            </div>
          </div>
        </div>

        {/* Real-Time Recharts Sparkline (RAM & CPU History) */}
        <div className="xl:col-span-4 p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-zinc-400 font-medium">Real-time RAM & CPU History</span>
            <div className="flex items-center gap-3 text-[11px] text-zinc-400 font-mono">
              <span className="flex items-center gap-1.5">
                <span
                  className="inline-block w-2 h-0.5 rounded-full"
                  style={{ backgroundColor: chartStroke }}
                />
                RAM %
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-2 h-0.5 rounded-full bg-sky-400" />
                CPU %
              </span>
            </div>
          </div>

          <div className="h-[88px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={history} margin={{ top: 4, right: 2, left: 2, bottom: 0 }}>
                <defs>
                  <linearGradient id="ramGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={chartStroke} stopOpacity={0.28} />
                    <stop offset="95%" stopColor={chartStroke} stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="cpuGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#38bdf8" stopOpacity={0.18} />
                    <stop offset="95%" stopColor="#38bdf8" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <YAxis domain={[0, 100]} hide />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#111114',
                    borderColor: '#27272A',
                    borderRadius: '8px',
                    fontSize: '11px',
                    fontFamily: 'JetBrains Mono, monospace',
                    padding: '6px 10px',
                  }}
                  labelStyle={{ color: '#a1a1aa', marginBottom: '2px' }}
                  formatter={(value: unknown, name: unknown) => [
                    `${value}%`,
                    name === 'ramPercent' ? 'RAM' : 'CPU',
                  ]}
                />
                <Area
                  type="monotone"
                  dataKey="ramPercent"
                  stroke={chartStroke}
                  strokeWidth={1.75}
                  fill="url(#ramGrad)"
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="cpuPercent"
                  stroke="#38bdf8"
                  strokeWidth={1.4}
                  fill="url(#cpuGrad)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </section>
  );
}
