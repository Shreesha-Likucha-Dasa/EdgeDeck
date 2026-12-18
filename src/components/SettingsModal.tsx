import { useEffect, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, Loader2, Radio, Server, X, XCircle } from 'lucide-react';
import { ServerConfig } from '../types/paas';
import { paasApi } from '../services/paasApi';

interface SettingsModalProps {
  isOpen: boolean;
  config: ServerConfig;
  onClose: () => void;
  onSaveConfig: (next: ServerConfig) => Promise<void>;
}

export function SettingsModal({
  isOpen,
  config,
  onClose,
  onSaveConfig,
}: SettingsModalProps) {
  const [mode, setMode] = useState<'mock' | 'live'>(config.mode);
  const [serverBaseUrl, setServerBaseUrl] = useState(config.serverBaseUrl);
  const [apiKey, setApiKey] = useState(config.apiKey);
  const [showKey, setShowKey] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setMode(config.mode);
      setServerBaseUrl(config.serverBaseUrl);
      setApiKey(config.apiKey);
      setTestResult(null);
    }
  }, [isOpen, config]);

  if (!isOpen) return null;

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      if (mode === 'mock') {
        await new Promise((r) => setTimeout(r, 200));
        setTestResult({
          ok: true,
          message: 'Mock Mode active — simulating lubuntu-node (4,096 MB RAM, 4 apps).',
        });
      } else {
        const start = performance.now();
        const sys = await paasApi.getSystem({ mode: 'live', serverBaseUrl, apiKey });
        const ms = Math.round(performance.now() - start);
        setTestResult({
          ok: true,
          message: `Connected to ${sys.hostname} (${sys.totalRamMb} MB RAM) in ${ms}ms.`,
        });
      }
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to reach /_paas/system',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSaveConfig({
        mode,
        serverBaseUrl: serverBaseUrl.trim() || 'https://lubuntu-node.tail8a2f.ts.net',
        apiKey: apiKey.trim(),
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-2xl bg-[#111114]/95 backdrop-blur-xl border border-[#27272A] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#27272A]">
          <div>
            <h2 id="settings-modal-title" className="text-base font-semibold text-zinc-100">
              Node Connection Settings
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Switch between local interactive Mock Mode and your live Lubuntu Tailscale Funnel daemon.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="p-6 space-y-5">
          {/* Mode Switcher */}
          <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-[#09090B] border border-[#27272A]">
            <button
              type="button"
              onClick={() => {
                setMode('mock');
                setTestResult(null);
              }}
              className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg text-xs font-medium transition-colors ${
                mode === 'mock'
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Radio className="w-3.5 h-3.5 text-amber-400" />
              Mock Mode
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('live');
                setTestResult(null);
              }}
              className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg text-xs font-medium transition-colors ${
                mode === 'live'
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Server className="w-3.5 h-3.5 text-emerald-400" />
              Live Server
            </button>
          </div>

          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300">Server Base URL</label>
              <input
                type="url"
                value={serverBaseUrl}
                onChange={(e) => setServerBaseUrl(e.target.value)}
                placeholder="https://my-lubuntu.tailnet.ts.net"
                className="w-full h-9 px-3 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
              />
              <p className="text-[11px] text-zinc-500">
                Used as the Funnel URL prefix for routes and the <span className="font-mono">/_paas/*</span> control API.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300">Bearer API Key</label>
              <div className="relative">
                <input
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  style={
                    !showKey
                      ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties)
                      : undefined
                  }
                  placeholder="Matches PAAS_API_KEY in server/.env"
                  className="w-full h-9 pl-3 pr-9 rounded-lg bg-[#09090B] border border-[#27272A] text-xs font-mono text-zinc-100 focus:outline-none focus:border-zinc-500"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? 'Hide API key' : 'Show API key'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
                >
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <p className="text-[11px] text-zinc-500">
                Set the same token as <span className="font-mono">PAAS_API_KEY</span> in <span className="font-mono">server/.env</span> (e.g. generated with <span className="font-mono">openssl rand -hex 32</span>).
              </p>
            </div>
          </div>

          {/* Target API Contract Summary */}
          <div className="rounded-xl bg-[#09090B] border border-[#27272A] p-3.5 space-y-1.5">
            <p className="text-[11px] font-medium text-zinc-400">Expected Control-Plane Endpoints</p>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] font-mono text-zinc-500">
              <span>GET /_paas/system</span>
              <span>GET /_paas/apps</span>
              <span>POST /_paas/apps/deploy</span>
              <span>POST /_paas/apps/:id/:action</span>
              <span>PUT /_paas/apps/:id/env</span>
              <span>WS /_paas/apps/:id/logs</span>
            </div>
          </div>

          {/* Connection Test Feedback */}
          {testResult && (
            <div
              className={`flex items-start gap-2.5 rounded-lg px-3 py-2.5 text-xs border ${
                testResult.ok
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
              }`}
            >
              {testResult.ok ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              )}
              <span>{testResult.message}</span>
            </div>
          )}

          {/* Footer */}
          <div className="pt-3 border-t border-[#27272A] flex items-center justify-between gap-3">
            <button
              type="button"
              disabled={testing}
              onClick={handleTestConnection}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-zinc-300 hover:bg-zinc-900 transition-colors disabled:opacity-50"
            >
              {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
              Test Connection
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-zinc-300 hover:bg-zinc-900 transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-white transition-colors disabled:opacity-50"
              >
                {saving ? 'Applying...' : 'Save Configuration'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
