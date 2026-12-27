import { field, str } from '../untrusted.js';

/** Code of an error that came from the platform, or ''. */
export const errorCode = (error: unknown): string => error instanceof Error ? str((error as Error & { code?: unknown }).code) : str(field(error, 'code'));
