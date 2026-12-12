import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types';
import { isCanonicalUuid } from './ids';

/** Route middleware: validate ids on the matched route before domain/database access. */
export const uuidParams = (...names: string[]): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (names.some((name) => !isCanonicalUuid(c.req.param(name)))) return c.notFound();
  await next();
};
