import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import { serverConfig } from '../config.ts';
import { PaasApp, PersistedState } from '../types.ts';

const DEFAULT_STATE: PersistedState = {
  version: 1,
  apps: [],
};

let writeQueue: Promise<void> = Promise.resolve();

async function ensureParentDir(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

export async function readState(): Promise<PersistedState> {
  try {
    const raw = await fs.readFile(serverConfig.stateFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      apps: Array.isArray(parsed.apps) ? parsed.apps : [],
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ...DEFAULT_STATE, apps: [] };
    }
    throw err;
  }
}

export async function writeState(state: PersistedState): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    await ensureParentDir(serverConfig.stateFile);
    const tmpFile = `${serverConfig.stateFile}.${process.pid}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fs.rename(tmpFile, serverConfig.stateFile);
  });
  await writeQueue;
}

export async function mutateState<T>(
  mutator: (state: PersistedState) => Promise<T> | T
): Promise<T> {
  const state = await readState();
  const result = await mutator(state);
  await writeState(state);
  return result;
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen({ host: '127.0.0.1', port }, () => {
      srv.close(() => resolve(true));
    });
  });
}

export async function allocateFreePort(apps: PaasApp[]): Promise<number> {
  const used = new Set(apps.map((a) => a.internalPort));
  for (let port = serverConfig.portRangeStart; port <= serverConfig.portRangeEnd; port++) {
    if (used.has(port)) continue;
    if (await isPortFree(port)) {
      return port;
    }
  }
  throw new Error(
    `No free ports left in range ${serverConfig.portRangeStart}-${serverConfig.portRangeEnd}.`
  );
}
