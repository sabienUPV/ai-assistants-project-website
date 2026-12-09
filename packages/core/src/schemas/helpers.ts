import { z } from 'astro/zod';
import type { OptionsWithColumns } from 'csv-parse';

declare module 'zod/v4/core' {
  interface GlobalMeta {
    category?: boolean;
  }
}

const csvSchemaMetadata = z.object({
  skipRows: z.number().int().nonnegative().default(0),
  translateSkippedRows: z.union([z.boolean(), z.number().int().nonnegative(), z.array(z.number().int().nonnegative())]).default(false),
  headerMode: z.enum(['named', 'positional']).default('named'),
});

export type CsvSchemaMetadata = z.input<typeof csvSchemaMetadata>;

export function getCsvSchemaMetadata(schema: z.ZodObject) {
  return csvSchemaMetadata.parse(schema.meta() ?? {});
}

export function getCsvColumnNames(schema: z.ZodObject, headers: string[]): string[] {
  const names = new Map<string, string>();
  for (const [name, field] of Object.entries(schema.shape)) {
    names.set(name.trim().toLowerCase(), name);
    const csvHeader = field.meta()?.csvHeader;
    if (typeof csvHeader === 'string') names.set(csvHeader.trim().toLowerCase(), name);
  }
  return headers.map(header => names.get(header.trim().toLowerCase()) ?? header);
}

export function getCsvParserOptions(schema: z.ZodObject): OptionsWithColumns<Record<string, string>> {
  const { skipRows, headerMode } = getCsvSchemaMetadata(schema);
  if (headerMode === 'positional') {
    return { columns: schema.keyof().options, from: skipRows + 1 };
  }
  return {
    columns: headers => getCsvColumnNames(schema, headers),
    from: Math.max(1, skipRows),
  };
}

export function withMeta<T extends z.ZodType>(schema: T, meta: z.core.GlobalMeta): T {
  return schema.meta({ ...schema.meta(), ...meta });
}

export function commaSeparatedList(meta: z.core.GlobalMeta = {}) {
  return withMeta(
    z.string().transform((str) => str.split(',').map((s) => s.trim())),
    { separator: ', ', ...meta },
  );
}
