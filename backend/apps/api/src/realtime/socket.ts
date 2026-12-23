import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type ServerOptions, type Socket } from 'socket.io';
import { logger } from '../config/logger.js';
import type { UserRole } from '../core/tenantContext.js';
import { verifyAccessToken } from '../modules/auth/jwt.service.js';

export type CommandStatusState =
  | 'listening'
  | 'understanding'
  | 'ready_to_confirm'
  | 'done'
  | 'failed'
  | 'expired';

export interface CommandStatusPayload {
  readonly commandId: string;
  readonly status: CommandStatusState;
  readonly requestId?: string;
  readonly message?: string;
  readonly data?: unknown;
  readonly timestamp?: string;
}

export interface CustomerNotificationPayload {
  readonly type: string;
  readonly title?: string;
  readonly message: string;
  readonly data?: unknown;
  readonly timestamp?: string;
}

export interface SocketUser {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: UserRole;
  readonly phone: string;
}

export interface RealtimeEmitter {
  emitCommandStatus(tenantId: string, payload: CommandStatusPayload): void;
  emitCustomerNotification(customerPhone: string, payload: CustomerNotificationPayload): void;
}

export interface RealtimeHubOptions {
  readonly corsOrigin?: string | string[];
  readonly serverOptions?: Partial<ServerOptions>;
}

function extractHandshakeToken(socket: Socket): string | null {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim().length > 0) {
    return authToken.startsWith('Bearer ')
      ? authToken.slice('Bearer '.length).trim()
      : authToken.trim();
  }

  const headerAuth = socket.handshake.headers.authorization;
  if (typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')) {
    const token = headerAuth.slice('Bearer '.length).trim();
    return token.length > 0 ? token : null;
  }

  return null;
}

export function tenantRoom(tenantId: string): string {
  return `tenant:${tenantId}`;
}

export function customerRoom(customerPhone: string): string {
  return `customer:${customerPhone}`;
}

export class RealtimeHub implements RealtimeEmitter {
  readonly io: SocketIOServer;

  constructor(httpServer: HttpServer, options: RealtimeHubOptions = {}) {
    this.io = new SocketIOServer(httpServer, {
      cors: {
        origin: options.corsOrigin ?? process.env.WEB_URL ?? 'http://localhost:3000',
        credentials: true,
      },
      ...options.serverOptions,
    });

    this.configureAuthAndRooms();
  }

  private configureAuthAndRooms(): void {
    this.io.use((socket, next) => {
      const token = extractHandshakeToken(socket);
      if (!token) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      try {
        const verified = verifyAccessToken(token);
        const socketUser: SocketUser = {
          userId: verified.userId,
          tenantId: verified.tenantId,
          role: verified.role,
          phone: verified.phone,
        };
        socket.data.user = socketUser;
        next();
      } catch {
        next(new Error('INVALID_TOKEN'));
      }
    });

    this.io.on('connection', (socket) => {
      const user = socket.data.user as SocketUser | undefined;
      if (!user) {
        socket.disconnect(true);
        return;
      }

      // Strictly bind room membership from verified JWT claims only.
      // Client-supplied room names are never accepted.
      if (user.role === 'owner') {
        const room = tenantRoom(user.tenantId);
        void socket.join(room);
        logger.debug({ userId: user.userId, room }, 'Owner socket joined tenant room');
      } else if (user.role === 'customer') {
        const room = customerRoom(user.phone);
        void socket.join(room);
        logger.debug({ userId: user.userId, room }, 'Customer socket joined customer room');
      }
    });
  }

  emitCommandStatus(tenantId: string, payload: CommandStatusPayload): void {
    const eventPayload: CommandStatusPayload = {
      ...payload,
      timestamp: payload.timestamp ?? new Date().toISOString(),
    };
    this.io.to(tenantRoom(tenantId)).emit('command:status', eventPayload);
  }

  emitCustomerNotification(customerPhone: string, payload: CustomerNotificationPayload): void {
    const eventPayload: CustomerNotificationPayload = {
      ...payload,
      timestamp: payload.timestamp ?? new Date().toISOString(),
    };
    this.io.to(customerRoom(customerPhone)).emit('customer:notification', eventPayload);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.io.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }
}
