import type { AgentMessage, ProviderConfig, ProviderTurnResult, TokenUsage, ToolCall, TurnOptions } from './types.js';
import { mockTurn } from './mock.js';

const DEMO_PROVIDER: ProviderConfig = { kind: 'mock', model: 'rule-based-demo', label: 'Demo (rule-based)' };

function groqProvider(apiKey: string): ProviderConfig {
  return {
    kind: 'openai',
    apiKey,
    baseUrl: 'https://api.groq.com/openai/v1',
    model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    label: 'Groq',
  };
}

class ProviderUnavailable extends Error {}

// Process-local cooldowns avoid repeatedly calling an unavailable provider.
const cooldowns = new Map<string, number>();
function providerKey(cfg: ProviderConfig): string {
  return [cfg.kind, cfg.label, cfg.model, cfg.baseUrl ?? ''].join('|');
}
function cooldownMs(): number {
  const value = Number(process.env.GENIE_PROVIDER_COOLDOWN_MS ?? 60000);
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 3600000) : 60000;
}
function nextProvider(cfg: ProviderConfig): ProviderConfig {
  const key = process.env.GROQ_API_KEY?.trim();
  return cfg.kind === 'gemini' && key ? groqProvider(key) : DEMO_PROVIDER;
}
function logProvider(event: string, details: Record<string, unknown>) {
  // Never log credentials, request bodies or raw upstream errors.
  console.info('[genie-provider] ' + JSON.stringify({ event, ...details }));
}


// Providers can report overload inside a successful HTTP event stream.
function streamFailure(error: { code?: number; status?: string; message?: string }, started: boolean): Error {
  const busy = error.code === 429 || error.code === 503 ||
    /RESOURCE_EXHAUSTED|UNAVAILABLE|overload|high demand|rate limit|quota/i.test([error.status, error.message].join(' '));
  if (busy && !started) return new ProviderUnavailable('Provider is busy');
  return new Error(started ? 'Reply interrupted. Check your cart before retrying.' : 'The provider could not complete this request.');
}

// Only failures before a response stream starts are eligible for failover.
async function requestStream(url: string, init: RequestInit, label: string) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) }).catch(() => {
    throw new ProviderUnavailable(`${label} connection failed`);
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    const unavailable = [401, 403, 408, 429].includes(res.status) || res.status >= 500;
    const Failure = unavailable ? ProviderUnavailable : Error;
    throw new Failure(`${label} API error ${res.status}`);
  }
  return res.body;
}

export function resolveProvider(): ProviderConfig {
  const forced = process.env.GENIE_PROVIDER?.trim().toLowerCase();

  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  const groqKey = process.env.GROQ_API_KEY;
  const openrouterKey = process.env.OPENROUTER_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY;

  const gemini = (): ProviderConfig => ({
    kind: 'gemini',
    apiKey: geminiKey,
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    label: 'Gemini',
  });
  const openaiCompatible = (): ProviderConfig | null => {
    if (process.env.LLM_BASE_URL && openaiKey) {
      return {
        kind: 'openai',
        apiKey: openaiKey,
        baseUrl: process.env.LLM_BASE_URL.replace(/\/$/, ''),
        model: process.env.LLM_MODEL || 'gpt-4o-mini',
        label: 'OpenAI-compatible',
      };
    }
    if (groqKey) return groqProvider(groqKey);
    if (openrouterKey) {
      return {
        kind: 'openai',
        apiKey: openrouterKey,
        baseUrl: 'https://openrouter.ai/api/v1',
        model: process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini',
        label: 'OpenRouter',
      };
    }
    if (process.env.OPENAI_API_KEY) {
      return {
        kind: 'openai',
        apiKey: process.env.OPENAI_API_KEY,
        baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        label: 'OpenAI',
      };
    }
    return null;
  };

  if (forced === 'mock') {
    return DEMO_PROVIDER;
  }
  if (forced === 'gemini') return gemini();
  if (forced === 'groq') return groqProvider(groqKey ?? '');
  if (forced === 'openai' || forced === 'openrouter') {
    const p = openaiCompatible();
    if (p) return p;
  }

  // Auto-detect: Gemini first, then OpenAI-compatible providers, then the built-in demo agent.
  if (geminiKey) return gemini();
  const oa = openaiCompatible();
  if (oa) return oa;
  return DEMO_PROVIDER;
}

export function genieStatus() {
  const cfg = resolveProvider();
  return {
    provider: cfg.label,
    kind: cfg.kind,
    model: cfg.model,
    llm_ready: cfg.kind !== 'mock',
    note:
      cfg.kind === 'mock'
        ? 'No LLM API key is set, so Genie is using the built-in rule-based demo agent. Set GEMINI_API_KEY (Google AI Studio) or GROQ_API_KEY to use a real LLM with the same MCP tools.'
        : undefined,
  };
}

// ------------------------------------------------------------------ schema sanitising

function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (
      [
        '$schema',
        'additionalProperties',
        'default',
        '$ref',
        'definitions',
        '$defs',
        // JSON Schema keywords that Gemini function declarations reject.
        'exclusiveMinimum',
        'exclusiveMaximum',
        'multipleOf',
        'const',
        'uniqueItems',
        '$id',
        'examples',
      ].includes(key)
    )
      continue;
    out[key] = sanitizeSchema(value);
  }
  return out;
}

function hasProperties(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const props = (schema as Record<string, unknown>).properties;
  return !!props && typeof props === 'object' && Object.keys(props as object).length > 0;
}

// ------------------------------------------------------------------ OpenAI-compatible provider

function toOpenAiMessages(messages: AgentMessage[], systemPrompt: string) {
  const out: Record<string, unknown>[] = [{ role: 'system', content: systemPrompt }];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const msg: Record<string, unknown> = { role: 'assistant', content: m.content || null };
      if (m.tool_calls?.length) {
        msg.tool_calls = m.tool_calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
        }));
      }
      out.push(msg);
    } else {
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content });
    }
  }
  return out;
}

async function openaiTurn(
  cfg: ProviderConfig,
  opts: TurnOptions,
): Promise<ProviderTurnResult> {
  const body = {
    model: cfg.model,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0.2,
    messages: toOpenAiMessages(opts.messages, opts.systemPrompt),
    tools: opts.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: sanitizeSchema(t.inputSchema) },
    })),
    tool_choice: 'auto',
  };

  const stream = await requestStream(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(cfg.baseUrl?.includes('openrouter') ? { 'HTTP-Referer': 'https://twiggy.local', 'X-Title': 'Twiggy Genie' } : {}),
    },
    body: JSON.stringify(body),
  }, cfg.label);
  let text = '';
  let usage: TokenUsage | undefined;
  const callAcc = new Map<number, { id: string; name: string; args: string }>();
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let parsed: any;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (parsed.error) throw streamFailure(parsed.error, !!text || callAcc.size > 0);
    if (parsed.usage) {
      usage = {
        prompt_tokens: Number(parsed.usage.prompt_tokens ?? 0),
        completion_tokens: Number(parsed.usage.completion_tokens ?? 0),
        total_tokens: Number(parsed.usage.total_tokens ?? 0),
      };
    }
    const delta = parsed.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      opts.onToken(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = typeof tc.index === 'number' ? tc.index : 0;
        const acc = callAcc.get(index) ?? { id: `call_${index}_${Date.now().toString(36)}`, name: '', args: '' };
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name += tc.function.name;
        if (tc.function?.arguments) acc.args += tc.function.arguments;
        callAcc.set(index, acc);
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) handleLine(line);
  }
  if (buffer) handleLine(buffer);

  const toolCalls: ToolCall[] = [...callAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, acc]) => acc.name)
    .map(([, acc]) => {
      let args: Record<string, unknown> = {};
      try {
        const parsedArgs = acc.args ? JSON.parse(acc.args) : {};
        args = parsedArgs && typeof parsedArgs === 'object' ? parsedArgs : {};
      } catch {
        args = {};
      }
      return { id: acc.id, name: acc.name, args };
    });

  return { text, toolCalls, usage };
}

// ------------------------------------------------------------------ Gemini provider

function toGeminiContents(messages: AgentMessage[]) {
  const contents: any[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: m.content }] });
    } else if (m.role === 'assistant') {
      if (m.raw) {
        contents.push({ role: 'model', parts: m.raw });
      } else {
        const parts: any[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const c of m.tool_calls ?? []) parts.push({ functionCall: { name: c.name, args: c.args ?? {} } });
        if (parts.length) contents.push({ role: 'model', parts });
      }
    } else {
      let response: Record<string, unknown>;
      try {
        const parsed = JSON.parse(m.content);
        response = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed };
      } catch {
        response = { result: m.content };
      }
      const part = { functionResponse: { name: m.name, response } };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.parts) && prev.parts.every((p: any) => p.functionResponse)) {
        prev.parts.push(part);
      } else {
        contents.push({ role: 'user', parts: [part] });
      }
    }
  }
  return contents;
}

async function geminiTurn(
  cfg: ProviderConfig,
  opts: TurnOptions,
): Promise<ProviderTurnResult> {
  const functionDeclarations = opts.tools.map((t) => {
    const params = sanitizeSchema(t.inputSchema) as Record<string, unknown>;
    const decl: Record<string, unknown> = { name: t.name, description: t.description };
    if (hasProperties(params)) decl.parameters = params;
    return decl;
  });

  const body = {
    systemInstruction: { parts: [{ text: opts.systemPrompt }] },
    contents: toGeminiContents(opts.messages),
    tools: [{ functionDeclarations }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(cfg.apiKey ?? '')}`;
  const stream = await requestStream(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, cfg.label);

  let text = '';
  let usage: TokenUsage | undefined;
  const rawParts: any[] = [];
  const toolCalls: ToolCall[] = [];
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let callCounter = 0;

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let parsed: any;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (parsed.error) throw streamFailure(parsed.error, !!text || toolCalls.length > 0);
    if (parsed.usageMetadata) {
      usage = {
        prompt_tokens: Number(parsed.usageMetadata.promptTokenCount ?? 0),
        completion_tokens: Number(parsed.usageMetadata.candidatesTokenCount ?? 0),
        total_tokens: Number(parsed.usageMetadata.totalTokenCount ?? 0),
      };
    }
    const parts = parsed.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      rawParts.push(part);
      if (typeof part.text === 'string' && part.text && part.thought !== true) {
        text += part.text;
        opts.onToken(part.text);
      } else if (part.functionCall) {
        callCounter += 1;
        toolCalls.push({
          id: `gcall_${callCounter}_${Date.now().toString(36)}`,
          name: part.functionCall.name,
          args: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
        });
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) handleLine(line);
  }
  if (buffer) handleLine(buffer);

  return { text, toolCalls, raw: rawParts.length ? rawParts : undefined, usage };
}

// ------------------------------------------------------------------ dispatch

export async function completeTurn(
  cfg: ProviderConfig,
  opts: TurnOptions,
  onFallback: (next: ProviderConfig) => void,
): Promise<ProviderTurnResult> {
  // Change only the current inference step. Never restart the chat or replay MCP calls.
  const selected = process.env.GENIE_PROVIDER?.trim().toLowerCase();
  const automatic = !selected || selected === 'auto';
  const switchProvider = (reason: string) => {
    const next = nextProvider(cfg);
    logProvider('fallback', { from: cfg.label, to: next.label, reason });
    cfg = next;
    onFallback(cfg);
  };
  while (cfg.kind !== 'mock') {
    const key = providerKey(cfg);
    const until = cooldowns.get(key) ?? 0;
    if (automatic && until > Date.now()) {
      logProvider('cooldown_skip', { provider: cfg.label, remaining_ms: until - Date.now() });
      switchProvider('cooldown');
      continue;
    }
    if (automatic && until) {
      cooldowns.delete(key);
      logProvider('cooldown_expired', { provider: cfg.label });
    }
    try {
      const result = await (cfg.kind === 'gemini' ? geminiTurn(cfg, opts) : openaiTurn(cfg, opts));
      logProvider('success', { provider: cfg.label, model: cfg.model });
      return result;
    } catch (error) {
      if (!(error instanceof ProviderUnavailable) || !automatic) throw error;
      const duration = cooldownMs();
      if (duration > 0) cooldowns.set(key, Date.now() + duration);
      logProvider('unavailable', { provider: cfg.label, reason: error.message, cooldown_ms: duration });
      switchProvider('unavailable');
    }
  }
  const result = await mockTurn({ messages: opts.messages, user: opts.user, pending: opts.pending, onToken: opts.onToken });
  logProvider('success', { provider: cfg.label, model: cfg.model });
  return result;
}
