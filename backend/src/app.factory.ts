import { LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { SessionMiddleware } from './auth/session.middleware';
import { ApiExceptionFilter } from './common/exception.filter';
import type { AppRequest } from './common/request';
import { AppConfig } from './config/app-config';
import { CsrfMiddleware } from './security/csrf.middleware';
import { RequestThrottleMiddleware } from './security/request-throttle.middleware';

const LOG_LEVELS: Record<AppConfig['logLevel'], LogLevel[]> = {
  error: ['fatal', 'error'],
  warn: ['fatal', 'error', 'warn'],
  info: ['fatal', 'error', 'warn', 'log'],
  debug: ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'],
};

/**
 * Builds the HTTP application. Shared by main.ts and the e2e tests so both
 * run the exact same middleware chain.
 */
export async function createApp(config: AppConfig): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config), {
    bodyParser: false,
    logger: LOG_LEVELS[config.logLevel],
  });

  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"] },
      },
      crossOriginResourcePolicy: { policy: 'same-origin' },
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: config.cookieSecure ? { maxAge: 31_536_000, includeSubDomains: false } : false,
    }),
  );
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(cookieParser());

  // Order matters: throttle (also resolves client IP) -> body -> session -> CSRF.
  const throttle = app.get(RequestThrottleMiddleware);
  const session = app.get(SessionMiddleware);
  const csrf = app.get(CsrfMiddleware);
  app.use((req: Request, res: Response, next: NextFunction) => throttle.use(req as AppRequest, res, next));
  // Only JSON bodies are parsed (64 KB max); upload chunks stay raw streams.
  app.use(express.json({ limit: '64kb', type: ['application/json'] }));
  app.use((req: Request, res: Response, next: NextFunction) => void session.use(req as AppRequest, res, next));
  app.use((req: Request, res: Response, next: NextFunction) => csrf.use(req as AppRequest, res, next));

  app.setGlobalPrefix('api');
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableShutdownHooks();
  return app;
}
