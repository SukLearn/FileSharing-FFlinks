import { z } from 'zod';

export const visibilitySchema = z.enum(['PUBLIC', 'PRIVATE']);
export const retentionSchema = z.enum(['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1']);

export const initUploadSchema = z.object({
  filename: z.string().min(1).max(1024),
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  visibility: visibilitySchema,
  retention: retentionSchema.optional(),
  description: z.string().max(2000).nullish(),
});
export type InitUploadInput = z.infer<typeof initUploadSchema>;

export const replacementInitSchema = z.object({
  filename: z.string().min(1).max(1024),
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type ReplacementInitInput = z.infer<typeof replacementInitSchema>;
