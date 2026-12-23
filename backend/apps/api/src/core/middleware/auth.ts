import type { NextFunction, Request, Response } from 'express';
import { verifyAccessToken } from '../../modules/auth/jwt.service.js';
import { runWithTenantContext, type UserRole } from '../tenantContext.js';

export interface AuthenticatedUser {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: UserRole;
  readonly phone: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

/**
 * Verifies the Bearer JWT access token, populates `req.user`, and binds
 * AsyncLocalStorage tenant context strictly from the verified JWT claims.
 * Any client-supplied `x-tenant-id` header or body `tenantId` is ignored.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'Authentication required',
      code: 'UNAUTHORIZED',
      requestId: req.requestId,
    });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({
      error: 'Authentication required',
      code: 'UNAUTHORIZED',
      requestId: req.requestId,
    });
    return;
  }

  try {
    const payload = verifyAccessToken(token);
    const user: AuthenticatedUser = {
      userId: payload.userId,
      tenantId: payload.tenantId,
      role: payload.role,
      phone: payload.phone,
    };

    req.user = user;

    runWithTenantContext(
      {
        tenantId: user.tenantId,
        userId: user.userId,
        role: user.role,
        phone: user.phone,
        requestId: req.requestId,
      },
      () => next(),
    );
  } catch {
    res.status(401).json({
      error: 'Invalid or expired access token',
      code: 'INVALID_TOKEN',
      requestId: req.requestId,
    });
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        error: 'Authentication required',
        code: 'UNAUTHORIZED',
        requestId: req.requestId,
      });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: 'You do not have permission to perform this action',
        code: 'FORBIDDEN',
        requestId: req.requestId,
      });
      return;
    }

    next();
  };
}
