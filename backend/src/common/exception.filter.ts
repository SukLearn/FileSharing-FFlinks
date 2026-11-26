import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiError } from './api-error';

const STATUS_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

/**
 * Centralised error handling. Unknown errors never leak stack traces,
 * SQL, filesystem paths or other internals to clients.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    // Streaming responses (downloads) cannot be turned into JSON errors once
    // headers are out; abort the connection so the client sees a failure.
    if (res.headersSent) {
      res.destroy();
      return;
    }

    let status = 500;
    let body: Record<string, unknown> = { code: 'INTERNAL_ERROR', message: 'An internal error occurred.' };

    if (exception instanceof ApiError) {
      status = exception.getStatus();
      body = exception.getResponse() as Record<string, unknown>;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      const message =
        typeof response === 'string'
          ? response
          : typeof (response as { message?: unknown }).message === 'string'
            ? (response as { message: string }).message
            : exception.message;
      body = { code: STATUS_CODES[status] ?? 'ERROR', message };
    } else if (isBodyParserError(exception)) {
      status = exception.status;
      body =
        exception.type === 'entity.too.large'
          ? { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' }
          : { code: 'INVALID_BODY', message: 'Request body could not be parsed.' };
    } else {
      this.logger.error(
        `Unhandled error on ${req.method} ${req.path}: ${(exception as Error)?.message ?? exception}`,
        (exception as Error)?.stack,
      );
    }

    if (status === 429 && typeof body.retryAfterSeconds === 'number') {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(body.retryAfterSeconds))));
    }
    res.removeHeader('Content-Disposition');
    res.removeHeader('Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json({ error: body });
  }
}

function isBodyParserError(e: unknown): e is { status: number; type: string } {
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof (e as { status?: unknown }).status === 'number' &&
    typeof (e as { type?: unknown }).type === 'string'
  );
}
