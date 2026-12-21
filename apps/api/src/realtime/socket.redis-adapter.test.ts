/**
 * Integration tests for multi-replica Socket.IO delivery via @socket.io/redis-adapter
 * and background worker emissions via @socket.io/redis-emitter (Issue #1867).
 */

import { EventEmitter } from 'events';
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { io as ioClient, Socket as ClientSocket } from 'socket.io-client';

type SubscribeCallback = (err: null, count: number) => void;

function extractCallback(args: unknown[]): SubscribeCallback | undefined {
  const last = args[args.length - 1];
  return typeof last === 'function' ? (args.pop() as SubscribeCallback) : undefined;
}

function patternToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

class InMemoryRedisBroker {
  private readonly clients = new Set<FakeIORedis>();

  register(client: FakeIORedis): void {
    this.clients.add(client);
  }

  unregister(client: FakeIORedis): void {
    this.clients.delete(client);
  }

  publish(channel: string, message: string | Buffer): number {
    const msgBuf = Buffer.isBuffer(message) ? message : Buffer.from(String(message));
    const msgStr = msgBuf.toString();
    const chBuf = Buffer.from(channel);
    let receivers = 0;

    for (const client of this.clients) {
      if (client.hasSubscription(channel)) {
        receivers += 1;
        queueMicrotask(() => {
          client.emit('messageBuffer', chBuf, msgBuf);
          client.emit('message', channel, msgStr);
        });
      }
      for (const pattern of client.matchingPatterns(channel)) {
        receivers += 1;
        queueMicrotask(() => {
          client.emit('pmessageBuffer', Buffer.from(pattern), chBuf, msgBuf);
          client.emit('pmessage', pattern, channel, msgStr);
        });
      }
    }

    return receivers;
  }
}

class FakeIORedis extends EventEmitter {
  private readonly subscriptions = new Set<string>();
  private readonly patternSubscriptions = new Set<string>();

  constructor(private readonly broker: InMemoryRedisBroker) {
    super();
    this.broker.register(this);
    queueMicrotask(() => {
      this.emit('connect');
      this.emit('ready');
    });
  }

  duplicate(): FakeIORedis {
    return new FakeIORedis(this.broker);
  }

  hasSubscription(channel: string): boolean {
    return this.subscriptions.has(channel);
  }

  matchingPatterns(channel: string): string[] {
    const matches: string[] = [];
    for (const pattern of this.patternSubscriptions) {
      if (patternToRegex(pattern).test(channel)) {
        matches.push(pattern);
      }
    }
    return matches;
  }

  private updateSubscriptions(
    targetSet: Set<string>,
    add: boolean,
    args: unknown[]
  ): Promise<number> {
    const cb = extractCallback(args);
    for (const item of args.flat()) {
      if (add) {
        targetSet.add(String(item));
      } else {
        targetSet.delete(String(item));
      }
    }
    const count = this.subscriptions.size + this.patternSubscriptions.size;
    if (cb) cb(null, count);
    return Promise.resolve(count);
  }

  subscribe(...args: unknown[]): Promise<number> {
    return this.updateSubscriptions(this.subscriptions, true, args);
  }

  unsubscribe(...args: unknown[]): Promise<number> {
    return this.updateSubscriptions(this.subscriptions, false, args);
  }

  psubscribe(...args: unknown[]): Promise<number> {
    return this.updateSubscriptions(this.patternSubscriptions, true, args);
  }

  punsubscribe(...args: unknown[]): Promise<number> {
    return this.updateSubscriptions(this.patternSubscriptions, false, args);
  }

  publish(channel: string, message: string | Buffer): Promise<number> {
    return Promise.resolve(this.broker.publish(channel, message));
  }

  quit(): Promise<'OK'> {
    this.subscriptions.clear();
    this.patternSubscriptions.clear();
    this.broker.unregister(this);
    return Promise.resolve('OK');
  }

  disconnect(): void {
    this.subscriptions.clear();
    this.patternSubscriptions.clear();
    this.broker.unregister(this);
  }
}

const sharedBroker = new InMemoryRedisBroker();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(() => new FakeIORedis(sharedBroker)),
}));

jest.mock('@health-watchers/config', () => ({
  config: {
    jwt: {
      accessTokenSecret: 'test-access-secret-32-chars-long!!',
      refreshTokenSecret: 'test-refresh-secret-32-chars-long!',
      tempTokenSecret: 'test-temp-secret-32-chars-long!!!!',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    },
    webUrl: 'http://localhost:3000',
    nodeEnv: 'test',
    mongoUri: '',
  },
}));

jest.mock('@api/services/cache.service', () => {
  const store = new Map<string, unknown>();
  return {
    cache: {
      get: async (key: string) => (store.has(key) ? store.get(key) : null),
      set: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      del: async (key: string) => {
        store.delete(key);
      },
    },
  };
});

import IORedis from 'ioredis';
import {
  closeSocket,
  emitAppointmentUpdate,
  emitToClinic,
  emitToUser,
  initSocket,
  initSocketEmitter,
} from './socket';
import { signAccessToken, TokenPayload } from '../modules/auth/token.service';

const CLINIC_A = 'clinic-alpha';
const CLINIC_B = 'clinic-beta';
const USER_A: TokenPayload = { userId: 'user-a1', role: 'DOCTOR', clinicId: CLINIC_A };
const USER_B: TokenPayload = { userId: 'user-b1', role: 'DOCTOR', clinicId: CLINIC_B };

function waitForConnect(socket: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
}

function waitForEvent<T = unknown>(socket: ClientSocket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for event "${event}"`)),
      3000
    );
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function createReplicaServer(): Promise<{
  httpServer: HttpServer;
  ioServer: SocketIOServer;
  url: string;
  pub: FakeIORedis;
  sub: FakeIORedis;
}> {
  const httpServer = createServer();
  const ioServer = new SocketIOServer(httpServer, {
    transports: ['websocket'],
  });
  const pub = new FakeIORedis(sharedBroker);
  const sub = pub.duplicate();
  ioServer.adapter(createAdapter(pub as never, sub as never));

  ioServer.on('connection', (socket) => {
    const { clinicId, userId, appointmentId } = socket.handshake.auth as {
      clinicId?: string;
      userId?: string;
      appointmentId?: string;
    };
    if (clinicId) socket.join(`clinic:${clinicId}`);
    if (userId) socket.join(`user:${userId}`);
    if (appointmentId) socket.join(`appointment:${appointmentId}`);
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(0, () => resolve());
  });
  const port = (httpServer.address() as AddressInfo).port;
  return { httpServer, ioServer, url: `http://localhost:${port}`, pub, sub };
}

describe('Socket.IO Redis adapter & worker Redis emitter', () => {
  const clients: ClientSocket[] = [];

  afterEach(async () => {
    clients.splice(0).forEach((c) => c.disconnect());
    await closeSocket();
    delete process.env.REDIS_URL;
  });

  it('delivers events across replicas via Redis adapter while preserving clinic isolation', async () => {
    const replicaA = await createReplicaServer();
    const replicaB = await createReplicaServer();

    try {
      const clientOnA = ioClient(replicaA.url, {
        transports: ['websocket'],
        auth: { clinicId: CLINIC_A, userId: 'u-a' },
      });
      const clientOnB = ioClient(replicaB.url, {
        transports: ['websocket'],
        auth: { clinicId: CLINIC_A, userId: 'u-b' },
      });
      const otherClinicOnB = ioClient(replicaB.url, {
        transports: ['websocket'],
        auth: { clinicId: CLINIC_B, userId: 'u-other' },
      });
      clients.push(clientOnA, clientOnB, otherClinicOnB);

      await Promise.all([
        waitForConnect(clientOnA),
        waitForConnect(clientOnB),
        waitForConnect(otherClinicOnB),
      ]);

      const receivedOnB = waitForEvent(clientOnB, 'lab:resulted');
      let leakedToOtherClinic = false;
      otherClinicOnB.on('lab:resulted', () => {
        leakedToOtherClinic = true;
      });

      replicaA.ioServer.to(`clinic:${CLINIC_A}`).emit('lab:resulted', { resultId: 'lab-123' });

      await expect(receivedOnB).resolves.toEqual({ resultId: 'lab-123' });
      await new Promise((r) => setTimeout(r, 80));
      expect(leakedToOtherClinic).toBe(false);

      const userMsgPromise = waitForEvent(clientOnB, 'notification:new');
      replicaA.ioServer.to('user:u-b').emit('notification:new', { id: 'notif-1' });
      await expect(userMsgPromise).resolves.toEqual({ id: 'notif-1' });
    } finally {
      await new Promise<void>((resolve) => replicaA.ioServer.close(() => resolve()));
      await new Promise<void>((resolve) => replicaB.ioServer.close(() => resolve()));
      await Promise.all([
        replicaA.pub.quit(),
        replicaA.sub.quit(),
        replicaB.pub.quit(),
        replicaB.sub.quit(),
      ]);
    }
  });

  it('attaches Redis adapter in initSocket and delivers worker emitter events across replicas', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';

    // Replica 1 initialised via production initSocket()
    const httpServerA = createServer();
    initSocket(httpServerA);
    await new Promise<void>((resolve) => httpServerA.listen(0, () => resolve()));
    const urlA = `http://localhost:${(httpServerA.address() as AddressInfo).port}`;

    // Replica 2 sharing the same Redis pub/sub bus
    const replicaB = await createReplicaServer();

    try {
      const clientA = ioClient(urlA, {
        transports: ['websocket'],
        auth: { token: signAccessToken(USER_A) },
        extraHeaders: { origin: 'http://localhost:3000' },
      });
      const clientB = ioClient(replicaB.url, {
        transports: ['websocket'],
        auth: { clinicId: CLINIC_A, userId: USER_B.userId, appointmentId: 'appt-99' },
      });
      clients.push(clientA, clientB);

      await Promise.all([waitForConnect(clientA), waitForConnect(clientB)]);
      // Ensure replica A's connection handler joined rooms
      await new Promise((r) => setTimeout(r, 50));

      // Event emitted on initSocket() replica A reaches client on replica B
      const crossReplicaPromise = waitForEvent(clientB, 'patient:created');
      emitToClinic(CLINIC_A, 'patient:created', { patientId: 'pat-1' });
      await expect(crossReplicaPromise).resolves.toEqual({ patientId: 'pat-1' });

      // Simulate separate worker process: close local HTTP/Socket.IO server,
      // then initialise standalone Redis emitter and emit to replica B.
      clients.shift()?.disconnect();
      await closeSocket();
      await new Promise<void>((resolve) => httpServerA.close(() => resolve()));

      const emitter = initSocketEmitter('redis://localhost:6379');
      expect(emitter).not.toBeNull();
      expect(IORedis).toHaveBeenCalled();

      const workerClinicEvent = waitForEvent(clientB, 'appointment:reminder');
      emitToClinic(CLINIC_A, 'appointment:reminder', { count: 2 });
      await expect(workerClinicEvent).resolves.toEqual({ count: 2 });

      const workerUserEvent = waitForEvent(clientB, 'notification:new');
      emitToUser(USER_B.userId, 'notification:new', { id: 'worker-notif' });
      await expect(workerUserEvent).resolves.toEqual({ id: 'worker-notif' });

      const workerApptEvent = waitForEvent(clientB, 'appointment:checked-in');
      emitAppointmentUpdate('appt-99', 'appointment:checked-in', { status: 'checked_in' });
      await expect(workerApptEvent).resolves.toEqual({ status: 'checked_in' });
    } finally {
      await new Promise<void>((resolve) => replicaB.ioServer.close(() => resolve()));
      await Promise.all([replicaB.pub.quit(), replicaB.sub.quit()]);
    }
  });

  it('skips Redis emitter initialization when REDIS_URL is unset and keeps emits safe', () => {
    delete process.env.REDIS_URL;

    expect(initSocketEmitter()).toBeNull();
    expect(() => emitToClinic(CLINIC_A, 'lab:resulted', { id: '1' })).not.toThrow();
    expect(() => emitToUser(USER_A.userId, 'notification:new', { id: '1' })).not.toThrow();
    expect(() => emitAppointmentUpdate('appt-1', 'appointment:updated', {})).not.toThrow();
  });
});
