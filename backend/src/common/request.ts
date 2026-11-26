import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { Role } from '../generated/prisma/enums';

export interface AuthUser {
  id: string;
  username: string;
  email: string;
  role: Role;
}

/** Express request enriched by the session middleware. */
export interface AppRequest extends Request {
  user?: AuthUser;
  sessionId?: string;
  clientIp: string;
}

/** Normalised client IP ("::ffff:1.2.3.4" -> "1.2.3.4"). Honours `trust proxy`. */
export function resolveClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser | null => {
  return ctx.switchToHttp().getRequest<AppRequest>().user ?? null;
});

export const ClientIp = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  return ctx.switchToHttp().getRequest<AppRequest>().clientIp;
});

/** Converts Prisma BigInt byte counts for JSON output (safe below 2^53). */
export function num(value: bigint | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'bigint' ? Number(value) : value;
}

/** Recursively converts BigInt values so objects can be stored as JSON. */
export function jsonSafe<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
}
