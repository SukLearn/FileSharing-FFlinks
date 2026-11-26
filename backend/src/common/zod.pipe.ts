import { PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';
import { Errors } from './api-error';

/** Validates and strips request input against a zod schema. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value ?? {});
    if (!result.success) {
      throw Errors.validation('Request validation failed.', {
        issues: result.error.issues.slice(0, 20).map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    return result.data;
  }
}
