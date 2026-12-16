import { CheckCircle2, Clock, FileArchive, GitBranch, RotateCw, XCircle } from 'lucide-react';
import { DeploymentRecord } from '../types/paas';

interface DeploymentsViewProps {
  deployments: DeploymentRecord[];
  onRedeploy: (appId: string) => void;
  onInspectApp: (appId: string) => void;
}

export function DeploymentsView({
  deployments,
  onRedeploy,
  onInspectApp,
}: DeploymentsViewProps) {
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">Deployment History</h2>
          <p className="text-xs text-zinc-400 mt-0.5">
            Recent bundle uploads, Git pulls, cgroup bindings, and Caddy reloads.
          </p>
        </div>
      </div>

      <div className="rounded-xl bg-[#111114] border border-[#27272A] overflow-x-auto">
        {deployments.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-zinc-200">No deployments yet</p>
            <p className="text-xs text-zinc-500 mt-1">
              Click <span className="text-zinc-300 font-medium">Deploy App</span> to upload a .zip bundle or clone a Git repository onto your node.
            </p>
          </div>
        ) : (
        <table className="w-full text-left border-collapse min-w-[740px]">
          <thead>
            <tr className="border-b border-[#27272A] text-[11px] font-medium text-zinc-500">
              <th className="py-3 px-4">Application</th>
              <th className="py-3 px-4">Source</th>
              <th className="py-3 px-4">Artifact</th>
              <th className="py-3 px-4 text-right">RAM Cap</th>
              <th className="py-3 px-4 text-right">Duration</th>
              <th className="py-3 px-4">Status</th>
              <th className="py-3 px-4 text-right">Timestamp</th>
              <th className="py-3 px-4 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#27272A] text-xs">
            {deployments.map((dep) => (
              <tr key={dep.id} className="hover:bg-zinc-900/40 transition-colors">
                <td className="py-3 px-4">
                  <button
                    type="button"
                    onClick={() => onInspectApp(dep.appId)}
                    className="font-medium text-zinc-100 hover:text-emerald-400 transition-colors text-left"
                  >
                    {dep.appName}
                  </button>
                  <div className="text-[11px] text-zinc-500">{dep.runtime}</div>
                </td>
                <td className="py-3 px-4 text-zinc-300">
                  <span className="inline-flex items-center gap-1.5">
                    {dep.sourceType === 'git' ? (
                      <GitBranch className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    ) : (
                      <FileArchive className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    )}
                    <span className="truncate max-w-[210px]">{dep.sourceSummary}</span>
                  </span>
                </td>
                <td className="py-3 px-4 font-mono text-zinc-400">{dep.artifactRef}</td>
                <td className="py-3 px-4 text-right font-mono tabular-nums text-zinc-300">
                  {dep.ramLimitMb} MB
                </td>
                <td className="py-3 px-4 text-right font-mono tabular-nums text-zinc-400">
                  {dep.durationSec}s
                </td>
                <td className="py-3 px-4">
                  {dep.status === 'Succeeded' ? (
                    <span className="inline-flex items-center gap-1.5 text-emerald-400 font-medium">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Succeeded
                    </span>
                  ) : dep.status === 'Failed' ? (
                    <span className="inline-flex items-center gap-1.5 text-rose-400 font-medium">
                      <XCircle className="w-3.5 h-3.5" />
                      Failed
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-amber-400 font-medium">
                      <Clock className="w-3.5 h-3.5" />
                      Building
                    </span>
                  )}
                </td>
                <td className="py-3 px-4 text-right font-mono tabular-nums text-zinc-500">
                  {dep.timestamp}
                </td>
                <td className="py-3 px-4 text-right">
                  <button
                    type="button"
                    onClick={() => onRedeploy(dep.appId)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#27272A] text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors"
                  >
                    <RotateCw className="w-3 h-3" />
                    Redeploy
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </div>
    </section>
  );
}
