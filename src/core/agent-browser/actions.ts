import type { AgentBrowserApi, BrowserAction, ElementTarget, ViewportMode } from '../../platform/agent-browser.js';
import type { Loose } from '../untrusted.js';
import { AccessError, type BrowserAccess } from './access.js';

const selectorProp = { type: 'string', minLength: 1, maxLength: 1000, description: 'CSS selector. Uses the first visible match in the main document.' };
const refProp = { type: 'integer', minimum: 1, description: 'Element number [ref] from the latest browser_read call.' };
const textProp = { type: 'string', minLength: 1, maxLength: 300, description: 'Visible label or text of the element.' };
const targetProps = { selector: selectorProp, ref: refProp, text: textProp };
const schema = (properties: Loose, ...required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });

export const actionTools = [
  { name: 'browser_click', description: 'Click a visible element by ref (from browser_read), visible text, or CSS selector.', inputSchema: schema(targetProps) },
  { name: 'browser_type', description: 'Replace the text in a visible input or textarea (by ref, label text, or selector) and fire input and change events. Passwords are excluded.',
    inputSchema: schema({ ...targetProps, value: { type: 'string', maxLength: 10000, description: 'Text to type into the field.' } }, 'value') },
  { name: 'browser_scroll', description: 'Scroll the page or a container vertically by y pixels. Negative moves up.',
    inputSchema: schema({ ...targetProps, y: { type: 'integer', minimum: -100000, maximum: 100000 } }, 'y') },
  { name: 'browser_wait', description: 'Wait for a visible element (by ref, text, or selector). Default timeout is 5000 ms.',
    inputSchema: schema({ ...targetProps, timeoutMs: { type: 'integer', minimum: 1, maximum: 15000 } }) },
  { name: 'browser_press', description: 'Press a keyboard key (e.g. Enter, Escape, Tab, ArrowDown) on an optional target element or the focused element.',
    inputSchema: schema({ ...targetProps, key: { type: 'string', minLength: 1, maxLength: 40 } }, 'key') },
  { name: 'browser_select', description: 'Choose an option in a visible <select> dropdown by option value or visible label.',
    inputSchema: schema({
      ...targetProps,
      value: { type: 'string', maxLength: 500, description: 'Option value attribute.' },
      label: { type: 'string', maxLength: 500, description: 'Visible option text.' },
    }) },
  { name: 'browser_hover', description: 'Hover over a visible element (fires pointer and mouse hover events).', inputSchema: schema(targetProps) },
  { name: 'browser_resize', description: 'Fit a phone (390x844), tablet (768x1024), or desktop (1280x800) viewport inside the panel, or restore the full panel.',
    inputSchema: schema({ mode: { type: 'string', enum: ['phone', 'tablet', 'desktop', 'panel'] } }, 'mode') },
];

function parseTarget(args: Loose, required: boolean): ElementTarget {
  const target: ElementTarget = {};
  if (args.ref !== undefined) {
    if (typeof args.ref !== 'number' || !Number.isInteger(args.ref) || args.ref < 1) {
      throw new AccessError('Provide a positive integer ref from browser_read.');
    }
    target.ref = args.ref;
  } else if (args.selector !== undefined) {
    if (typeof args.selector !== 'string' || !args.selector.trim() || args.selector.length > 1000) {
      throw new AccessError('Provide a CSS selector of 1–1000 characters.');
    }
    target.selector = args.selector;
  } else if (args.text !== undefined) {
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 300) {
      throw new AccessError('Provide visible text of 1–300 characters.');
    }
    target.text = args.text;
  } else if (required) {
    throw new AccessError('Provide one of ref, selector, or text to identify the element.');
  }
  return target;
}

const VIEWPORTS: ViewportMode[] = ['phone', 'tablet', 'desktop', 'panel'];

function parse(name: string, args: Loose): BrowserAction {
  switch (name) {
    case 'browser_click': return { kind: 'click', ...parseTarget(args, true) };
    case 'browser_wait': return { kind: 'wait', ...parseTarget(args, true) };
    case 'browser_hover': return { kind: 'hover', ...parseTarget(args, true) };
    case 'browser_type': {
      const value = args.value ?? args.textValue;
      // Backward compatibility: if caller passed { selector, text } where text is typed content
      const legacyText = args.value === undefined && args.selector !== undefined && typeof args.text === 'string' ? args.text : undefined;
      const textValue = typeof value === 'string' ? value : legacyText;
      if (typeof textValue !== 'string' || textValue.length > 10000) {
        throw new AccessError('Provide text value of at most 10000 characters.');
      }
      const targetArgs = legacyText !== undefined ? { selector: args.selector, ref: args.ref } : args;
      return { kind: 'type', ...parseTarget(targetArgs, true), textValue };
    }
    case 'browser_scroll': {
      const y = args.y;
      if (typeof y !== 'number' || !Number.isInteger(y) || Math.abs(y) > 100000) {
        throw new AccessError('Provide a whole number of pixels between -100000 and 100000.');
      }
      return { kind: 'scroll', y, ...parseTarget(args, false) };
    }
    case 'browser_press':
      if (typeof args.key !== 'string' || !args.key.trim() || args.key.length > 40) {
        throw new AccessError('Provide a keyboard key name (1–40 characters).');
      }
      return { kind: 'press', key: args.key, ...parseTarget(args, false) };
    case 'browser_select': {
      if (typeof args.value !== 'string' && typeof args.label !== 'string') {
        throw new AccessError('Provide either option value or visible label.');
      }
      return {
        kind: 'select',
        ...parseTarget(args, true),
        ...(typeof args.value === 'string' ? { value: args.value } : {}),
        ...(typeof args.label === 'string' ? { label: args.label } : {}),
      };
    }
    case 'browser_resize':
      if (!VIEWPORTS.includes(args.mode as ViewportMode)) {
        throw new AccessError('Choose phone, tablet, desktop, or panel.');
      }
      return { kind: 'resize', mode: args.mode as ViewportMode };
    default: throw new AccessError('Unknown action.');
  }
}

const errors = new Map([
  ['missing', 'Element not found. Check the selector, text, or ref, or use browser_wait.'],
  ['stale', 'That element ref is no longer valid. Call browser_read again to get fresh refs.'],
  ['invalid', 'Invalid CSS selector or target.'],
  ['hidden', 'The element is hidden.'],
  ['disabled', 'The element is disabled.'],
  ['editable', 'Choose an editable text field or <select> element (passwords are excluded).'],
  ['option_missing', 'Dropdown option not found. Check the value or visible label.'],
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
      if (left <= 0) throw new AccessError(`No visible element matched within ${timeout} ms.`);
      await op.until(new Promise<void>(resolve => setTimeout(resolve, Math.min(left, 120))));
    }
  }, signal);
  const { value } = result.answer;
  if (action.kind === 'resize' && /^\d+x\d+$/.test(value)) return { ...result, message: 'Viewport: ' + value };
  if (value !== 'ok') throw new AccessError(errors.get(value) ?? 'The page could not complete the action.');
  return { ...result, message: action.kind === 'wait' ? 'Element visible.' : 'Action completed.' };
}
