import {
  AppAction,
  DeployAppPayload,
  EnvVar,
  PaasApp,
  ServerConfig,
  SystemMetrics,
} from '../types/paas';
import { DEFAULT_FUNNEL_URL } from '../data/mockPaasData';

const STORAGE_KEY = 'edgedeck_server_config_v1';

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  mode: 'mock',
  serverBaseUrl: DEFAULT_FUNNEL_URL,
  apiKey: '',
};

export function loadServerConfig(): ServerConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SERVER_CONFIG;
    const parsed = JSON.parse(raw) as Partial<ServerConfig>;
    return {
      mode: parsed.mode === 'live' ? 'live' : 'mock',
      serverBaseUrl: parsed.serverBaseUrl?.trim() || DEFAULT_FUNNEL_URL,
      apiKey: parsed.apiKey || '',
    };
  } catch {
    return DEFAULT_SERVER_CONFIG;
  }
}

export function saveServerConfig(config: ServerConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function buildHeaders(apiKey: string, hasBody = true): HeadersInit {
  const headers: Record<string, string> = {};
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  if (apiKey.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

async function requestJson<T>(
  config: ServerConfig,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const base = normalizeBaseUrl(config.serverBaseUrl);
  if (!base) {
    throw new Error('Server Base URL is required in Live Mode.');
  }

  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...buildHeaders(config.apiKey, Boolean(init.body)),
      ...(init.headers || {}),
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `Server responded with ${response.status} ${response.statusText}${text ? `: ${text}` : ''}`
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export const paasApi = {
  async getSystem(config: ServerConfig): Promise<SystemMetrics> {
    return requestJson<SystemMetrics>(config, '/_paas/system', { method: 'GET' });
  },

  async getApps(config: ServerConfig): Promise<PaasApp[]> {
    return requestJson<PaasApp[]>(config, '/_paas/apps', { method: 'GET' });
  },

  async deployApp(config: ServerConfig, payload: DeployAppPayload): Promise<PaasApp> {
    if (payload.sourceType === 'zip' && payload.bundleFile) {
      const base = normalizeBaseUrl(config.serverBaseUrl);
      if (!base) {
        throw new Error('Server Base URL is required in Live Mode.');
      }
      const { bundleFile, ...metadata } = payload;
      const formData = new FormData();
      formData.append('bundle', bundleFile);
      formData.append('metadata', JSON.stringify(metadata));

      const headers: Record<string, string> = {};
      if (config.apiKey.trim()) {
        headers['Authorization'] = `Bearer ${config.apiKey.trim()}`;
      }

      const response = await fetch(`${base}/_paas/apps/deploy`, {
        method: 'POST',
        headers,
        body: formData,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(
          `Server responded with ${response.status} ${response.statusText}${text ? `: ${text}` : ''}`
        );
      }

      return (await response.json()) as PaasApp;
    }

    return requestJson<PaasApp>(config, '/_paas/apps/deploy', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async runAppAction(config: ServerConfig, id: string, action: AppAction): Promise<PaasApp> {
    return requestJson<PaasApp>(config, `/_paas/apps/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
    });
  },

  async updateEnvAndLimits(
    config: ServerConfig,
    id: string,
    payload: { env: EnvVar[]; ramLimitMb: number }
  ): Promise<PaasApp> {
    return requestJson<PaasApp>(config, `/_paas/apps/${encodeURIComponent(id)}/env`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  async deleteApp(config: ServerConfig, id: string): Promise<void> {
    return requestJson<void>(config, `/_paas/apps/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  connectLogsSocket(
    config: ServerConfig,
    appId: string,
    handlers: {
      onMessage: (line: string) => void;
      onError?: (err: Event) => void;
      onClose?: () => void;
      onOpen?: () => void;
    }
  ): WebSocket {
    const base = normalizeBaseUrl(config.serverBaseUrl);
    const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const tokenParam = config.apiKey.trim()
      ? `?token=${encodeURIComponent(config.apiKey.trim())}`
      : '';
    const socket = new WebSocket(`${wsBase}/_paas/apps/${encodeURIComponent(appId)}/logs${tokenParam}`);

    socket.onopen = () => handlers.onOpen?.();
    socket.onmessage = (event) => {
      handlers.onMessage(typeof event.data === 'string' ? event.data : String(event.data));
    };
    socket.onerror = (err) => handlers.onError?.(err);
    socket.onclose = () => handlers.onClose?.();

    return socket;
  },
};
