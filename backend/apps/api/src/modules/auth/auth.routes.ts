import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';

export interface AuthRouterOptions {
  readonly authService?: AuthService;
  readonly requestOtpMax?: number;
  readonly verifyOtpMax?: number;
  readonly windowMs?: number;
}

export function createAuthRouter(options: AuthRouterOptions = {}): Router {
  const router = Router();
  const controller = new AuthController(options.authService ?? new AuthService());
  const windowMs = options.windowMs ?? 15 * 60 * 1000;

  const requestOtpLimiter = rateLimit({
    windowMs,
    limit: options.requestOtpMax ?? 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: 'Too many OTP requests. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  const verifyOtpLimiter = rateLimit({
    windowMs,
    limit: options.verifyOtpMax ?? 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: 'Too many OTP verification attempts. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  router.post('/request-otp', requestOtpLimiter, controller.requestOtp);
  router.post('/verify-otp', verifyOtpLimiter, controller.verifyOtp);
  router.post('/refresh', controller.refreshTokens);
  router.post('/onboarding', requireAuth, requireRole('owner'), controller.completeOnboarding);
  router.get('/me', requireAuth, controller.me);

  return router;
}
