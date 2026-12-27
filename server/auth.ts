import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../shared/engine/types';
import type { ServerConfig } from './config';
import { ApiError } from './errors';

const digest = (v: string) => createHash('sha256').update(v).digest();

/** Constant-time token comparison (digests have equal length, so timingSafeEqual is safe). */
function same(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export function roleForToken(config: ServerConfig, token: string | null): Role | null {
  if (!token) return null;
  // Evaluate every comparison so timing does not reveal which token matched.
  const admin = same(token, config.adminToken);
  const operator = same(token, config.operatorToken);
  const viewer = config.viewerToken ? same(token, config.viewerToken) : false;
  return admin ? 'admin' : operator ? 'operator' : viewer ? 'viewer' : null;
}

export function bearer(req: Request): string | null {
  const h = req.header('authorization');
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

declare module 'express-serve-static-core' {
  interface Request {
    role?: Role | null;
  }
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

export function authenticate(config: ServerConfig) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const token = bearer(req);
    const role = roleForToken(config, token);
    if (token && !role) return next(new ApiError(401, 'INVALID_TOKEN', 'The supplied access token is not valid.'));
    req.role = role;
    next();
  };
}

export function requireRole(config: ServerConfig, min: Role) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const role = req.role ?? null;
    if (min === 'viewer' && config.publicRead) return next();
    if (!role) return next(new ApiError(401, 'AUTH_REQUIRED', `This action requires a ${min} access token.`));
    if (RANK[role] < RANK[min]) return next(new ApiError(403, 'FORBIDDEN', `This action requires the ${min} role; you hold ${role}.`));
    next();
  };
}
