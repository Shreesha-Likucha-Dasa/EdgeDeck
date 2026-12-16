import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from /server/.env or project root .env
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

export const serverConfig = {
  port: Number(process.env.PAAS_PORT || process.env.PORT || 3005),
  bindHost: process.env.PAAS_BIND_HOST || '127.0.0.1',
  apiKey: (process.env.PAAS_API_KEY || '').trim(),
  stateFile: path.resolve(process.env.PAAS_STATE_FILE || '/srv/paas/state.json'),
  appsDir: path.resolve(process.env.PAAS_APPS_DIR || '/srv/apps'),
  uploadsTmpDir: path.resolve(process.env.PAAS_TMP_DIR || '/tmp/edgedeck-uploads'),
  caddyAdminUrl: (process.env.CADDY_ADMIN_URL || 'http://127.0.0.1:2019').replace(/\/+$/, ''),
  caddyServerName: process.env.CADDY_SERVER_NAME || 'edgedeck',
  funnelBaseUrl: (process.env.PAAS_FUNNEL_URL || 'https://lubuntu-node.tail8a2f.ts.net').replace(/\/+$/, ''),
  corsOrigin: (process.env.PAAS_CORS_ORIGIN || process.env.APP_URL || '').trim(),
  portRangeStart: Number(process.env.PAAS_PORT_RANGE_START || 4001),
  portRangeEnd: Number(process.env.PAAS_PORT_RANGE_END || 4999),
  frontendDistDir: path.resolve(__dirname, '..', 'dist'),
};
