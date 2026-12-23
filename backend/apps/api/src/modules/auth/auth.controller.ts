import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { LANGUAGE_CODES } from '@bolkhata/shared';
import { logger } from '../../config/logger.js';
import { TenantError } from '../tenant/tenant.service.js';
import { AuthError, AuthService } from './auth.service.js';

const RequestOtpSchema = z.object({
  phone: z.string().trim().min(10).max(20),
  role: z.enum(['owner', 'customer']).default('owner'),
});

const VerifyOtpSchema = z.object({
  phone: z.string().trim().min(10).max(20),
  role: z.enum(['owner', 'customer']).default('owner'),
  code: z.string().trim().regex(/^\d{6}$/, 'OTP code must be a 6-digit number'),
});

const RefreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
});

const CompleteOnboardingSchema = z.object({
  language: z.enum(LANGUAGE_CODES),
  businessName: z.string().trim().min(1).max(120),
});

function handleAuthError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId: req.requestId,
    });
    return;
  }

  if (err instanceof AuthError || err instanceof TenantError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  logger.error({ err, requestId: req.requestId }, 'Unhandled auth controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class AuthController {
  constructor(private readonly authService: AuthService = new AuthService()) {}

  requestOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = RequestOtpSchema.parse(req.body);
      const result = await this.authService.requestOtp({
        phone: body.phone,
        role: body.role,
        requestId: req.requestId,
      });
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (err) {
      handleAuthError(err, req, res);
    }
  };

  verifyOtp = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = VerifyOtpSchema.parse(req.body);
      const result = await this.authService.verifyOtp({
        phone: body.phone,
        role: body.role,
        code: body.code,
      });
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (err) {
      handleAuthError(err, req, res);
    }
  };

  refreshTokens = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = RefreshTokenSchema.parse(req.body);
      const result = await this.authService.refreshTokens(body.refreshToken);
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (err) {
      handleAuthError(err, req, res);
    }
  };

  completeOnboarding = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const body = CompleteOnboardingSchema.parse(req.body);
      const tenant = await this.authService.completeOnboarding(req.user.tenantId, {
        language: body.language,
        businessName: body.businessName,
      });

      res.status(200).json({
        tenant: {
          id: tenant.id,
          phone: tenant.phone,
          businessName: tenant.businessName,
          language: tenant.language,
          onboarded: tenant.onboarded,
        },
        requestId: req.requestId,
      });
    } catch (err) {
      handleAuthError(err, req, res);
    }
  };

  me = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const tenant =
        req.user.role === 'owner'
          ? await this.authService.getTenantProfile(req.user.tenantId)
          : null;

      res.status(200).json({
        user: req.user,
        tenant: tenant
          ? {
              id: tenant.id,
              businessName: tenant.businessName,
              language: tenant.language,
              onboarded: tenant.onboarded,
            }
          : undefined,
        requestId: req.requestId,
      });
    } catch (err) {
      handleAuthError(err, req, res);
    }
  };
}
