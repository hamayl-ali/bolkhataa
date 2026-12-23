import { Router, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { AuditService } from './audit.service.js';

const AuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  eventType: z.string().trim().min(1).max(120).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
});

export interface AuditRouterOptions {
  readonly auditService?: AuditService;
}

export function createAuditRouter(options: AuditRouterOptions = {}): Router {
  const router = Router();
  const auditService = options.auditService ?? new AuditService();

  router.get('/', requireAuth, requireRole('owner'), async (req: Request, res: Response) => {
    try {
      const query = AuditQuerySchema.parse(req.query);
      const logs = await auditService.list(query);
      res.status(200).json({
        logs,
        count: logs.length,
        requestId: req.requestId,
      });
    } catch (err) {
      if (err instanceof ZodError) {
        res.status(400).json({
          error: 'Invalid query parameters',
          code: 'VALIDATION_ERROR',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          requestId: req.requestId,
        });
        return;
      }

      logger.error({ err, requestId: req.requestId }, 'Failed to fetch audit logs');
      res.status(500).json({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
        requestId: req.requestId,
      });
    }
  });

  return router;
}
