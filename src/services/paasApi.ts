import {
  AppAction,
  BundleInspectionResult,
  DeployAppPayload,
  EnvVar,
  FileListResponse,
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
  let stored: Partial<ServerConfig> | null = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      stored = JSON.parse(raw) as Partial<ServerConfig>;
    }
  } catch {
    stored = null;
  }

  try {
    const params = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const hashKey = hashParams.get('apiKey')?.trim() || '';
    if (hashKey) {
      // Strip sensitive fragment token from browser address bar immediately
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(null, '', cleanUrl);
    }

    if (params.get('mode') === 'live') {
      const nextConfig: ServerConfig = {
        mode: 'live',
        serverBaseUrl: window.location.origin,
        apiKey: hashKey || stored?.apiKey || '',
      };
      saveServerConfig(nextConfig);
      return nextConfig;
    }

    if (hashKey && stored) {
      const nextConfig: ServerConfig = {
        mode: stored.mode === 'live' ? 'live' : 'mock',
        serverBaseUrl: stored.serverBaseUrl?.trim() || DEFAULT_FUNNEL_URL,
        apiKey: hashKey,
      };
      saveServerConfig(nextConfig);
      return nextConfig;
    }
  } catch {
    // Non-browser environment fallback
  }

  if (!stored) return DEFAULT_SERVER_CONFIG;
  return {
    mode: stored.mode === 'live' ? 'live' : 'mock',
    serverBaseUrl: stored.serverBaseUrl?.trim() || DEFAULT_FUNNEL_URL,
    apiKey: stored.apiKey || '',
  };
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

  async inspectBundle(config: ServerConfig, bundleFile: File): Promise<BundleInspectionResult> {
    const base = normalizeBaseUrl(config.serverBaseUrl);
    if (!base) {
      throw new Error('Server Base URL is required in Live Mode.');
    }
    const formData = new FormData();
    formData.append('bundle', bundleFile);

    const headers: Record<string, string> = {};
    if (config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`;
    }

    const response = await fetch(`${base}/_paas/apps/inspect`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Inspection failed (${response.status}): ${text || response.statusText}`
      );
    }

    return (await response.json()) as BundleInspectionResult;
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

  async listFiles(config: ServerConfig, targetPath?: string): Promise<FileListResponse> {
    const query = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
    return requestJson<FileListResponse>(config, `/_paas/files${query}`, { method: 'GET' });
  },

  async readFileText(
    config: ServerConfig,
    targetPath: string
  ): Promise<{ path: string; name: string; content: string }> {
    return requestJson<{ path: string; name: string; content: string }>(
      config,
      `/_paas/files/read?path=${encodeURIComponent(targetPath)}`,
      { method: 'GET' }
    );
  },

  async writeFileText(config: ServerConfig, targetPath: string, content: string): Promise<void> {
    await requestJson<{ ok: boolean }>(config, '/_paas/files/write', {
      method: 'PUT',
      body: JSON.stringify({ path: targetPath, content }),
    });
  },

  async createFolder(config: ServerConfig, parentPath: string, name: string): Promise<{ path: string }> {
    return requestJson<{ path: string }>(config, '/_paas/files/mkdir', {
      method: 'POST',
      body: JSON.stringify({ parentPath, name }),
    });
  },

  async renameFileOrFolder(
    config: ServerConfig,
    oldPath: string,
    newName: string
  ): Promise<{ path: string }> {
    return requestJson<{ path: string }>(config, '/_paas/files/rename', {
      method: 'POST',
      body: JSON.stringify({ oldPath, newName }),
    });
  },

  async extractZipFile(config: ServerConfig, zipPath: string): Promise<{ extractedTo: string }> {
    return requestJson<{ extractedTo: string }>(config, '/_paas/files/extract', {
      method: 'POST',
      body: JSON.stringify({ path: zipPath }),
    });
  },

  async deleteFileOrFolder(config: ServerConfig, targetPath: string): Promise<void> {
    await requestJson<void>(config, `/_paas/files?path=${encodeURIComponent(targetPath)}`, {
      method: 'DELETE',
    });
  },

  async uploadFiles(
    config: ServerConfig,
    destDir: string,
    files: { file: File; relativePath?: string }[]
  ): Promise<{ uploaded: number; paths: string[] }> {
    const base = normalizeBaseUrl(config.serverBaseUrl);
    if (!base) {
      throw new Error('Server Base URL is required in Live Mode.');
    }
    const formData = new FormData();
    const relPaths: string[] = [];
    for (const item of files) {
      formData.append('files', item.file);
      relPaths.push(item.relativePath || item.file.webkitRelativePath || item.file.name);
    }
    formData.append('relativePaths', JSON.stringify(relPaths));

    const headers: Record<string, string> = {};
    if (config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`;
    }

    const response = await fetch(
      `${base}/_paas/files/upload?path=${encodeURIComponent(destDir)}`,
      {
        method: 'POST',
        headers,
        body: formData,
      }
    );
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Upload failed (${response.status}): ${text || response.statusText}`
      );
    }
    return (await response.json()) as { uploaded: number; paths: string[] };
  },

  async downloadFileOrFolder(config: ServerConfig, targetPath: string, fallbackName: string): Promise<void> {
    const base = normalizeBaseUrl(config.serverBaseUrl);
    if (!base) {
      throw new Error('Server Base URL is required in Live Mode.');
    }
    const headers: Record<string, string> = {};
    if (config.apiKey.trim()) {
      headers['Authorization'] = `Bearer ${config.apiKey.trim()}`;
    }
    const response = await fetch(
      `${base}/_paas/files/download?path=${encodeURIComponent(targetPath)}`,
      { method: 'GET', headers }
    );
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Download failed (${response.status}): ${text || response.statusText}`);
    }
    const blob = await response.blob();
    const disp = response.headers.get('Content-Disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    const downloadName = match?.[1] || fallbackName;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = downloadName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
