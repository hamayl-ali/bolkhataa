import jwt, { type SignOptions } from 'jsonwebtoken';
import type { UserRole } from '../../core/tenantContext.js';

export interface TokenClaims {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: UserRole;
  readonly phone: string;
}

export interface VerifiedTokenPayload extends TokenClaims {
  readonly tokenType: 'access' | 'refresh';
  readonly iat?: number;
  readonly exp?: number;
}

export interface TokenPair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: string;
}

const DEV_FALLBACK_ACCESS_SECRET = 'bolkhata-dev-only-access-secret-not-for-production-use';
const DEV_FALLBACK_REFRESH_SECRET = 'bolkhata-dev-only-refresh-secret-not-for-production-use';

function resolveSecret(envKey: 'JWT_ACCESS_SECRET' | 'JWT_REFRESH_SECRET', devFallback: string): string {
  const value = process.env[envKey];
  if (value && value.trim().length > 0) {
    if (process.env.NODE_ENV === 'production' && value.length < 32) {
      throw new Error(`${envKey} must be at least 32 characters in production`);
    }
    return value;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${envKey} is required in production`);
  }

  return devFallback;
}

function getAccessSecret(): string {
  return resolveSecret('JWT_ACCESS_SECRET', DEV_FALLBACK_ACCESS_SECRET);
}

function getRefreshSecret(): string {
  return resolveSecret('JWT_REFRESH_SECRET', DEV_FALLBACK_REFRESH_SECRET);
}

function getAccessTtl(): SignOptions['expiresIn'] {
  return (process.env.JWT_ACCESS_EXPIRES_IN ?? '15m') as SignOptions['expiresIn'];
}

function getRefreshTtl(): SignOptions['expiresIn'] {
  return (process.env.JWT_REFRESH_EXPIRES_IN ?? '7d') as SignOptions['expiresIn'];
}

export function signAccessToken(claims: TokenClaims): string {
  return jwt.sign(
    {
      userId: claims.userId,
      tenantId: claims.tenantId,
      role: claims.role,
      phone: claims.phone,
      tokenType: 'access',
    },
    getAccessSecret(),
    { expiresIn: getAccessTtl() },
  );
}

export function signRefreshToken(claims: TokenClaims): string {
  return jwt.sign(
    {
      userId: claims.userId,
      tenantId: claims.tenantId,
      role: claims.role,
      phone: claims.phone,
      tokenType: 'refresh',
    },
    getRefreshSecret(),
    { expiresIn: getRefreshTtl() },
  );
}

export function signTokenPair(claims: TokenClaims): TokenPair {
  return {
    accessToken: signAccessToken(claims),
    refreshToken: signRefreshToken(claims),
    expiresIn: String(getAccessTtl()),
  };
}

function parseVerifiedPayload(
  decoded: string | jwt.JwtPayload,
  expectedType: 'access' | 'refresh',
): VerifiedTokenPayload {
  if (typeof decoded === 'string') {
    throw new Error('Malformed JWT payload');
  }

  const { userId, tenantId, role, phone, tokenType, iat, exp } = decoded;
  if (
    tokenType !== expectedType ||
    typeof userId !== 'string' ||
    typeof tenantId !== 'string' ||
    (role !== 'owner' && role !== 'customer') ||
    typeof phone !== 'string'
  ) {
    throw new Error(`Invalid ${expectedType} token claims`);
  }

  return { userId, tenantId, role, phone, tokenType, iat, exp };
}

export function verifyAccessToken(token: string): VerifiedTokenPayload {
  const decoded = jwt.verify(token, getAccessSecret());
  return parseVerifiedPayload(decoded, 'access');
}

export function verifyRefreshToken(token: string): VerifiedTokenPayload {
  const decoded = jwt.verify(token, getRefreshSecret());
  return parseVerifiedPayload(decoded, 'refresh');
}
