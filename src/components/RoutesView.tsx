import { Copy, ExternalLink, Globe, ShieldCheck } from 'lucide-react';
import { PaasApp } from '../types/paas';
import { buildCaddyBlock, buildPublicUrl } from '../utils/formatters';

interface RoutesViewProps {
  apps: PaasApp[];
  funnelBaseUrl: string;
  onCopyText: (text: string, label: string) => void;
  onInspectApp: (appId: string) => void;
}

export function RoutesView({
  apps,
  funnelBaseUrl,
  onCopyText,
  onInspectApp,
}: RoutesViewProps) {
  const hostDomain = funnelBaseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const fullCaddyfile = [
    `${hostDomain} {`,
    `    encode zstd gzip`,
    '',
    ...apps.map((app) =>
      buildCaddyBlock(app)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n')
    ),
    `}`,
  ].join('\n');

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">Routes &amp; Caddy Ingress</h2>
          <p className="text-xs text-zinc-400 mt-0.5">
            Tailscale Funnel terminates public HTTPS and forwards paths to Caddy reverse proxy routes.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-emerald-400">
          <ShieldCheck className="w-4 h-4" />
          <span>TLS Managed by Tailscale Funnel</span>
        </div>
      </div>

      {/* Routes Table */}
      <div className="rounded-xl bg-[#111114] border border-[#27272A] overflow-x-auto">
        <table className="w-full text-left border-collapse min-w-[740px]">
          <thead>
            <tr className="border-b border-[#27272A] text-[11px] font-medium text-zinc-500">
              <th className="py-3 px-4">Path Matcher</th>
              <th className="py-3 px-4">Upstream Target</th>
              <th className="py-3 px-4">Application</th>
              <th className="py-3 px-4">WebSocket Upgrade</th>
              <th className="py-3 px-4 text-right">Public URL</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#27272A] text-xs">
            {apps.map((app) => {
              const fullUrl = buildPublicUrl(funnelBaseUrl, app.routePath);
              return (
                <tr key={app.id} className="hover:bg-zinc-900/40 transition-colors">
                  <td className="py-3 px-4 font-mono text-zinc-100">{app.routePath}*</td>
                  <td className="py-3 px-4 font-mono text-zinc-400 tabular-nums">
                    127.0.0.1:{app.internalPort}
                  </td>
                  <td className="py-3 px-4">
                    <button
                      type="button"
                      onClick={() => onInspectApp(app.id)}
                      className="font-medium text-zinc-200 hover:text-emerald-400 transition-colors"
                    >
                      {app.name}
                    </button>
                    <span className="ml-2 text-zinc-500">({app.status})</span>
                  </td>
                  <td className="py-3 px-4">
                    <span className={app.websockets ? 'text-sky-400 font-medium' : 'text-zinc-500'}>
                      {app.websockets ? 'Enabled (Upgrade)' : 'HTTP/1.1 & HTTP/2'}
                    </span>
                  </td>
                  <td className="py-3 px-4 text-right">
                    <div className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onCopyText(fullUrl, `${app.name} route URL`)}
                        className="inline-flex items-center gap-1.5 font-mono text-zinc-300 hover:text-emerald-400 transition-colors"
                      >
                        <Globe className="w-3 h-3 text-zinc-500" />
                        <span className="truncate max-w-[220px]">{fullUrl}</span>
                        <Copy className="w-3 h-3 text-zinc-500" />
                      </button>
                      <a
                        href={fullUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-zinc-500 hover:text-zinc-200 transition-colors"
                        aria-label={`Visit ${fullUrl}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Generated Caddyfile Preview */}
      <div className="rounded-xl bg-[#111114] border border-[#27272A] overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#27272A]">
          <span className="text-xs font-medium text-zinc-200 font-mono">
            /etc/caddy/Caddyfile (Live Generated)
          </span>
          <button
            type="button"
            onClick={() => onCopyText(fullCaddyfile, 'Caddyfile configuration')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#27272A] text-xs text-zinc-300 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <Copy className="w-3 h-3" />
            Copy Caddyfile
          </button>
        </div>
        <pre className="p-4 text-xs font-mono text-zinc-300 bg-[#09090B] overflow-x-auto leading-relaxed">
          {fullCaddyfile}
        </pre>
      </div>
    </section>
  );
}
