/**
 * Dynamic import for specifiers TypeScript cannot resolve, such as `../../src/app.js?codex-regression`
 * (a query string picks a fresh module instance) or a computed agent path.
 *
 * Keep this file in `tests/ui/`: relative specifiers resolve from the calling module's folder,
 * so the path must match the one the test file would use directly.
 * The caller states the module shape through `T`; the import itself is not checked.
 */
export function importModule<T>(specifier: string): Promise<T> {
  return import(specifier) as Promise<T>;
}
