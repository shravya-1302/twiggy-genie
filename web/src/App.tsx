import { menuSuggestion } from './voice';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import AuthScreen from './AuthScreen';
import { allergenLabel, DIETS, type Diet } from './options';

// ----------------------------------------------------------------------------- types

interface Profile {
  id: string;
  email: string;
  name: string;
  city: string;
  address: { line: string; city: string; lat: number; lng: number };
  diet: Diet;
  allergens: string[];
  budget: number;
}

interface CartItem {
  dish_id: string;
  name: string;
  qty: number;
  price: number;
  line_total: number;
  veg_type: string;
  spice_level: number;
  allergens: string[];
  eta_minutes: number;
}

interface Cart {
  restaurant: { id: string; name: string; cuisine: string; rating: number; eta_minutes: number; is_open: boolean } | null;
  items: CartItem[];
  item_count: number;
  subtotal: number;
  total: number;
  eta_minutes: number;
}

interface ToolEvent {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  code?: string;
  summary?: string;
  result?: unknown;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolEvent[];
  error?: string;
}

interface Order {
  id: string;
  restaurant_name: string;
  status: string;
  total: number;
  eta_minutes: number;
  minutes_remaining: number | null;
  progress: number;
  status_index: number;
  items: { name: string; qty: number }[];
  timeline: { status: string; at: string }[];
}

interface GenieStatus {
  provider: string;
  kind: string;
  model: string;
  llm_ready: boolean;
  note?: string;
}

// ----------------------------------------------------------------------------- constants

const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const STEP_LABEL: Record<string, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
const SUGGESTIONS = [
  "Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian",
  'Chicken biryani for two',
  'A vegetarian dinner without dairy under ₹350',
  'Something nice',
  'Make it two',
];
const TOKEN_KEY = 'twiggy_genie_token';

const emptyCart: Cart = { restaurant: null, items: [], item_count: 0, subtotal: 0, total: 0, eta_minutes: 0 };
const VOICE_KEY = 'twiggy_genie_voice';

// ----------------------------------------------------------------------------- voice (Web Speech API)

// Minimal typing for browser speech recognition (Chrome, Edge, Safari).
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognition(): SpeechRecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: SpeechRecognitionCtor; webkitSpeechRecognition?: SpeechRecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Plain text for text-to-speech: drop markdown symbols, emoji and read ₹ as "rupees". */
function speakableText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/₹\s*/g, ' rupees ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/[✦✧]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function uid(prefix = 'm') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function inr(n: number) {
  return `₹${Number(n).toLocaleString('en-IN')}`;
}

function dietLabel(diet: string) {
  return DIETS.find((d) => d.id === diet)?.label ?? diet;
}

// ----------------------------------------------------------------------------- app

export default function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [profile, setProfile] = useState<Profile | null>(null);
  const [booting, setBooting] = useState(!!token);
  const [genie, setGenie] = useState<GenieStatus | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [input, setInput] = useState('');
  const [cart, setCart] = useState<Cart>(emptyCart);
  const [order, setOrder] = useState<Order | null>(null);

  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [speakOn, setSpeakOn] = useState(() => localStorage.getItem(VOICE_KEY) !== 'off');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceSupported = useMemo(() => !!getSpeechRecognition(), []);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const [voiceLang, setVoiceLang] = useState(() => localStorage.getItem('twiggy_voice_lang') === 'hi-IN' ? 'hi-IN' : 'en-IN');
  const [reviewVoice, setReviewVoice] = useState(false);
  const recentMenu = messages.slice(-8).some(m => m.tools.some(t => ['search_dishes', 'get_menu'].includes(t.name)) ||
    /\b(rolls?|starters?|snacks?)\b/i.test(m.text));
  const suggestion = reviewVoice ? menuSuggestion(input, recentMenu) : '';
  const draftBeforeVoice = useRef('');
  const speakOnRef = useRef(speakOn);
  const speakTokenRef = useRef(0);

  // Read from speech callbacks, so keep the latest value in a ref.
  useEffect(() => {
    speakOnRef.current = speakOn;
  }, [speakOn]);

  const authHeaders = useCallback(
    (extra: Record<string, string> = {}) => ({
      ...extra,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }),
    [token],
  );

  const refreshCart = useCallback(async () => {
    if (!token) return;
    try {
      const res = await fetch('/api/cart', { headers: authHeaders() });
      if (res.ok) setCart((await res.json()) as Cart);
    } catch {
      /* keep last cart */
    }
  }, [token, authHeaders]);

  // Boot: restore session from stored token.
  useEffect(() => {
    if (!token) {
      setBooting(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const meRes = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } });
        if (!meRes.ok) throw new Error('session expired');
        const me = (await meRes.json()) as { user: Profile };
        if (cancelled) return;
        setProfile(me.user);
        await refreshCart();
        const st = await fetch('/api/genie/status');
        if (st.ok && !cancelled) setGenie((await st.json()) as GenieStatus);
      } catch {
        if (!cancelled) {
          localStorage.removeItem(TOKEN_KEY);
          setToken(null);
          setProfile(null);
        }
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, refreshCart]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, streaming]);

  // Live order tracking: poll until delivered or cancelled.
  useEffect(() => {
    if (!token || !order) return;
    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return;
    const orderId = order.id;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/orders/${orderId}`, { headers: { Authorization: `Bearer ${token}` } });
        if (res.ok) setOrder((await res.json()) as Order);
      } catch {
        /* try next tick */
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [token, order?.id, order?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stop voice while changing chat or profile.
  function stopVoice() {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    rec?.abort();
    setVoiceError(null);
    setReviewVoice(false);
    setInput('');
    setListening(false);
    stopSpeaking();
  }

  async function changeProfile() {
    stopVoice();
    localStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setProfile(null);
    setMessages([]);
    setConversationId(null);
    setCart(emptyCart);
    setOrder(null);
    setStreaming(false);
  }

  function newChat() {
    if (streaming) return;
    stopVoice();
    setMessages([]);
    setConversationId(null);
    setOrder(null);
  }

  function patchAssistant(id: string, fn: (m: ChatMessage) => ChatMessage) {
    setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)));
  }

  const stopSpeaking = useCallback(() => {
    speakTokenRef.current += 1;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    setSpeaking(false);
  }, []);

  // Read a finished Genie reply aloud. Uses the browser voice; no server or key needed.
  const speakReply = useCallback((markdown: string) => {
    if (!speakOnRef.current || !markdown.trim() || !('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) return;
    const text = speakableText(markdown);
    if (!text) return;
    const synth = window.speechSynthesis;
    synth.cancel();
    const token = ++speakTokenRef.current;
    const utter = new SpeechSynthesisUtterance(text);
    const hindi = /[\u0900-\u097F]/.test(text);
    utter.lang = hindi ? 'hi-IN' : 'en-IN';
    utter.rate = 1.02;
    const voices = synth.getVoices();
    const voice =
      voices.find((v) => v.lang.toLowerCase() === utter.lang.toLowerCase()) ??
      voices.find((v) => v.lang.toLowerCase().startsWith(hindi ? 'hi' : 'en'));
    if (voice) utter.voice = voice;
    // Fallback: free the button if the browser never fires "end" (some engines do this).
    const fallback = window.setTimeout(() => {
      if (speakTokenRef.current === token) setSpeaking(false);
    }, Math.min(180000, 1200 + text.length * 80));
    const finish = () => {
      if (speakTokenRef.current !== token) return;
      window.clearTimeout(fallback);
      setSpeaking(false);
    };
    utter.onstart = () => {
      if (speakTokenRef.current === token) setSpeaking(true);
    };
    utter.onend = finish;
    utter.onerror = finish;
    setSpeaking(true);
    synth.speak(utter);
  }, []);

  function toggleSpeak() {
    if (speaking) {
      stopSpeaking();
      return;
    }
    setSpeakOn((prev) => {
      const next = !prev;
      localStorage.setItem(VOICE_KEY, next ? 'on' : 'off');
      if (!next) stopSpeaking();
      return next;
    });
  }

  function startListening() {
    const Ctor = getSpeechRecognition();
    if (!Ctor || streaming || listening) return;
    setVoiceError(null);
    stopSpeaking();
    draftBeforeVoice.current = input;
    setReviewVoice(false);
    const rec = new Ctor();
    recognitionRef.current = rec;
    rec.lang = voiceLang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    let finalText = '';
    let interimText = '';
    let hadError = false;
    rec.onresult = (event: any) => {
      if (recognitionRef.current !== rec) return;
      finalText = '';
      interimText = '';
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? '';
        if (result.isFinal) finalText += text;
        else interimText += text;
      }
      setInput([input, finalText, interimText].map(t => t.trim()).filter(Boolean).join(' '));
    };
    rec.onerror = (event: any) => {
      const code = String(event?.error ?? '');
      if (recognitionRef.current !== rec || code === 'aborted') return;
      hadError = true;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceError('Microphone access is blocked. Allow the microphone for this site in the browser, then tap the mic again.');
      } else if (code === 'language-not-supported') {
        setVoiceError('This browser cannot recognize the selected language. Choose another mic language or type instead.');
      } else if (code === 'no-speech') {
        setVoiceError('I did not hear anything. Tap the mic and speak your order.');
      } else {
        setVoiceError(`Voice input stopped (${code || 'error'}). Tap the mic and try again.`);
      }
    };
    rec.onend = () => {
      if (recognitionRef.current !== rec) return;
      recognitionRef.current = null;
      setListening(false);
      if (finalText.trim() || interimText.trim()) {
        setReviewVoice(true);
        inputRef.current?.focus();
      } else if (!hadError) {
        setVoiceError('No speech detected. Try again or type your request.');
      }
    };
    try {
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setVoiceError('Could not start the microphone. Check your browser permissions or type instead.');
    }
  }

  function toggleListening() {
    const rec = recognitionRef.current;
    if (!rec) return startListening();
    recognitionRef.current = null;
    rec.abort();
    setListening(false);
    setInput(draftBeforeVoice.current);
  }

  const sendMessage = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || streaming || !token) return;
      if (recognitionRef.current) return;
      setVoiceError(null);
      setReviewVoice(false);
      stopSpeaking();
      setInput('');
      let replyText = '';
      const userId = uid('u');
      const assistantId = uid('a');
      setMessages((prev): ChatMessage[] => [
        ...prev,
        { id: userId, role: 'user', text, tools: [] },
        { id: assistantId, role: 'assistant', text: '', tools: [] },
      ]);
      setStreaming(true);

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ message: text, conversation_id: conversationId ?? undefined }),
        });
        if (!res.ok || !res.body) {
          const msg = res.status === 401 ? 'Your session expired. Please choose your profile again.' : `Genie is unavailable right now (HTTP ${res.status}).`;
          patchAssistant(assistantId, (m) => ({ ...m, text: msg, error: msg }));
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const handleEvent = (eventName: string, data: any) => {
          switch (eventName) {
            case 'meta':
              if (data.provider) setGenie(data);
              if (data.conversation_id) setConversationId(data.conversation_id);
              break;
            case 'token':
              replyText += String(data.text ?? '');
              patchAssistant(assistantId, (m) => ({ ...m, text: m.text + String(data.text ?? '') }));
              break;
            case 'tool_start':
              patchAssistant(assistantId, (m) => ({
                ...m,
                tools: [...m.tools, { id: data.id, name: data.name, args: data.args ?? {}, status: 'running' }],
              }));
              break;
            case 'tool_end':
              patchAssistant(assistantId, (m) => ({
                ...m,
                tools: m.tools.map((t) =>
                  t.id === data.id
                    ? {
                        ...t,
                        status: data.ok ? 'done' : 'error',
                        code: data.code,
                        summary: data.summary,
                        result: data.result,
                      }
                    : t,
                ),
              }));
              break;
            case 'cart':
              if (data.cart) setCart(data.cart as Cart);
              break;
            case 'order':
              if (data.order) setOrder(data.order as Order);
              break;
            case 'error': {
              const msg = String(data.message ?? 'Something went wrong.');
              patchAssistant(assistantId, (m) => ({
                ...m,
                text: m.text ? `${m.text}\n\n${msg}` : msg,
                error: data.hint ? `${msg}\n${data.hint}` : msg,
              }));
              break;
            }
            default:
              break;
          }
        };

        const handleChunk = (chunk: string) => {
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of chunk.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) return;
          try {
            handleEvent(eventName, JSON.parse(dataLines.join('\n')));
          } catch {
            /* ignore malformed event */
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            const chunk = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (chunk.trim()) handleChunk(chunk);
            idx = buffer.indexOf('\n\n');
          }
        }
        if (buffer.trim()) handleChunk(buffer);
        speakReply(replyText);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error. Is the server running?';
        patchAssistant(assistantId, (m) => ({ ...m, text: m.text || `I could not reach the kitchen. ${msg}`, error: msg }));
      } finally {
        setStreaming(false);
        inputRef.current?.focus();
      }
    },
    [streaming, token, conversationId, authHeaders, stopSpeaking, speakReply],
  );

  async function cancelOrder() {
    if (!token || !order) return;
    try {
      const res = await fetch(`/api/orders/${order.id}/cancel`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reason: 'Cancelled in Genie' }),
      });
      if (res.ok) setOrder((await res.json()) as Order);
    } catch {
      /* ignore */
    }
  }

  if (booting) {
    return (
      <div className="center-screen">
        <div className="loader" />
        <p>Warming up the kitchen…</p>
      </div>
    );
  }

  if (!token || !profile) {
    return (
      <AuthScreen
        onAuthed={(newToken, user) => {
          localStorage.setItem(TOKEN_KEY, newToken);
          setBooting(true);
          setProfile(user);
          setToken(newToken);
        }}
      />
    );
  }

  const activeOrder = order && order.status !== 'DELIVERED' && order.status !== 'CANCELLED';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden>
            ✦
          </div>
          <div>
            <div className="brand-name">Twiggy Genie</div>
            <div className="brand-tag">Food, sorted in one chat</div>
          </div>
        </div>
        <div className="topbar-right">
          <div className="profile-chip" title={profile.address.line}>
            <span className="chip-dot" />
            <span>{profile.city}</span>
            <span className="chip-sep">·</span>
            <span>{dietLabel(profile.diet)}</span>
            {profile.allergens.length > 0 && (
              <>
                <span className="chip-sep">·</span>
                <span>No {profile.allergens.map((id) => allergenLabel(id).toLowerCase()).join(', ')}</span>
              </>
            )}
          </div>
          {genie && (
            <span className={`llm-pill ${genie.llm_ready ? 'ready' : 'demo'}`} title={genie.note ?? `Model: ${genie.model}`}>
              {genie.llm_ready ? `${genie.provider} · ${genie.model}` : 'Demo mode'}
            </span>
          )}
          <button className="btn ghost small" onClick={newChat} disabled={streaming}>
            + New chat
          </button>
          <button className="btn ghost small" onClick={changeProfile} disabled={streaming}>
            Log out
          </button>
        </div>
      </header>

      {genie && !genie.llm_ready && (
        <div className="demo-banner">
          <strong>Demo agent active.</strong> Genie is using its built-in rule-based planner with the same ordering tools.
        </div>
      )}

      <main className="layout">
        <section className="chat-panel">
          <div className="chat-scroll">
            {messages.length === 0 ? (
              <div className="welcome">
                <div className="welcome-spark">✦</div>
                <h1>
                  What should we <span>eat today</span>?
                </h1>
                <p>
                  Tell Genie your craving. It finds safe dishes for your diet and allergies, builds the cart, shows a preview and only
                  places the order after you say yes.
                </p>
                <div className="suggestions">
                  {SUGGESTIONS.map((s) => (
                    <button key={s} className="suggestion" onClick={() => sendMessage(s)}>
                      {s}
                    </button>
                  ))}
                </div>
                <div className="welcome-foot">
                  <span>🛡️ Allergen &amp; diet checks in code</span>
                  <span>🧾 Preview before you pay</span>
                  <span>🛵 Live order tracking</span>
                  {voiceSupported && <span>🎙️ Speak your order, hear the reply</span>}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <MessageBubble key={m.id} message={m} streaming={streaming} />
              ))
            )}
            <div ref={chatEndRef} />
          </div>

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage(input);
            }}
          >
            {voiceSupported && (
              <div className="voice-options">
                <label>Mic language
                  <select aria-label="Microphone language" value={voiceLang} disabled={listening || streaming}
                    onChange={e => {
                      setVoiceLang(e.target.value);
                      localStorage.setItem('twiggy_voice_lang', e.target.value);
                    }}>
                    <option value="en-IN">English (India)</option>
                    <option value="hi-IN">हिन्दी (भारत)</option>
                  </select>
                </label>
                {reviewVoice && <span role="status">Review or edit before sending</span>}
              </div>
            )}
            {suggestion && (
              <button type="button" className="voice-suggestion" onClick={() => {
                setInput(suggestion);
                inputRef.current?.focus();
              }}>Did you mean “{suggestion}”?</button>
            )}
            {(listening || voiceError) && (
              <div className={`voice-status ${listening ? 'listening' : 'error'}`} role="status">
                <span className="voice-dot" />
                {listening ? 'Listening… pause to review. Tap ■ to cancel.' : voiceError}
              </div>
            )}
            <div className="composer-row">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    sendMessage(input);
                  }
                }}
                rows={reviewVoice ? 3 : 1}
                readOnly={listening}
                placeholder={
                  voiceSupported
                    ? 'Type or tap the mic… (e.g. spicy veg dinner under ₹300, no peanuts)'
                    : 'Say what you feel like eating… (e.g. spicy veg dinner under ₹300, no peanuts)'
                }
                disabled={streaming}
                aria-label="Message Genie"
              />
              {voiceSupported && (
                <button
                  type="button"
                  className={`voice-btn mic-btn ${listening ? 'listening' : ''}`}
                  onClick={toggleListening}
                  disabled={streaming}
                  aria-label={listening ? 'Cancel voice input' : 'Speak your order'}
                  title={listening ? 'Cancel voice input' : 'Speak your order'}
                >
                  {listening ? '■' : '🎙️'}
                </button>
              )}
              <button
                type="button"
                className={`voice-btn speak-btn ${speaking ? 'speaking' : ''} ${speakOn ? 'on' : 'off'}`}
                onClick={toggleSpeak}
                aria-label={speaking ? 'Stop reading the reply' : speakOn ? 'Turn voice replies off' : 'Turn voice replies on'}
                title={speaking ? 'Stop reading the reply' : speakOn ? 'Voice replies: on' : 'Voice replies: off'}
              >
                {speaking ? '🔊' : speakOn ? '🔈' : '🔇'}
              </button>
              <button type="submit" className="send-btn" disabled={streaming || listening || !input.trim()} aria-label="Send message">
                {streaming ? <span className="mini-spinner" /> : '➤'}
              </button>
            </div>
          </form>
        </section>

        <aside className="cart-panel">
          <div className="panel-head">
            <h2>Live cart</h2>
            {cart.item_count > 0 && <span className="count-pill">{cart.item_count}</span>}
          </div>

          {order && (
            <div className={`order-card ${order.status === 'DELIVERED' ? 'delivered' : order.status === 'CANCELLED' ? 'cancelled' : ''}`}>
              <div className="order-top">
                <div>
                  <div className="order-label">{activeOrder ? 'Order in progress' : 'Order ' + STEP_LABEL[order.status]?.toLowerCase()}</div>
                  <div className="order-id">{order.id} · {order.restaurant_name}</div>
                </div>
                <span className="status-badge">{STEP_LABEL[order.status] ?? order.status}</span>
              </div>
              <div className="order-items">
                {order.items.map((i) => (
                  <span key={i.name} className="order-item-chip">
                    {i.qty} × {i.name}
                  </span>
                ))}
              </div>
              {order.status !== 'CANCELLED' && (
                <div className="steps">
                  {ORDER_STEPS.map((step, idx) => {
                  const done = order.status === 'DELIVERED' || order.status_index >= idx;
                  const current = order.status === step;
                    return (
                      <div key={step} className={`step ${done ? 'done' : ''} ${current ? 'current' : ''}`}>
                        <div className="step-dot">{done ? '✓' : ''}</div>
                        <div className="step-label">{STEP_LABEL[step]}</div>
                      </div>
                    );
                  })}
                </div>
              )}
              {activeOrder && (
                <div className="order-foot">
                  <span>{order.minutes_remaining !== null ? `About ${order.minutes_remaining} min to go` : 'Kitchen is on it'}</span>
                  <button className="link-btn" onClick={cancelOrder}>
                    Cancel order
                  </button>
                </div>
              )}
            </div>
          )}

          {cart.items.length === 0 ? (
            <div className="cart-empty">
              <div className="cart-empty-icon">🛍️</div>
              <p className="cart-empty-title">{order ? 'No new items in your cart' : 'Your cart is empty'}</p>
              <p className="cart-empty-sub">Ask Genie for a dish and it will appear here as the cart changes.</p>
            </div>
          ) : (
            <>
              {cart.restaurant && (
                <div className="cart-restaurant">
                  <div className="rest-icon">{cart.restaurant.cuisine.slice(0, 1)}</div>
                  <div>
                    <div className="rest-name">{cart.restaurant.name}</div>
                    <div className="rest-meta">
                      {cart.restaurant.cuisine} · ★ {cart.restaurant.rating} · {cart.restaurant.id}
                    </div>
                  </div>
                </div>
              )}
              <ul className="cart-items">
                {cart.items.map((item) => (
                  <li key={item.dish_id} className="cart-item">
                    <span className={`veg-dot ${item.veg_type === 'veg' ? 'veg' : item.veg_type === 'egg' ? 'egg' : 'nonveg'}`} />
                    <div className="ci-main">
                      <div className="ci-name">
                        {item.name} <span className="ci-qty">× {item.qty}</span>
                      </div>
                      <div className="ci-meta">
                        🌶 {item.spice_level} · ⏱ {item.eta_minutes} min
                        {item.allergens.length > 0 ? ` · contains ${item.allergens.join(', ')}` : ' · no listed allergens'}
                      </div>
                    </div>
                    <div className="ci-price">{inr(item.line_total)}</div>
                  </li>
                ))}
              </ul>
              <div className="cart-totals">
                <div className="row">
                  <span>Item total</span>
                  <span>{inr(cart.subtotal)}</span>
                </div>
                <div className="row">
                  <span>Delivery ETA</span>
                  <span>{cart.eta_minutes} min</span>
                </div>
                <div className="row total">
                  <span>Total</span>
                  <span>{inr(cart.total)}</span>
                </div>
              </div>
            </>
          )}

          <div className="panel-foot">
            <span className="shield">🛡️</span>
            <span>Genie never adds dishes with your allergens or against your diet, and asks before placing any order.</span>
          </div>
        </aside>
      </main>
    </div>
  );
}

// ----------------------------------------------------------------------------- chat bubble

// Lightweight markdown for assistant replies: **bold**, `code`, headings and "- " bullets.
function renderInline(text: string, key: string): ReactNode[] {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={`${key}_${i}`}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={`${key}_${i}`}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

function RichText({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <>
      {lines.map((rawLine, i) => {
        const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(rawLine);
        const bullet = heading ? null : /^\s*[-*•]\s+(.*)$/.exec(rawLine);
        return (
          <span key={i} className={heading ? 'md-heading' : undefined}>
            {bullet && <span className="md-bullet">•</span>}
            {renderInline(heading ? heading[1] : bullet ? bullet[1] : rawLine, `l${i}`)}
            {i < lines.length - 1 ? '\n' : null}
          </span>
        );
      })}
    </>
  );
}

function MessageBubble({ message, streaming }: { message: ChatMessage; streaming: boolean }) {
  if (message.role === 'user') {
    return (
      <div className="msg-row user">
        <div className="bubble user-bubble">{message.text}</div>
      </div>
    );
  }
  const waiting = streaming && !message.text && message.tools.every((t) => t.status !== 'running') && message.tools.length === 0;
  return (
    <div className="msg-row assistant">
      <div className="avatar" aria-hidden>
        ✦
      </div>
      <div className="assistant-body">
        {message.tools.length > 0 && (
          <div className="tool-trace">
            <div className="trace-title">Tool calls</div>
            {message.tools.map((t) => (
              <details key={t.id} className={`tool-card ${t.status}`}>
                <summary>
                  <span className={`tool-status ${t.status}`}>{t.status === 'running' ? <span className="mini-spinner dark" /> : t.status === 'done' ? '✓' : '✕'}</span>
                  <span className="tool-name">{t.name}</span>
                  <span className="tool-summary">{t.status === 'running' ? 'running…' : t.code ? t.code : t.summary}</span>
                </summary>
                <div className="tool-detail">
                  <div className="detail-label">Arguments</div>
                  <pre>{JSON.stringify(t.args, null, 2)}</pre>
                  {t.result !== undefined && (
                    <>
                      <div className="detail-label">Result</div>
                      <pre>{JSON.stringify(t.result, null, 2).slice(0, 2600)}</pre>
                    </>
                  )}
                </div>
              </details>
            ))}
          </div>
        )}
        {message.text ? (
          <div className={`bubble assistant-bubble ${message.error ? 'has-error' : ''}`}>
            <RichText text={message.text} />
          </div>
        ) : waiting || message.tools.some((t) => t.status === 'running') ? (
          <div className="bubble assistant-bubble typing">
            <span />
            <span />
            <span />
          </div>
        ) : null}
      </div>
    </div>
  );
}

