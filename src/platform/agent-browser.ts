// Tauri-only extension outside the host contract: agent access to the native Browser views.
// The native side (src-tauri/src/browser_agent.rs) enforces the same limits again.
import type { Platform } from './contract.js';

export interface AgentPageAnswer {
  /** Address of the document that was read. */
  url: string;
  value: string;
}

export type ViewportMode = 'panel' | 'phone' | 'tablet' | 'desktop';

export interface ElementTarget {
  selector?: string;
  ref?: number;
  text?: string;
}

export type BrowserAction =
  | ({ kind: 'click' | 'wait' | 'hover' } & ElementTarget)
  | ({ kind: 'type'; textValue: string } & ElementTarget)
  | ({ kind: 'scroll'; y: number } & ElementTarget)
  | ({ kind: 'press'; key: string } & ElementTarget)
  | ({ kind: 'select'; value?: string; label?: string } & ElementTarget)
  | { kind: 'resize'; mode: ViewportMode };

export interface AgentBrowserApi {
  action: (id: string, action: BrowserAction) => Promise<AgentPageAnswer>;
  /** Give the agent one view, limited to local servers and `origins`. `null` ends its access at once. */
  allow: (id: string, origins: string[] | null) => Promise<void>;
  /** Take the last page address that was refused because of these limits. */
  blocked: (id: string) => Promise<string | null>;
  read: (id: string) => Promise<AgentPageAnswer>;
  /** `byAgent` is false when the user collects the errors for a prompt; no agent access is needed then. */
  console: (id: string, byAgent: boolean) => Promise<AgentPageAnswer>;
  /** Failed network requests (fetch/XHR/resources) recorded for the current document. */
  network?: (id: string) => Promise<AgentPageAnswer>;
  /** Base64 JPEG of the visible part of the page. `byAgent` defaults to true. */
  screenshot: (id: string, byAgent?: boolean) => Promise<AgentPageAnswer>;
  /** User-driven element picker in the isolated content world. */
  pickStart?: (id: string) => Promise<AgentPageAnswer>;
  pickPoll?: (id: string) => Promise<AgentPageAnswer>;
  pickCancel?: (id: string) => Promise<AgentPageAnswer>;
}

export type AgentBrowserPlatform = Platform & { agentBrowser?: AgentBrowserApi };
