# Ai Kapoor (/ak)

The "Ai Kapoor" app: a chat page plus an OpenAI-compatible gateway that Abhay uses as his own
uncensored AI. It runs on his Hostinger VPS (203.0.113.10, `vps.example.com`, AlmaLinux 10)
behind Traefik, and is reachable at:

- Page: `https://ak.example.com/ak`
- API: `https://ak.example.com/v1` (needs the gateway key)
- Voice/classic page: `https://ak.example.com/chat`

Everything is plain Node 22 with **no npm dependencies** (built-in `http`, `fs`, `fetch`). Keep it
that way unless there is a strong reason: the box has ~78 GB free and no build toolchain.

## How the pieces fit

```
browser (/ak page, public/ak.html)
   |  POST /ak/api/chat          (SSE; also accepts stream:false)
   v
venice-chat  server.mjs          127.0.0.1:8901   systemd: venice-chat.service
   |  - serves the pages, /ak/api/{models,minds,health,chat}
   |  - resolves minds, runs the agent loop, fast router, credit gate client
   v
venice-gateway  venice_api_gateway.mjs   127.0.0.1:8797   systemd: venice-gateway.service
   |  - auth (Bearer key), model list, provider routing (Gemini, Astra), credit-gated ids
   v
venice-web  src/proxy.mjs        127.0.0.1:3456   systemd: venice-web.service
   |  - logs into venice.ai as a Pro account and exposes its web chat as an OpenAI API
   v
https://outerface.venice.ai  (Venice web inference)
```

If the VPS gateway is down, `server.mjs` falls back to the same stack on Abhay's Windows PC
(`VENICE_FALLBACK`, a Tailscale funnel URL). The PC fallback is usually off; treat "PC down" as normal.

## Files

| Path | What it is |
| --- | --- |
| `venice-chat/server.mjs` | HTTP server: pages, `/ak/api/*`, mind resolution, dispatch to the agent loop or the proxy. **Start here.** |
| `venice-chat/agent-tools.mjs` | The agent: tool definitions (PC bridge, shell, web, files), the model loop, the text-JSON tool-call parser (`parseCalls`), SSE/JSON writers, and the fast router hook. |
| `venice-chat/agent-fast.mjs` | Instant command router: obvious commands ("YouTube kholo", "screen dekho") run a fixed tool call with no model round (≈0.4 s). Returns `null` when the text is not a command. |
| `venice-chat/agent-runtime.mjs` | Small runtime helper used by the agent loop (rounds, timeouts, repeated-call guard). |
| `venice-chat/minds.json` | 446 "Venice Minds": `{slug, name, model, system}`. A mind = a system prompt + a base model. |
| `venice-chat/public/ak.html` | The Ai Kapoor page (model picker with CREDIT/UNCENSORED/DEFAULT tags, Minds section with search, chat, voice). |
| `venice-chat/public/index.html` | The `/chat` page (older, classic chat + voice). |
| `venice-gateway/venice_api_gateway.mjs` | Auth, model list assembly, provider routing, credit-gated model handling. |
| `venice-gateway/credit_models.json` | The credit-gated model list and its on/off switch. |
| `venice-web/` | The venice.ai web-session proxy (a vendored copy of `opencode-venice-web`). Its `src/lib/models.mjs` is the real list of free web models. |
| `deploy/systemd/*.service` | The three unit files, exactly as they run on the VPS. |
| `.env` | Keys (see below). Committed because the repo is private and the owner asked for it. |
| `.env.example` | Same keys with empty values. |

## Config

`.env` holds the keys. On the VPS the services read them from their own files
(`/opt/venice-chat/agent-tools.env`, `/opt/venice-gateway/*_key.txt`); the mapping is:

| `.env` | VPS file |
| --- | --- |
| `VENICE_KEY` | `/opt/venice-chat/api_key.txt` and `/opt/venice-gateway/api_key.txt` (same key: the gateway's Bearer token) |
| `GEMINI_KEY` | `/opt/venice-gateway/gemini_key.txt` |
| `ASTRA_KEY` | `/opt/venice-gateway/astra_key.txt` |
| `AGENT_*`, `PC_*` | `/opt/venice-chat/agent-tools.env` (mode 600) |

`PC_BRIDGE_TOKEN` is deliberately **not** in this repo: the PC bridge rotates it. It lives in the
bridge config on Abhay's PC (`C:\pcagent`) and in the Instinct vault; ask for it there.

Runtime state that is not in the repo: the venice.ai login session
(`/root/.config/opencode/venice-web/session.json`, made with `node venice-web/src/login.mjs`),
Traefik's routing config, and the systemd install itself.

## Running it

On the VPS the three services are installed and enabled:

```bash
systemctl status venice-chat venice-gateway venice-web
systemctl restart venice-chat          # after editing server.mjs / agent-*.mjs
node --check venice-chat/server.mjs    # always check before restarting
journalctl -u venice-chat -f           # request log + [agent] tool lines
```

To bring it up somewhere else: copy each directory to `/opt/<name>`, put the keys in place, then
`systemctl link` the three units from `deploy/systemd/` and start them in order
`venice-web` → `venice-gateway` → `venice-chat`. `venice-web` needs a venice.ai login first.

## Behaviours worth knowing before changing anything

1. **Minds are chat-only.** A request that resolves to a mind (`body.mind`, `model: "mind:<slug>"`,
   or a message carrying `mind`) never enters the agent loop, so it can never reach the PC bridge,
   the shell or any other agent tool. That guard lives in `server.mjs` right above the
   `if (!mindSelected && body.agent !== false)` dispatch. Do not weaken it.
2. **The credit gate.** Credit-only models (Kimi, Claude, Grok, …) are listed so they appear in the
   picker with a CREDIT tag, but a request for one returns a short Hindi note instead of a raw
   `402 insufficientBalance`. See `credit_models.json`.
   To turn them on later: set `"enabled": true` in that file, put a router key in
   `/opt/venice-gateway/trustedrouter_key.txt` (the `provider` block names the base URL), then
   `systemctl restart venice-gateway`. Nothing else changes.
3. **Model list.** `server.mjs` mirrors `venice-gateway`'s `/v1/models` with a 5-minute cache; the
   gateway mirrors `venice-web`'s `/v1/models`. To add a model, add it to
   `venice-web/src/lib/models.mjs` (free web models) or to a provider in the gateway, restart that
   service, and wait out the caches. A model id is only real if a chat to it actually answers.
4. **The fast router** (`agent-fast.mjs`) fires before any model call for obvious commands. It is
   the reason "YouTube kholo" answers in ~0.4 s with the PC-unreachable line when the PC is off.
5. **Tool calls from text.** `parseCalls` in `agent-tools.mjs` accepts a fenced JSON block only when
   the prose before it is under 1500 characters (raised from 240 because models write long
   preambles). It ignores JSON in the middle of a text on purpose: tool-result echoes used to
   re-trigger calls.
6. **Auth.** The gateway needs `Authorization: Bearer <VENICE_KEY>`; the pages hold a signed
   `vw_session` cookie instead, so the key never reaches the browser.

## Known gaps

- Gemini models answer `429 quota exceeded` and Astra models answer `400 no available account` on
  the current keys; both stay listed but do not answer.
- The PC fallback only works while Abhay's PC is on and its Tailscale funnel is up.
- `minimax-m4` is not a real Venice model id (Venice answers `modelNotFound`); it is not listed.
