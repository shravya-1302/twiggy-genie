import type { User } from '../types.js';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type AgentMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[]; raw?: unknown }
  | { role: 'tool'; tool_call_id: string; name: string; content: string; ok: boolean };

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface PendingConfirmation {
  confirmation_id: string;
  /** User-turn number in which the preview was created. A later turn must confirm it. */
  turn: number;
  total: number;
  eta_minutes: number;
  requires_high_value_confirmation: boolean;
  restaurant_name?: string | null;
  expires_at?: string;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ProviderTurnResult {
  text: string;
  toolCalls: ToolCall[];
  /** Provider-native content to echo back on the next call (Gemini thought signatures). */
  raw?: unknown;
  usage?: TokenUsage;
}

export interface ProviderConfig {
  kind: 'gemini' | 'openai' | 'mock';
  model: string;
  apiKey?: string;
  baseUrl?: string;
  label: string;
}

/** Everything one LLM request needs, shared by all provider adapters and the demo agent. */
export interface TurnOptions {
  messages: AgentMessage[];
  tools: McpToolDef[];
  systemPrompt: string;
  user: User;
  pending: PendingConfirmation | null;
  onToken: (text: string) => void;
}
