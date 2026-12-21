import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Emitter } from '@socket.io/redis-emitter';
import IORedis from 'ioredis';
import { verifyAccessTokenAsync, TokenPayload } from '../modules/auth/token.service';
import { config } from '@health-watchers/config';
import { appConfig } from '../config/config.service';
import { createCorsOriginValidator, parseAllowedOrigins } from '../middlewares/cors.middleware';
import { CollaborationHandler } from './collaboration.handler';
import { PresenceHandler } from './presence.handler';
import logger from '../utils/logger';

import { env } from '@api/config/env';
let io: SocketIOServer | null = null;
let pubClient: IORedis | null = null;
let subClient: IORedis | null = null;
let emitterClient: IORedis | null = null;
let emitter: Emitter | null = null;

interface AuthenticatedSocket extends Socket {
  user: TokenPayload;
}

export interface InitSocketOptions {
  redisUrl?: string;
}

function createRedisClient(redisUrl: string, label: string): IORedis {
  const client = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
  client.on('error', (err: Error): void => {
    logger.error({ err: err.message, client: label }, 'Socket.IO Redis client error');
  });
  return client;
}

async function closeRedisClient(client: IORedis | null): Promise<void> {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

export function initSocket(
  httpServer: HttpServer,
  options?: InitSocketOptions
): SocketIOServer {
  const allowedOrigins = parseAllowedOrigins(config.webUrl);

  const server = new SocketIOServer(httpServer, {
    cors: {
      origin: createCorsOriginValidator({ allowedOrigins, source: 'socket' }),
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  // Redis adapter so events fan out across API replicas (Issues #1775, #1867)
  const redisUrl = options?.redisUrl?.trim() || process.env.REDIS_URL?.trim();
  if (redisUrl) {
    pubClient = createRedisClient(redisUrl, 'pub');
    subClient = pubClient.duplicate();
    subClient.on('error', (err: Error): void => {
      logger.error({ err: err.message, client: 'sub' }, 'Socket.IO Redis client error');
    });
    server.adapter(createAdapter(pubClient, subClient));
    logger.info('Socket.IO Redis adapter attached');
  }

  // JWT authentication middleware — checks signature, expiry and the denylist
  // so revoked (logged-out) tokens cannot open a realtime channel.
  server.use(async (socket: Socket, next: (err?: Error) => void): Promise<void> => {
    const authToken = socket.handshake.auth?.token;
    const headerAuth = socket.handshake.headers?.authorization;
    const token =
      typeof authToken === 'string' && authToken
        ? authToken
        : typeof headerAuth === 'string'
          ? headerAuth.replace('Bearer ', '')
          : '';

    if (!token) {
      next(new Error('Authentication required'));
      return;
    }

    const payload = await verifyAccessTokenAsync(token);
    if (!payload) {
      next(new Error('Invalid or expired token'));
      return;
    }

    // Attach user info to socket for use in handlers
    (socket as AuthenticatedSocket).user = payload;
    next();
  });

  server.on('connection', (socket: Socket): void => {
    const user = (socket as AuthenticatedSocket).user;
    const clinicRoom = `clinic:${user.clinicId}`;
    const userRoom = `user:${user.userId}`;

    socket.join(clinicRoom);
    socket.join(userRoom);

    logger.info(`User connected: ${user.userId} (socket: ${socket.id})`);

    // Appointment room handlers (ported from the removed SocketService, Issue #1775)
    socket.on('join_appointment', (appointmentId: string): void => {
      if (typeof appointmentId !== 'string' || !appointmentId) return;
      socket.join(`appointment:${appointmentId}`);
    });

    socket.on('leave_appointment', (appointmentId: string): void => {
      if (typeof appointmentId !== 'string' || !appointmentId) return;
      socket.leave(`appointment:${appointmentId}`);
    });

    // Register real-time collaboration handlers (Issue #1234)
    CollaborationHandler.registerHandlers(socket, user.userId, user.userName || user.email);

    // Register presence handlers (Issue #1234)
    PresenceHandler.registerHandlers(
      socket,
      user.userId,
      user.userName || user.email,
      user.clinicId
    );

    socket.on('disconnect', (): void => {
      socket.leave(clinicRoom);
      socket.leave(userRoom);
      logger.info(`User disconnected: ${user.userId} (socket: ${socket.id})`);
    });
  });

  io = server;
  return server;
}

/**
 * Initialises a standalone Socket.IO Redis emitter for worker processes that do
 * not run an HTTP / Socket.IO server (`apps/api/src/worker.ts`).
 */
export function initSocketEmitter(redisUrl?: string): Emitter | null {
  const resolvedUrl =
    redisUrl?.trim() ||
    process.env.REDIS_URL?.trim() ||
    (process.env.NODE_ENV === 'production' ? appConfig.redis.url : '');

  if (!resolvedUrl) {
    return null;
  }

  if (emitter) {
    return emitter;
  }

  emitterClient = createRedisClient(resolvedUrl, 'emitter');
  emitter = new Emitter(emitterClient);
  logger.info('Socket.IO Redis emitter initialized');
  return emitter;
}

export async function closeSocket(): Promise<void> {
  const currentIo = io;
  const currentPub = pubClient;
  const currentSub = subClient;
  const currentEmitterClient = emitterClient;

  io = null;
  pubClient = null;
  subClient = null;
  emitterClient = null;
  emitter = null;

  if (currentIo) {
    await new Promise<void>((resolve): void => {
      currentIo.close((): void => resolve());
    });
  }

  await Promise.all([
    closeRedisClient(currentPub),
    closeRedisClient(currentSub),
    closeRedisClient(currentEmitterClient),
  ]);
}

export function getIO(): SocketIOServer {
  if (!io) throw new Error('Socket.IO not initialised');
  return io;
}

function getBroadcastTarget(): SocketIOServer | Emitter | null {
  return io ?? emitter;
}

/** Emit an event scoped to a specific clinic room */
export function emitToClinic(clinicId: string, event: string, data: unknown): void {
  const target = getBroadcastTarget();
  if (!target) return;
  target.to(`clinic:${clinicId}`).emit(event, data);
}

/** Emit an event scoped to a specific user room */
export function emitToUser(userId: string, event: string, data: unknown): void {
  const target = getBroadcastTarget();
  if (!target) return;
  target.to(`user:${userId}`).emit(event, data);
}

/** Emit an event scoped to a specific appointment room */
export function emitAppointmentUpdate(
  appointmentId: string,
  event: string,
  data: unknown
): void {
  const target = getBroadcastTarget();
  if (!target) return;
  target.to(`appointment:${appointmentId}`).emit(event, data);
}
