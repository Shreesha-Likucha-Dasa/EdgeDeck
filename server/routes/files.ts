import express, { Request, Response } from 'express';
import fs from 'fs/promises';
import multer from 'multer';
import path from 'path';
import { serverConfig } from '../config.ts';
import {
  buildFolderZipBuffer,
  createDirectory,
  deleteEntry,
  extractZipArchive,
  listDirectory,
  readTextFile,
  renameEntry,
  resolveFsPath,
  saveUploadedFiles,
  writeTextFile,
} from '../services/fileManager.ts';

const router = express.Router();

const uploadFiles = multer({
  dest: serverConfig.uploadsTmpDir,
  limits: {
    files: 500,
    fileSize: 200 * 1024 * 1024,
  },
});

router.get('/', async (req: Request, res: Response) => {
  try {
    const targetPath = typeof req.query.path === 'string' ? req.query.path : undefined;
    const result = await listDirectory(targetPath);
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to list directory.',
    });
  }
});

router.get('/read', async (req: Request, res: Response) => {
  try {
    const targetPath = String(req.query.path || '');
    if (!targetPath) {
      res.status(400).json({ error: 'Query parameter "path" is required.' });
      return;
    }
    res.json(await readTextFile(targetPath));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to read file.',
    });
  }
});

router.put('/write', async (req: Request, res: Response) => {
  try {
    const targetPath = String(req.body?.path || '');
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (!targetPath) {
      res.status(400).json({ error: 'Field "path" is required.' });
      return;
    }
    await writeTextFile(targetPath, content);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to save file.',
    });
  }
});

router.post('/mkdir', async (req: Request, res: Response) => {
  try {
    const parentPath = String(req.body?.parentPath || '');
    const name = String(req.body?.name || '');
    const created = await createDirectory(parentPath, name);
    res.status(201).json({ path: created });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to create folder.',
    });
  }
});

router.post('/rename', async (req: Request, res: Response) => {
  try {
    const oldPath = String(req.body?.oldPath || '');
    const newName = String(req.body?.newName || '');
    const nextPath = await renameEntry(oldPath, newName);
    res.json({ path: nextPath });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to rename item.',
    });
  }
});

router.post('/extract', async (req: Request, res: Response) => {
  try {
    const zipPath = String(req.body?.path || '');
    if (!zipPath) {
      res.status(400).json({ error: 'Field "path" is required.' });
      return;
    }
    const extractedTo = await extractZipArchive(zipPath);
    res.json({ extractedTo });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to extract archive.',
    });
  }
});

router.post('/upload', uploadFiles.array('files', 500), async (req: Request, res: Response) => {
  const files = (req.files as Express.Multer.File[] | undefined) || [];
  try {
    const destDir = String(req.query.path || req.body?.path || '');
    let relPaths: string[] = [];
    if (typeof req.body?.relativePaths === 'string' && req.body.relativePaths.trim()) {
      relPaths = JSON.parse(req.body.relativePaths) as string[];
    }
    const payload = files.map((f, idx) => ({
      tempPath: f.path,
      originalName: f.originalname,
      relativePath: relPaths[idx] || f.originalname,
    }));
    const saved = await saveUploadedFiles(destDir, payload);
    res.status(201).json({ uploaded: saved.length, paths: saved });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'File upload failed.',
    });
  } finally {
    for (const f of files) {
      await fs.rm(f.path, { force: true }).catch(() => undefined);
    }
  }
});

router.get('/download', async (req: Request, res: Response) => {
  try {
    const targetPath = String(req.query.path || '');
    if (!targetPath) {
      res.status(400).json({ error: 'Query parameter "path" is required.' });
      return;
    }
    const resolved = resolveFsPath(targetPath);
    const st = await fs.stat(resolved);
    if (st.isDirectory()) {
      const zipBuf = await buildFolderZipBuffer(resolved);
      const name = `${path.basename(resolved) || 'archive'}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(zipBuf);
      return;
    }
    res.download(resolved, path.basename(resolved));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Download failed.',
    });
  }
});

router.delete('/', async (req: Request, res: Response) => {
  try {
    const targetPath = String(req.query.path || '');
    if (!targetPath) {
      res.status(400).json({ error: 'Query parameter "path" is required.' });
      return;
    }
    await deleteEntry(targetPath);
    res.status(204).send();
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Delete failed.',
    });
  }
});

export default router;
