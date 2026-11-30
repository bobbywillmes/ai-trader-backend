import type { Request, Response, NextFunction } from 'express';

import { getUserSessionFromToken } from '../services/auth.service.js';
import { PlatformRole } from '../types/platform-rbac.js';

function readApiKey(req: Request) {
  return req.header('ai-trader-api-key');
}

function readSignalKey(req: Request) {
  return req.header('signal-key');
}

function readBearerToken(req: Request) {
  const authHeader = req.header('authorization') ?? '';
  const [scheme, token] = authHeader.split(' ');

  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return null;
  }

  return token.trim();
}

export function requireSignalApiKey(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const providedKey = readSignalKey(req);

  const signalKey = process.env.AI_TRADER_SIGNAL_API_KEY;
  const adminKey = process.env.AI_TRADER_ADMIN_API_KEY;

  if (!providedKey || !signalKey) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Missing or invalid API key.',
    });
    return;
  }

  // Admin key can also access signal-level routes.
  if (providedKey === signalKey || providedKey === adminKey) {
    next();
    return;
  }

  res.status(401).json({
    error: 'Unauthorized',
    message: 'Missing or invalid API key.',
  });
}

export function requireAdminApiKey(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const providedKey = readApiKey(req);

  const adminKey = process.env.AI_TRADER_ADMIN_API_KEY;

  if (providedKey !== adminKey) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Admin API key required.',
    });
    return;
  }

  next();
}

export async function requireAdminAccess(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  return authenticateAdminAccess(req, res, next, getUserSessionFromToken);
}

export async function requireReadOnlyAdminAccess(req: Request, res: Response, next: NextFunction) {
  return authenticateAdminAccess(req, res, next, token => getUserSessionFromToken(token, { touchLastSeen: false }));
}

async function authenticateAdminAccess(
  req: Request,
  res: Response,
  next: NextFunction,
  readSession: typeof getUserSessionFromToken,
) {
  const providedApiKey = readApiKey(req);
  const adminApiKey = process.env.AI_TRADER_ADMIN_API_KEY;

  // Static admin API key: populate synthetic owner-equivalent context.
  if (providedApiKey && adminApiKey && providedApiKey === adminApiKey) {
    res.locals.user = {
      id: -1, // synthetic id for static admin key
      email: 'static-admin-key',
      platformRole: PlatformRole.SYSTEM_OWNER,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    res.locals.isStaticAdminKey = true;
    next();
    return;
  }

  const bearerToken = readBearerToken(req);

  if (!bearerToken) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin API key or user session token required.',
    });
    return;
  }

  const session = await readSession(bearerToken);

  if (!session) {
    res.status(401).json({
      error: 'Unauthorized',
      message: 'Invalid or expired user session.',
    });
    return;
  }

  res.locals.user = session.user;
  res.locals.userSession = session;

  next();
}
