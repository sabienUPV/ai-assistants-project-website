import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Loader, LoaderContext } from 'astro/loaders';
import { parse } from 'csv-parse/sync';

export function mergeCsvRows(base: string, site: string): Record<string, string>[] {
  const rows = new Map<string, Record<string, string>>();
  for (const text of [base, site]) {
    const sourceRows = parse<Record<string, string>>(text, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
    for (const row of sourceRows) {
      if (!row.id) throw new Error('CSV row is missing an id');
      const merged = { ...rows.get(row.id), ...row };
      rows.delete(row.id);
      rows.set(row.id, merged);
    }
  }
  return [...rows.values()];
}

export function mergedCsvLoader(base: string, site: string): Loader {
  return {
    name: 'merged-csv-loader',
    async load(context: LoaderContext) {
      const basePath = fileURLToPath(new URL(base, context.config.root));
      const sitePath = fileURLToPath(new URL(site, context.config.root));

      async function reload() {
        const baseText = await fs.promises.readFile(basePath, 'utf8');
        let siteText: string;
        try {
          siteText = await fs.promises.readFile(sitePath, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          siteText = '';
        }
        const entries = await Promise.all(mergeCsvRows(baseText, siteText).map(async (row) => ({
          id: row.id,
          data: await context.parseData({ id: row.id, data: row }),
        })));
        context.store.clear();
        for (const entry of entries) context.store.set(entry);
      }

      await reload();
      if (context.watcher) {
        context.watcher.add([basePath, sitePath]);
        const onChange = (changedPath: string) => {
          if (changedPath === basePath || changedPath === sitePath) {
            reload().catch((error: unknown) => context.logger.error(String(error)));
          }
        };
        context.watcher.on('add', onChange);
        context.watcher.on('change', onChange);
        context.watcher.on('unlink', onChange);
      }
    },
  };
}
