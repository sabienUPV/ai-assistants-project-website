export function formatDuration(start: number): string {
  const elapsed = performance.now() - start;
  return elapsed < 1000 ? `${Math.round(elapsed)}ms` : `${(elapsed / 1000).toFixed(1)}s`;
}

export function preview(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > 65 ? `${normalized.slice(0, 62)}...` : normalized;
}

export function previewPair(source: string, target: string): string {
  return `${JSON.stringify(preview(source))} -> ${JSON.stringify(preview(target))}`;
}
