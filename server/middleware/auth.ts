import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { IncomingMessage } from 'http';
import { serverConfig } from '../config.ts';

function constantTimeMatch(provided: string, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(headerValue?: string): string {
  if (!headerValue) return '';
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export function requirePaasAuth(req: Request, res: Response, next: NextFunction): void {
  if (!serverConfig.apiKey) {
    res.status(503).json({
      error: 'PAAS_API_KEY is not configured on the server. Set PAAS_API_KEY in environment before enabling API access.',
    });
    return;
  }

  const token = extractBearerToken(req.headers.authorization);
  if (!constantTimeMatch(token, serverConfig.apiKey)) {
    res.status(401).json({ error: 'Unauthorized: invalid or missing Bearer token.' });
    return;
  }

  next();
}

export function verifyWsRequestAuth(req: IncomingMessage): { ok: boolean; reason?: string } {
  if (!serverConfig.apiKey) {
    return { ok: false, reason: 'PAAS_API_KEY not configured on server' };
  }

  const headerToken = extractBearerToken(
    typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
  );
  if (headerToken && constantTimeMatch(headerToken, serverConfig.apiKey)) {
    return { ok: true };
  }

  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const queryToken = (url.searchParams.get('token') || '').trim();
    if (queryToken && constantTimeMatch(queryToken, serverConfig.apiKey)) {
      return { ok: true };
    }
  } catch {
    return { ok: false, reason: 'Malformed WebSocket URL' };
  }

  return { ok: false, reason: 'Unauthorized' };
}
