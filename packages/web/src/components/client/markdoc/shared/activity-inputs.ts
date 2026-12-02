type ActivityTextarea = Pick<HTMLTextAreaElement, 'value' | 'dataset' | 'getAttribute'>;

export function readActivityInputs(textareas: Iterable<ActivityTextarea>) {
  const fields = Array.from(textareas);
  return {
    inputs: fields.map(field => ({
      label: field.getAttribute('aria-label') || '',
      value: field.value.trim(),
    })),
    hasValue: fields.some(field => field.value.trim().length > 0),
    isOverLimit: fields.some(field => {
      const limit = field.dataset.maxCharacters;
      return limit !== undefined
        ? field.value.length > Number(limit)
        : field.getAttribute('aria-invalid') === 'true';
    }),
  };
}
