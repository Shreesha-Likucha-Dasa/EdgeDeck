import express, { Request, Response } from 'express';
import fs from 'fs/promises';
import multer from 'multer';
import path from 'path';
import { serverConfig } from '../config.ts';
import { requirePaasAuth } from '../middleware/auth.ts';
import { upsertCaddyRoute } from '../services/caddyManager.ts';
import { deployApplication, removeApplication } from '../services/deployService.ts';
import {
  restartPm2App,
  startOrUpdatePm2App,
  stopPm2App,
  syncAppsWithPm2,
} from '../services/pm2Manager.ts';
import { mutateState, readState } from '../services/stateStore.ts';
import { collectSystemMetrics } from '../services/systemMetrics.ts';
import { inspectZipBuffer } from '../services/zipInspector.ts';
import filesRouter from './files.ts';
import { EnvVar } from '../types.ts';

const router = express.Router();

const upload = multer({
  dest: serverConfig.uploadsTmpDir,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB zip cap for 4 GB RAM laptop safety
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.zip' || file.mimetype === 'application/zip' || file.mimetype === 'application/x-zip-compressed') {
      cb(null, true);
    } else {
      cb(new Error('Only .zip bundle uploads are supported.'));
    }
  },
});

router.use(requirePaasAuth);
router.use('/files', filesRouter);

router.get('/system', async (_req: Request, res: Response) => {
  try {
    const state = await readState();
    const syncedApps = await syncAppsWithPm2(state.apps);
    const metrics = await collectSystemMetrics(syncedApps);
    res.json(metrics);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to collect system metrics.',
    });
  }
});

router.get('/apps', async (_req: Request, res: Response) => {
  try {
    const state = await readState();
    const syncedApps = await syncAppsWithPm2(state.apps);
    res.json(syncedApps);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to list applications.',
    });
  }
});

router.post('/apps/inspect', upload.single('bundle'), async (req: Request, res: Response) => {
  const uploadedZipPath = req.file?.path;
  try {
    if (!uploadedZipPath) {
      res.status(400).json({ error: 'A .zip archive upload is required for inspection.' });
      return;
    }
    const result = await inspectZipBuffer(uploadedZipPath, req.file?.originalname || 'my-app.zip');
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to inspect zip bundle.',
    });
  } finally {
    if (uploadedZipPath) {
      await fs.rm(uploadedZipPath, { force: true }).catch(() => undefined);
    }
  }
});

router.post('/apps/deploy', upload.single('bundle'), async (req: Request, res: Response) => {
  const uploadedZipPath = req.file?.path;
  try {
    // Support both multipart/form-data (with JSON "metadata" or direct fields) and raw JSON body
    const body = req.body?.metadata ? JSON.parse(String(req.body.metadata)) : req.body || {};

    let parsedEnv: EnvVar[] = [];
    if (Array.isArray(body.env)) {
      parsedEnv = body.env;
    } else if (typeof body.env === 'string' && body.env.trim()) {
      parsedEnv = JSON.parse(body.env);
    }

    const app = await deployApplication({
      name: String(body.name || ''),
      runtime: body.runtime,
      sourceType: uploadedZipPath || body.sourceType === 'zip' ? 'zip' : 'git',
      repoUrl: body.repoUrl ? String(body.repoUrl) : undefined,
      branch: body.branch ? String(body.branch) : 'main',
      bundleName: req.file?.originalname || body.bundleName,
      zipFilePath: uploadedZipPath,
      routePath: body.routePath ? String(body.routePath) : undefined,
      startCommand: body.startCommand ? String(body.startCommand) : undefined,
      ramLimitMb: body.ramLimitMb ? Number(body.ramLimitMb) : 256,
      websockets: body.websockets === true || body.websockets === 'true',
      stripPrefix:
        body.stripPrefix === undefined
          ? undefined
          : body.stripPrefix === true || body.stripPrefix === 'true',
      env: parsedEnv,
    });

    res.status(201).json(app);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Deployment failed.',
    });
  } finally {
    if (uploadedZipPath) {
      await fs.rm(uploadedZipPath, { force: true }).catch(() => undefined);
    }
  }
});

router.post('/apps/:id/:action', async (req: Request, res: Response) => {
  const id = String(req.params.id || '');
  const action = String(req.params.action || '');
  if (!['start', 'stop', 'restart'].includes(action)) {
    res.status(400).json({ error: 'Unsupported action. Use start, stop, or restart.' });
    return;
  }

  try {
    const state = await readState();
    const app = state.apps.find((a) => a.id === id);
    if (!app) {
      res.status(404).json({ error: `Application "${id}" not found.` });
      return;
    }

    if (app.runtime === 'React Static') {
      const nextStatus = action === 'stop' ? 'Stopped' : 'Running';
      await mutateState((draft) => {
        const target = draft.apps.find((a) => a.id === id);
        if (target) target.status = nextStatus;
      });
      res.json({ ...app, status: nextStatus });
      return;
    }

    if (action === 'stop') {
      await stopPm2App(app.name);
    } else if (action === 'restart') {
      await restartPm2App(app.name);
    } else {
      await startOrUpdatePm2App(app);
    }

    const synced = await syncAppsWithPm2([app]);
    await mutateState((draft) => {
      const target = draft.apps.find((a) => a.id === id);
      if (target && synced[0]) {
        target.status = synced[0].status;
        target.ramUsedMb = synced[0].ramUsedMb;
        target.cpuPercent = synced[0].cpuPercent;
        target.uptimeSeconds = synced[0].uptimeSeconds;
      }
    });

    res.json(synced[0]);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : `Failed to ${action} application.`,
    });
  }
});

router.put('/apps/:id/env', async (req: Request, res: Response) => {
  const id = String(req.params.id || '');
  try {
    const incomingEnv: EnvVar[] = Array.isArray(req.body?.env)
      ? req.body.env
          .filter(
            (e: EnvVar) =>
              e && typeof e.key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(e.key.trim())
          )
          .map((e: EnvVar) => ({ key: e.key.trim(), value: String(e.value ?? '') }))
      : [];

    const ramLimitMb = Math.min(1024, Math.max(128, Number(req.body?.ramLimitMb || 256)));

    const updated = await mutateState((draft) => {
      const target = draft.apps.find((a) => a.id === id);
      if (!target) return null;
      target.env = incomingEnv;
      target.ramLimitMb = ramLimitMb;
      return target;
    });

    if (!updated) {
      res.status(404).json({ error: `Application "${id}" not found.` });
      return;
    }

    if (updated.runtime !== 'React Static' && updated.status === 'Running') {
      await startOrUpdatePm2App(updated);
    }
    const caddySync = await upsertCaddyRoute(updated);
    if (!caddySync.synced && caddySync.detail && /failed|returned/i.test(caddySync.detail)) {
      res.status(502).json({ error: caddySync.detail });
      return;
    }

    const synced = await syncAppsWithPm2([updated]);
    res.json(synced[0]);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to update environment & limits.',
    });
  }
});

router.delete('/apps/:id', async (req: Request, res: Response) => {
  const id = String(req.params.id || '');
  try {
    await removeApplication(id);
    res.status(204).send();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to delete application.';
    res.status(msg.includes('not found') ? 404 : 500).json({ error: msg });
  }
});

export default router;
