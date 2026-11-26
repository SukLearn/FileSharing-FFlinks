import { HttpException } from '@nestjs/common';

/**
 * Application error with a stable machine-readable code.
 * Response shape: { "error": { "code": "...", "message": "...", ...extra } }
 */
export class ApiError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super({ code, message, ...extra }, status);
  }
}

/** Generic message deliberately identical for "missing" and "not allowed". */
export const NOT_FOUND_MESSAGE = 'The requested resource does not exist or you do not have access to it.';

export const Errors = {
  notFound: () => new ApiError(404, 'NOT_FOUND', NOT_FOUND_MESSAGE),
  unauthenticated: () => new ApiError(401, 'UNAUTHENTICATED', 'You must be signed in to do this.'),
  forbidden: (message = 'You are not allowed to perform this action.') =>
    new ApiError(403, 'FORBIDDEN', message),
  validation: (message: string, extra: Record<string, unknown> = {}) =>
    new ApiError(400, 'VALIDATION_FAILED', message, extra),
  conflict: (code: string, message: string, extra: Record<string, unknown> = {}) =>
    new ApiError(409, code, message, extra),
  rateLimited: (retryAfterSeconds: number) =>
    new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please wait before trying again.', {
      retryAfterSeconds,
    }),
};
