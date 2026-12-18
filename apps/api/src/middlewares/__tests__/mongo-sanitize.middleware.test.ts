import type { Request, Response } from 'express';
import { createMongoSanitizeMiddleware, setRequestQuery } from '../mongo-sanitize.middleware';

function createExpress5StyleRequest(
  initialQuery: Record<string, unknown>,
  body: Record<string, unknown> = {},
  params: Record<string, unknown> = {}
): Request {
  const proto = {};
  // Mimic Express 5 where `req.query` is a read-only getter on the prototype
  // that returns a fresh object on every access.
  Object.defineProperty(proto, 'query', {
    get() {
      return JSON.parse(JSON.stringify(initialQuery)) as Record<string, unknown>;
    },
    enumerable: true,
    configurable: true,
  });

  const req = Object.create(proto) as Request;
  req.body = body;
  req.params = params as Request['params'];
  return req;
}

describe('mongo-sanitize.middleware (Express 5 compatibility)', () => {
  it('sanitizes req.query without throwing on a getter-only req.query', () => {
    const req = createExpress5StyleRequest({
      filter: { $gt: '0' },
      $where: 'this.password',
      safe: 'value',
    });
    const res = {} as Response;
    const next = jest.fn();

    const middleware = createMongoSanitizeMiddleware({ replaceWith: '_' });
    expect(() => middleware(req, res, next)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);

    const query = req.query as Record<string, unknown>;
    expect(query).not.toHaveProperty('$where');
    expect(query).toHaveProperty('_where', 'this.password');
    expect(query).toHaveProperty('safe', 'value');
    expect(query.filter).not.toHaveProperty('$gt');
    expect(query.filter).toHaveProperty('_gt', '0');
  });

  it('sanitizes req.body and req.params in place', () => {
    const req = createExpress5StyleRequest(
      {},
      { user: { $ne: null }, 'a.b': 'dotted' },
      { id: '123', $bad: 'x' }
    );
    const res = {} as Response;
    const next = jest.fn();

    const middleware = createMongoSanitizeMiddleware({ replaceWith: '_' });
    middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body.user).not.toHaveProperty('$ne');
    expect(req.body.user).toHaveProperty('_ne', null);
    expect(req.body).not.toHaveProperty('a.b');
    expect(req.body).toHaveProperty('a_b', 'dotted');
    expect(req.params).not.toHaveProperty('$bad');
  });

  it('persists query updates across repeated req.query reads via setRequestQuery', () => {
    const req = createExpress5StyleRequest({ page: '1' });

    setRequestQuery(req, { page: 2, sanitized: true });

    expect(req.query).toEqual({ page: 2, sanitized: true });
    // Second read should return the overridden value rather than re-invoking the getter
    expect(req.query).toEqual({ page: 2, sanitized: true });
  });
});
