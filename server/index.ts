import cors from 'cors';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { WebSocketServer } from 'ws';
import { serverConfig } from './config.ts';
import { verifyWsRequestAuth } from './middleware/auth.ts';
import paasRouter from './routes/paas.ts';
import { syncAllCaddyRoutes } from './services/caddyManager.ts';
import { streamPm2Logs } from './services/pm2Manager.ts';
import { readState } from './services/stateStore.ts';

async function bootstrap() {
  fs.mkdirSync(serverConfig.uploadsTmpDir, { recursive: true });

  const app = express();
  app.set('trust proxy', 1);

  if (serverConfig.corsOrigin) {
    app.use(
      cors({
        origin: serverConfig.corsOrigin,
        credentials: false,
      })
    );
  }

  app.use(express.json({ limit: '2mb' }));

  // Health probe for Caddy / local checks (unauthenticated, non-sensitive)
  app.get('/_paas/healthz', (_req, res) => {
    res.json({ ok: true, service: 'edgedeck-agent' });
  });

  // Protected control-plane routes
  app.use('/_paas', paasRouter);

  // Serve compiled frontend static bundle at /
  if (fs.existsSync(serverConfig.frontendDistDir)) {
    app.use(express.static(serverConfig.frontendDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/_paas')) {
        next();
        return;
      }
      res.sendFile(path.join(serverConfig.frontendDistDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.status(200).send(
        'EdgeDeck control-plane agent is running. Run "npm run build" in the root directory to serve the dashboard UI at /.'
      );
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', async (req, socket, head) => {
    const urlPath = (req.url || '').split('?')[0];
    const match = urlPath.match(/^\/_paas\/apps\/([^/]+)\/logs$/);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = verifyWsRequestAuth(req);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const appId = decodeURIComponent(match[1]);
    const state = await readState();
    const targetApp = state.apps.find((a) => a.id === appId);
    if (!targetApp) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(`[edgedeck] Connected to log stream for ${targetApp.name} (${targetApp.runtime})`);

      if (targetApp.runtime === 'React Static') {
        ws.send(`[edgedeck] Static frontend served directly by Caddy at ${targetApp.routePath}`);
        return;
      }

      const stopStream = streamPm2Logs(
        targetApp.name,
        (line) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(line);
          }
        },
        (errMsg) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(`[stderr] ${errMsg}`);
          }
        }
      );

      ws.on('close', () => {
        stopStream();
      });
    });
  });

  httpServer.listen(serverConfig.port, serverConfig.bindHost, async () => {
    console.log(
      `[edgedeck] Control-plane agent listening on http://${serverConfig.bindHost}:${serverConfig.port}`
    );
    if (!serverConfig.apiKey) {
      console.warn(
        '[edgedeck] WARNING: PAAS_API_KEY is not set. Protected /_paas/* routes will return 503 until configured.'
      );
    }
    const initialState = await readState();
    const syncRes = await syncAllCaddyRoutes(initialState.apps);
    if (syncRes.synced && syncRes.count > 0) {
      console.log(`[edgedeck] Synced ${syncRes.count} app route(s) with Caddy.`);
    } else if (!syncRes.synced) {
      console.warn(`[edgedeck] Startup Caddy route sync skipped: ${syncRes.detail}`);
    }
  });
}

bootstrap().catch((err) => {
  console.error('[edgedeck] Fatal startup error:', err);
  process.exit(1);
});
