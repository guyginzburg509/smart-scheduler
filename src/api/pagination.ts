import { z } from 'zod';
import { AppError } from '../errors.js';

/**
 * Cursor pagination (DESIGN.md §5). A cursor is a bookmark: the sort key of the last item of the
 * previous page, as base64url JSON. Clients treat it as opaque. No signature: a hand-made cursor can
 * only point inside data the caller can already read, and it only feeds a parameterized query.
 */
export const encodeCursor = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new AppError(400, 'invalid_cursor', 'cursor is not valid');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new AppError(400, 'invalid_cursor', 'cursor is not valid');
  return parsed.data;
}

export const RunCursor = z.strictObject({ d: z.int(), i: z.string().min(1).max(64) });
export const ScheduleCursor = z.strictObject({ i: z.string().min(1).max(64) });

export const PageQuery = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
};
