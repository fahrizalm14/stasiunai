import { estimateTokens } from '../core/memory/limits.js';
import { APP_NOTE } from '../core/memory/prefix.js';

/** Only count what the app sends. CLI history, tool definitions and replies are outside this estimate. */
export function estimatePrompt(prompt: string, prefix: string, extensions: string, device: string, request: string) {
  const instructions = prefix.startsWith(APP_NOTE) ? APP_NOTE : '';
  const context = prefix.slice(instructions.length);
  const extra = prompt.length - prefix.length - extensions.length - device.length - request.length;
  return {
    total: estimateTokens(prompt),
    parts: {
      instructions: estimateTokens(instructions),
      context: estimateTokens(context),
      extensions: estimateTokens(extensions),
      device: estimateTokens(device),
      request: estimateTokens(request),
      // Session notes, plan instructions and separators.
      session: Math.ceil(extra / 4),
    },
  };
}

// Link counts to the exact usage report shown in the meter without retaining prompt text.
export const promptEstimates = new WeakMap<object, ReturnType<typeof estimatePrompt>>();
