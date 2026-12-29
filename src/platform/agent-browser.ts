// Tauri-only extension outside the host contract: agent access to the native Browser views.
// The native side (src-tauri/src/browser_agent.rs) enforces the same limits again.
import type { Platform } from './contract.js';

export interface AgentPageAnswer {
  /** Address of the document that was read. */
  url: string;
  value: string;
}

export type BrowserAction =
  | { kind: 'click' | 'wait'; selector: string }
  | { kind: 'type'; selector: string; text: string }
  | { kind: 'scroll'; selector?: string; y: number }
  | { kind: 'resize'; phone: boolean };

export interface AgentBrowserApi {
  action: (id: string, action: BrowserAction) => Promise<AgentPageAnswer>;
  /** Give the agent one view, limited to local servers and `origins`. `null` ends its access at once. */
  allow: (id: string, origins: string[] | null) => Promise<void>;
  /** Take the last page address that was refused because of these limits. */
  blocked: (id: string) => Promise<string | null>;
  read: (id: string) => Promise<AgentPageAnswer>;
  /** `byAgent` is false when the user collects the errors for a prompt; no agent access is needed then. */
  console: (id: string, byAgent: boolean) => Promise<AgentPageAnswer>;
  /** Base64 JPEG of the visible part of the page. `byAgent` defaults to true. */
  screenshot: (id: string, byAgent?: boolean) => Promise<AgentPageAnswer>;
}

export type AgentBrowserPlatform = Platform & { agentBrowser?: AgentBrowserApi };
