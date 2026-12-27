import type { AgentBrowserApi, BrowserAction } from '../../platform/agent-browser.js';
import type { Loose } from '../untrusted.js';
import { AccessError, type BrowserAccess } from './access.js';

const selector = { type: 'string', minLength: 1, maxLength: 1000, description: 'CSS selector. Uses the first match in the main document.' };
const schema = (properties: Loose, ...required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });

export const actionTools = [
  { name: 'browser_click', description: 'Click a visible HTML element.', inputSchema: schema({ selector }, 'selector') },
  { name: 'browser_type', description: 'Replace the text in a visible input or textarea and fire input and change events. Passwords are excluded.',
    inputSchema: schema({ selector, text: { type: 'string', maxLength: 10000 } }, 'selector', 'text') },
  { name: 'browser_scroll', description: 'Scroll the page or a container vertically by y pixels. Negative moves up.',
    inputSchema: schema({ selector, y: { type: 'integer', minimum: -100000, maximum: 100000 } }, 'y') },
  { name: 'browser_wait', description: 'Wait for a visible element. Default timeout is 5000 ms.',
    inputSchema: schema({ selector, timeoutMs: { type: 'integer', minimum: 1, maximum: 15000 } }, 'selector') },
  { name: 'browser_resize', description: 'Fit a phone viewport (up to 390x844) inside the panel or restore the full panel.',
    inputSchema: schema({ mode: { type: 'string', enum: ['phone', 'panel'] } }, 'mode') },
];

function target(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) throw new AccessError('Provide a CSS selector of 1–1000 characters.');
  return value;
}

function parse(name: string, args: Loose): BrowserAction {
  switch (name) {
    case 'browser_click': return { kind: 'click', selector: target(args.selector) };
    case 'browser_wait': return { kind: 'wait', selector: target(args.selector) };
    case 'browser_type':
      if (typeof args.text !== 'string' || args.text.length > 10000) throw new AccessError('Provide text of at most 10000 characters.');
      return { kind: 'type', selector: target(args.selector), text: args.text };
    case 'browser_scroll': {
      const y = args.y;
      if (typeof y !== 'number' || !Number.isInteger(y) || Math.abs(y) > 100000) throw new AccessError('Provide a whole number of pixels between -100000 and 100000.');
      return { kind: 'scroll', y, ...(args.selector === undefined ? {} : { selector: target(args.selector) }) };
    }
    case 'browser_resize':
      if (args.mode !== 'phone' && args.mode !== 'panel') throw new AccessError('Choose phone or panel.');
      return { kind: 'resize', phone: args.mode === 'phone' };
    default: throw new AccessError('Unknown action.');
  }
}

const errors = new Map([
  ['missing', 'Element not found. Check the CSS selector or use browser_wait.'],
  ['invalid', 'Invalid CSS selector.'],
  ['hidden', 'The element is hidden.'],
  ['disabled', 'The element is disabled.'],
  ['editable', 'Choose an editable text field other than a password.'],
  ['rejected', 'The field rejected the text.'],
  ['unsupported', 'This element does not support the action.'],
]);

export async function runAction(access: BrowserAccess, api: AgentBrowserApi, name: string, args: Loose, signal: AbortSignal) {
  const action = parse(name, args);
  const timeout = args.timeoutMs === undefined ? 5000 : args.timeoutMs;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 15000) {
    throw new AccessError('Use a timeoutMs between 1 and 15000.');
  }
  const result = await access.use(async (id, op) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const answer = await op.until(api.action(id, action));
      if (action.kind !== 'wait' || !['missing', 'hidden'].includes(answer.value)) return answer;
      const left = deadline - Date.now();
      if (left <= 0) throw new AccessError(`No visible element matched the selector within ${timeout} ms.`);
      await op.until(new Promise<void>(resolve => setTimeout(resolve, Math.min(left, 120))));
    }
  }, signal);
  const { value } = result.answer;
  if (action.kind === 'resize' && /^\d+x\d+$/.test(value)) return { ...result, message: 'Viewport: ' + value };
  if (value !== 'ok') throw new AccessError(errors.get(value) ?? 'The page could not complete the action.');
  return { ...result, message: action.kind === 'wait' ? 'Element visible.' : 'Action completed.' };
}
