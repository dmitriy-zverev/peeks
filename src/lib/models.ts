/**
 * Free OpenCode catalog models use a `-free` suffix (opencode/opencode-go) or
 * a `:free` suffix (OpenRouter, e.g. google/gemma-4-31b-it:free).
 */
export function isFreeModel(modelId: string): boolean {
  const id = modelId.trim();
  if (!id) return false;
  return /(?:^|[-/:])free$/i.test(id);
}
