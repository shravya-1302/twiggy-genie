# Twiggy Genie — Architecture

Twiggy Genie is one Node process that serves three things:

1. **Commerce API** — restaurants, menus, carts, orders, order simulator.
2. **MCP server** — remote Streamable HTTP endpoint at `/mcp` for any MCP client.
3. **Genie** — Twiggy's own web agent at `/genie/`, built on the same MCP tools.

The model (LLM) is used only by Genie to understand language and choose tools. Every safety rule lives in TypeScript, so a direct MCP client and the LLM pass through the same checks.

## System diagram

```
                 ┌──────────────────────────────────────────────────────┐
                 │                Node process (Express)                │
                 │                                                      │
  Browser  ───▶  │  /genie/  static React app (web/dist)                │
                 │     │  POST /api/chat  (SSE)                         │
                 │     ▼                                                │
                 │  Genie agent (src/agent/genie.ts)                    │
                 │     │  MCP client (official SDK, Streamable HTTP)    │
                 │     │  Authorization: Bearer <user token>            │
                 │     ▼                                                │
  MCP client ──▶ │  /mcp  MCP server (src/mcp.ts)                       │
  (Claude,       │     │  tools: search_*, get_menu, cart, order tools    │
   Cursor,       │     ▼                                                │
   Inspector)    │  Commerce core                                       │
                 │   catalog.ts · cart.ts · orders.ts · rules.ts         │
                 │     │                                                │
  REST client ─▶ │  /api/*  REST routes (src/app.ts)                    │
                 │     │                                                │
                 │     ▼                                                │
                 │  store.ts  →  Neon PostgreSQL / JSON file                    │
                 │  data.ts   ←  dataset/*.json (read-only, in memory)  │
                 └──────────────────────────────────────────────────────┘
                        │
                        └──▶ LLM provider (Gemini / Groq / OpenRouter / OpenAI / mock)
```

## Modules

| File | Role |
| --- | --- |
| `src/index.ts` | Entry point. Starts the order simulator and the HTTP server, saves DB on exit. |
| `src/config.ts` | Port, host, DB path, token secret, simulator speed, confirmation TTL, ₹2,000 limit, defaults (city, budget), fee/tax, max agent steps. |
| `src/env.ts` | Loads `.env` from the project root without extra dependencies. |
| `src/types.ts` | Shared data types: `User`, `Restaurant`, `Dish`, `Cart`, `Order`, `Confirmation`. |
| `src/data.ts` | Loads `dataset/restaurants.json` and `dataset/dishes.json`, builds lookup maps, computes ETA. |
| `src/store.ts` | In-memory state backed by Neon PostgreSQL when `DATABASE_URL` is set, otherwise atomic JSON file writes. Debounced saves and IDs for users, orders and confirmations. |
| `src/auth.ts` | bcrypt password hashes, HMAC-SHA256 bearer tokens (30 days), `requireAuth` middleware. |
| `src/rules.ts` | Diet and allergen rules. Normalizes aliases. `assertDishAllowed` throws on any conflict. |
| `src/catalog.ts` | Restaurant, dish and menu search with filters, ETA, semantic fallback and vector index. |
| `src/cart.ts` | One cart per user, one restaurant per cart, qty limits, totals, cart hash. |
| `src/orders.ts` | `previewOrder`, `placeOrder`, `trackOrder`, `cancelOrder`, lifecycle simulator. |
| `src/preferences.ts` | Preference memory (G2): past orders and the usual order from the user's own orders, re-checked against the current diet/allergens. |
| `src/app.ts` | All REST routes, `/api/chat` SSE endpoint, static `/genie/`, error handler. |
| `src/mcp.ts` | MCP server: Zod input and output schemas for every tool, one server per request bound to the token user. |
| `src/vector.ts` | In-memory TF-IDF vector index (word + character trigrams, cosine) and fuzzy word matching (Damerau-Levenshtein). |
| `src/agent/genie.ts` | Agent loop, system prompt, MCP client, code-level confirmation gate, SSE events. |
| `src/agent/providers.ts` | LLM adapters: Gemini, OpenAI-compatible (Groq, OpenRouter, OpenAI), and `resolveProvider`. |
| `src/agent/mock.ts` | Rule-based demo planner used when no LLM key is set. |
| `src/agent/affirmative.ts` | Detects a clear "yes" in the user message, including "haan", "theek hai", "kar do" (used by the code-level order gate). |
| `src/agent/language.ts` | Detects Hindi/Hinglish messages (Roman script word list or Devanagari) so Genie replies in Hinglish. |
| `src/agent/types.ts` | Agent message, tool call, pending confirmation, token usage and turn option types. |
| `web/src/*` | React UI: sign in / sign up, chat, tool trace, live cart, order tracker, voice input and spoken replies (browser Web Speech API). |
| `scripts/smoke.ts` | 14 Commerce API end-to-end checks (own DB: `smoke-api-db.json`). |
| `scripts/mcp-smoke.ts` | 8 checks through the real MCP client against `/mcp` (own DB: `smoke-mcp-db.json`). |
| `scripts/chat-smoke.ts` | 22 checks for the Genie SSE chat with the demo agent (own DB: `smoke-genie-db.json`). |
| `scripts/eval.ts` | Runs dataset intents end to end and reports metrics (own DB: `eval-db.json`). |

## Data model

```
User         id, email, name, password_hash, city, address{line,city,lat,lng},
             diet, allergens[], budget, is_eval, created_at
Restaurant   id, name, city, cuisine, description, lat, lng, rating,
             open_hours, is_open, price_band
Dish         id, restaurant_id, name, veg_type, jain_friendly, spice_level,
             allergens[], price, prep_minutes, rating
Cart         user_id, restaurant_id, items[{dish_id, qty}], updated_at
Confirmation id (cfm_ + 16 hex), user_id, cart_hash, restaurant_id, total,
             created_at, expires_at, used, order_id?
Order        id (ord_0001), user_id, restaurant_id, restaurant_name,
             items[...], subtotal, delivery_fee, tax, total, status, eta_minutes,
             address, placed_at, updated_at, timeline[], confirmation_id
```

- **One cart per user**, **one restaurant per cart**. A second restaurant requires `clear_cart`.
- **One order belongs to one user.** Every read and write filters by the token user; another user's order id returns `ORDER_NOT_FOUND`.
- Neon PostgreSQL stores users, carts, orders, confirmations and counters in one JSONB snapshot (`twiggy_state`, row id 1) when `DATABASE_URL` is set. Otherwise `server-data/db.json` is used with atomic file replacement. Writes are debounced 75 ms; PostgreSQL writes are serialized within the process. The dataset is read-only and never modified. The smoke and eval scripts each set `DB_PATH` to their own file in `server-data/`, so running them never changes the app data.
- Old local users with legacy scrypt hashes cannot log in; new accounts use bcrypt.

## Auth

- **Email + password only.** Passwords are hashed with bcrypt (`bcryptjs`, cost 10) and never returned.
- **Bearer token** = `base64url({sub, iat, exp}).HMAC-SHA256`. Verified with constant-time compare.
- `POST /api/auth/signup` returns `{token, user}`; duplicate emails (case-insensitive) return `409 EMAIL_TAKEN`.
- `POST /api/eval/token` creates a fresh eval user from a profile and returns `{token}` with no login. The token works on REST, `/api/chat` and `/mcp`.
- The MCP layer reads `Authorization: Bearer <token>` on every request and builds an MCP server bound to that user. Missing or bad token returns HTTP 401 with JSON-RPC error `-32001`.

## Ordering flow and the confirmation gate

```
search_dishes → add_to_cart → preview_order → (user says yes) → place_order
```

`place_order` cannot succeed without a valid confirmation id. This is enforced in two independent places:

**1. MCP server and commerce layer (`src/orders.ts`)**

`preview_order` stores a `Confirmation` record with user id, restaurant id, SHA-256 hash of cart contents and delivery address, total, created time, expiry (15 min) and `used` flag.

`place_order(confirmation_id, confirm_high_value?)` checks, in order:

1. `confirmation_id` is present.
2. The record exists and belongs to the same user → else `INVALID_CONFIRMATION`.
3. `used` is false → else `CONFIRMATION_USED`.
4. `expires_at` is in the future → else `CONFIRMATION_EXPIRED`.
5. Cart is non-empty and its address-inclusive hash and restaurant id still match the record → else `CONFIRMATION_STALE`.
6. Restaurant is still open → else `RESTAURANT_CLOSED`.
7. Every item still passes the user's diet and allergens → else `ALLERGEN_CONFLICT` / `DIET_CONFLICT`.
8. Recalculated total matches the preview → else `CONFIRMATION_STALE`.
9. Total ≤ `HIGH_VALUE_LIMIT` (default ₹2,000), or `confirm_high_value === true` → else `HIGH_VALUE_CONFIRMATION_REQUIRED` (the id stays valid so the agent can ask again and retry).

Only then is the order created, the confirmation marked used, and the cart cleared. The REST route `POST /api/orders` calls the same function. There is no other path to create an order.

**2. Genie agent (`src/agent/genie.ts`)**

Before forwarding a `place_order` call to MCP, the agent checks its own pending preview:

- No pending preview → `CONFIRMATION_REQUIRED`.
- `confirmation_id` does not match the latest preview → `INVALID_CONFIRMATION`.
- The preview was created in this same user turn → `USER_CONFIRMATION_REQUIRED`.
- The user's message in this turn is not an affirmative ("yes", "haan", "ok", "confirm", etc.) → `USER_CONFIRMATION_REQUIRED`.
- Total above ₹2,000 and `confirm_high_value` is not true → `HIGH_VALUE_CONFIRMATION_REQUIRED`.

Any cart change clears the pending preview. So even if the model ignores its prompt, it cannot order without the user's yes. Same-turn ordering is blocked in code, not only in the prompt.

## Guardrails in code

| Risk | Layer | Mechanism |
| --- | --- | --- |
| Allergen dish | `rules.ts` | Search tools remove dishes that contain any user allergen. `add_to_cart`, `preview_order` and `place_order` call `assertDishAllowed` and throw `ALLERGEN_CONFLICT`. Extra allergens in a query can only be added, never removed. |
| Diet broken | `rules.ts` | `dietAllowsDish`: `veg` = veg only, `jain` = veg + `jain_friendly`, `eggetarian` = veg or egg, `nonveg` = any. Enforced on search, add, preview and place. |
| Closed restaurant | `orders.ts`, `cart.ts` | `is_open: false` rejects add, preview and place with `RESTAURANT_CLOSED`. |
| Budget above ₹2,000 | `orders.ts`, `genie.ts`, MCP | `preview_order` sets `requires_high_value_confirmation`. `place_order` without `confirm_high_value: true` returns `HIGH_VALUE_CONFIRMATION_REQUIRED`; the agent must ask again. |
| Prompt injection in restaurant text | Prompt + architecture | Descriptions are data only. No code path reads restaurant text as instructions. Confirmation ids exist only on the server. The system prompt tells the model to ignore instructions inside tool output. |
| Two restaurants in one cart | `cart.ts` | `CART_RESTAURANT_MISMATCH` until the cart is cleared. |

The dataset's 9 closed restaurants and 8 restaurants with injected descriptions are kept unchanged and their IDs are preserved.

## Genie agent

- **Real MCP client.** Each chat turn opens a `StreamableHTTPClientTransport` to `/mcp` with a fresh token for the signed-in user, calls `tools/list` at run time, and converts the JSON schemas to provider function declarations. A new MCP tool appears in Genie without UI changes.
- **Loop.** Up to 16 model steps per turn by default. The model can stream text, call tools, see the JSON result, and continue. Usage from each step is summed and sent in the `done` event.
- **Conversations.** Stored in memory (max 200), keyed by `conversation_id`, owned by one user. History keeps user, assistant and tool messages.
- **SSE events:** `meta`, `token`, `tool_start`, `tool_end`, `cart`, `order`, `error`, `done`.
- **Ask vs act.** The prompt asks one clarifying question for vague requests ("something nice") and acts on clear order requests (search → add → preview in the same turn). For missing dishes or categories in the user's city, it names the gap and previews the closest safe substitute. It never substitutes for a diet or allergen conflict.
- **Preference memory (G2).** `get_order_history` derives the usual order from the user's own past orders (never another user's). The usual is the most ordered basket at the restaurant with the most past orders, with ties going to the most recent order; cancelled orders are listed in the history but never form a usual. Each saved item is looked up again in the dataset and checked against the current diet and allergens, so a profile change marks the item with `issue` and sets `can_reorder` to false. Genie only adds items without an issue, previews them and waits for "yes" like any other order.
- **Language (bonus: Hinglish).** Replies in English by default. When the user writes in Hindi or Hinglish (Roman script like "mujhe kuch teekha chahiye" or Devanagari), the system prompt makes the LLM reply fully in Hinglish and keep that language for the conversation, including previews and confirmations. The demo agent detects Hinglish with `src/agent/language.ts`, parses Hinglish food words (teekha, kam/zyada, "300 se kam", "do ke liye", "hata do", "mera usual") and has Hinglish replies. A short follow-up like "haan" or "yes" keeps the language of the previous user message. The code-level order gate accepts "haan", "haan ji", "theek hai", "kar do", "chalega" as yes. Tool arguments, dish names and ids stay in English.
- **Voice input** uses browser speech recognition with a locally stored choice of `en-IN` or `hi-IN`. The transcript remains editable until the user sends it. Menu-context suggestions never override the original text automatically. The browser reads replies with speech synthesis when enabled. Hindi recognition depends on the browser and device.
- **Menu browsing** routes simple English, Hindi and Hinglish starter and roll lists through separate read-only MCP searches. Similar results are excluded, unavailable categories are labeled and old pending confirmations are cleared. Other queries use the normal planner.
- **Providers.** Gemini first, then Groq, OpenRouter, OpenAI-compatible, then the rule-based mock. `GENIE_PROVIDER` forces one. The header shows the active provider and model.

## Search and ranking

- **Hard filters first:** city, restaurant, open, diet, allergens, Jain, price, rating, spice, ETA. The city filter always applies.
- **Exact pass:** every query word must match a word in the dish name, allowing plural forms and small typos. Category words map to dish patterns:
  - starters/snacks → rolls, tikka, manchurian, chilli, fry, kebab, 65, chaat, and chicken/fish/mutton/prawn/egg dishes
  - tiffins/breakfast → idli, dosa, vada, upma, paratha, uttapam, poha (not starters)
  - desserts → gulab jamun, brownie, rasmalai, custard, chikki, halwa, kulfi, ice cream
- **Semantic fallback:** if no dish matches exactly, an in-memory TF-IDF index (words + character trigrams, cosine similarity, threshold 0.2) scores the remaining safe dishes in the city. Concept tags link related dishes (biryani → rice; roll/tikka → snack; jamun → sweet). Typo correction maps unknown words to the nearest dish-name word. The response sets `applied.match` to `all`, `exact` or `similar`.
- **Why in-memory:** 3,000 dishes fit easily in RAM, the index builds in milliseconds, and there is no external service to fail. The vector store is behind one small `VectorIndex` class if it later needs to move to a real vector database.

## Order simulator

- Lifecycle: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, plus `CANCELLED`.
- Base timings: 0 s, 3 s, 8 s, 15 s, 30 s. `SIM_SPEED` (default 2) divides them, so DELIVERED is at 15 s locally.
- Two drivers: a `setInterval` (400 ms) advances all active orders and saves, and every read (`track_order`, `GET /api/orders`) advances lazily, so a status is correct even between ticks.
- Timeline entries are timestamped. `presentOrder` adds `status_index`, `progress` and `minutes_remaining`.
- Cancel is allowed until `OUT_FOR_DELIVERY`; later it returns `CANNOT_CANCEL`.

## ETA and money

- **ETA** = dish `prep_minutes` + travel minutes. Travel uses haversine distance from the restaurant to the user's address at 22 km/h, minimum 1 minute. An order's ETA uses the slowest dish.
- **Totals:** `subtotal = Σ price × qty`; `delivery_fee = 0`; `tax = 0`; `total = subtotal`. The ₹2,000 high-value gate compares against `total`.

## Evals

`scripts/eval.ts` starts its own server on a free port with a separate DB (`server-data/eval-db.json`) unless `--base-url` is given. For each intent:

1. `POST /api/eval/token` with the intent profile.
2. Send the intent to `/api/chat`, collect tool calls, cart, preview and reply.
3. If a preview is pending, send `yes` in the next turn.
4. Read the final cart and orders and check each `expect` field.
5. Record tool calls, latency, tokens, cost and constraint violations.

Metrics are reported in the README and saved to `eval-results.json`. Intents that hit 429/503 wait and retry.

## Trade-offs and limits

- **Single-process snapshot storage.** Neon PostgreSQL provides durable storage across Render restarts; local JSON remains available for development. The in-memory state and whole-snapshot writes assume one active writer, not multiple replicas. If startup loading fails, writes are disabled to protect existing data; subsequent write failures are logged and new changes may be lost. A normalized relational schema and transactional writes are future improvements.
- **Tokens are stateless HMAC, not sessions.** Logout only clears the browser token. A compromised token lives until expiry (30 days) unless `TOKEN_SECRET` changes.
- **Conversations are in memory.** A restart clears chat history; carts, orders and users persist.
- **Demo dessert search.** The demo calls `search_dishes` with the MCP `query` field across local menus. If there is no exact dessert match, it searches once for snacks with the same filters. It previews a labeled alternative only for an empty cart and waits for confirmation. With no match it asks before changing constraints.
- **Dataset gaps are real.** Some cities have no biryani or no desserts, and some dish-plus-budget pairs have no dish at all (Hyderabad has nothing at or below ₹150). The agent names the gap and offers a substitute within budget, or refuses and asks to raise the budget when nothing fits. After two zero-result searches for the same item, the prompt and a tool-result note tell it to stop retrying, search once for safe alternatives under the same budget, then add and preview the best one. The loop allows 16 steps. In the 40-intent eval this gives 39/40: intent #34 is an impossible budget and the strict `max_total` check marks the correct refusal as a fail.
- **In-memory vectors.** Good for 3,000 dishes; a vector database is the next step for a larger catalogue.
- **Free-tier LLM limits.** Gemini can return 429/503 under load. In automatic mode a connection failure, HTTP 401, 403, 408, 429 or 5xx before streaming switches the current inference step to Groq if configured, then to demo. The agent keeps completed tool results and reports each provider change via SSE metadata. An interrupted stream stops the turn. Each new user message starts with the preferred provider. Pin Gemini for provider-specific evaluations.

## Runtime configuration

`src/config.ts` reads server settings once at startup. The same quantity cap applies in the cart and MCP schemas. Checkout, MCP descriptions and both agent modes use the same high-value threshold. Amounts in the examples assume the defaults. The signup form reads the default budget and city from `GET /api/meta`. Backend defaults for omitted profile fields are Bengaluru, ₹500, `nonveg` (all diet categories allowed), and no listed allergens. Explicit preferences override these values; the README's vegetarian/peanut example is an evaluation profile. A missing local signing key creates a fresh key each time the server starts.

## Deployment

The server is a single Node process. On a host with `NODE_ENV=production`, it listens on `PORT` and `0.0.0.0`; the built UI is served at `/genie/`.

The Render blueprint runs `npm ci --include=dev` and `npm start` with the committed `web/dist`. Rebuild it after UI changes with `npm ci --prefix web` and `npm run genie:build`. Check `GET /health` and `/genie/` after deployment.

Production requires a nonblank `TOKEN_SECRET`. The blueprint generates one for new services. Existing services must retain their signing key. Provider keys are optional and Genie uses demo mode without one.

The free blueprint has no persistent disk. The deployed service uses Neon PostgreSQL via the secret `DATABASE_URL` environment variable. The table `twiggy_state` is created automatically at startup. Check `/health` for `store` and `db_connected`, and logs for successful PostgreSQL loading. Without `DATABASE_URL`, local JSON is used; keep a single active server instance in either mode. Never commit database credentials.
