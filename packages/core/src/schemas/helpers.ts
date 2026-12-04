import { z } from 'astro/zod';

export function withMeta<T extends z.ZodType>(schema: T, meta: z.core.GlobalMeta): T {
  return schema.meta({ ...schema.meta(), ...meta });
}

export function commaSeparatedList(meta: z.core.GlobalMeta = {}) {
  return withMeta(
    z.string().transform((str) => str.split(',').map((s) => s.trim())),
    { separator: ', ', ...meta },
  );
}
