# HANDOVER — Ai Kapoor (/ak) PC-control page

Written 25 Dec 2026 for whoever picks this up next (human or AI). Read this top to bottom before touching anything. No secrets are in this repo: keys, tokens and cookies live on the VPS and in Abhay's password vault.

## 1. What the system is

`/ak` is Abhay's own chat page with full control of his Windows PC.

- **Eyes:** Gemini Live (`gemini-4-live`, AUDIO modality + `output_audio_transcription` for text) looks at the PC screen and describes it in words.
- **Brain:** a model decides the next single action as JSON. Primary is the VPS Venice gateway (`deepseek-v4-1-flash-uncensored` for chat; per-step decisions use `z-ai-glm-5-3-flash`, falling back to the uncensored model, then to a local Gemini shim).
- **Hands:** a PC-side MCP bridge exposes `pc_screen`, `pc_input`, `pc_window`, `pc_elements`, `pc_uia`, `pc_field_set`, `pc_exec`, `pc_active_window`. Every action is executed by the bridge and then verified from bridge state (window title / UIA tree / screen text), never from Gemini's description alone.
- **Page:** one big live PC screen on top (JPEG pulled every ~2.5 s) and a plain chat box at the bottom. No badges, no step log, no key pad, no type box. When a task ends, the confirmation appears **on the PC itself** as a 9-second always-on-top notice: `हाँ भाई, हो गया — <what was done>` or `नहीं हो पाया — <what failed>`.
- Short PC commands ("open youtube", "close youtube", "type ...") are understood server-side; `open X` runs a deterministic bridge rule (Start-Process + window-title verify) and `close X` is decided by the model using a live window list.

## 2. Where everything lives

### VPS (203.0.113.10, vps.example.com, AlmaLinux 10, behind Traefik)

Public host: `https://ak.example.com` — `/ak` page, `/v1` OpenAI-compatible gateway, `/ak/api/*` endpoints.

| Path | What |
| --- | --- |
| `/opt/venice-chat/server.mjs` | page server + `/ak/api/*` + OpenAI-compatible proxy + PC intent routing |
| `/opt/venice-chat/agent-tools.mjs` | bridge tools, typing/verification helpers, agent loop |
| `/opt/venice-chat/live_brain.py` | Gemini eyes + model brain + bridge hands loop, port 8912 |
| `/opt/venice-chat/live_frames.py` | pulls `pc_screen mode=shot` every ~2.5 s into `/opt/venice-chat/run/pc-live.jpg` |
| `/opt/venice-chat/gemini_shim.py` | local OpenAI-compatible Gemini fallback, port 8913 (used when the Venice gateway is down) |
| `/opt/venice-chat/public/ak.html` | the page |
| `/opt/venice-chat/agent-tools.env` | bridge URL + bearer token + agent settings (secret, never commit) |
| `/opt/venice-chat/api_key.txt` | key the page/brain send to the gateway (secret) |
| `/opt/venice-chat/run/pc-live.jpg`, `.meta` | latest frame + timestamp |
| `/opt/venice-gateway/venice_api_gateway.mjs` | gateway on `127.0.0.1:8797`, OpenAI-compatible, cookie session |
| `/opt/venice-gateway/api_key.txt`, `gemini_key.txt`, `astra_key.txt` | provider keys (secret) |
| `/opt/venice-web/src/proxy.mjs` | exposes the venice.ai **web session** as `127.0.0.1:3456/v1` |
| `/opt/venice-web/src/login.mjs` | stores that session (Clerk `__client` cookie + UA) in `session.json` |

### Services (systemd)

`venice-chat`, `venice-brain`, `venice-live`, `venice-gemini-shim`, `venice-gateway`, `venice-web` (also `venice-key`, `venice-handover` one-time pages).

```
systemctl status venice-chat venice-brain venice-live venice-gemini-shim venice-gateway venice-web
systemctl restart venice-chat          # page + API
systemctl restart venice-brain         # PC loop
journalctl -u venice-brain -f          # live step log
```

### PC (Abhay's Windows box, user `HP`)

| Path | What |
| --- | --- |
| `C:\pcagent\pc-sock.mjs` | tunnel client: dials the VPS, holds `/ak/api/pc/poll` open, forwards commands to the local MCP bridge |
| `C:\pcagent\pc_sock_token.txt` | shared token (secret) |
| `C:\pcagent\pc-sock.log` | its log — first place to look when the socket is down |
| MCP bridge | Tailscale funnel `https://pc.example.com/pcmcp18/mcp`, bearer token in `agent-tools.env` |

Bridge tools: `pc_screen{mode:shot|text|info}`, `pc_input{op:click|type|key}`, `pc_window{op:focus,title}`, `pc_elements`, `pc_uia{op:tree}`, `pc_field_set`, `pc_exec{lang:ps1|cmd,script}`, `pc_active_window`.

## 3. The `/ak` API

| Route | Purpose |
| --- | --- |
| `POST /ak/api/chat` | OpenAI-style chat (SSE). Detects PC commands, replies at once, runs the task in the background |
| `GET /ak/api/pc/live.jpg` | latest screen frame |
| `GET /ak/api/pc/live/status` | `{frame:{age_ms,bytes,fresh}, control:{on,step}, steps[], result}` |
| `POST /ak/api/pc/frame` | frame pusher (PC → VPS) |
| `POST /ak/api/pc/key`, `POST /ak/api/pc/type` | direct bridge actions used by older UI (kept for scripts) |
| `POST /ak/api/pc/agent` | one-shot agent loop (`/pc <task>` in the old chat) |

## 4. Venice gateway and the cookie login

The gateway is **not** an API-key provider: it drives Abhay's own venice.ai **web** session through `/opt/venice-web`.

- If it answers `401 … "Venice asked for a Cloudflare challenge (curl); refresh the cookies (login command)"`, the web session is stale.
- Refresh it with: `node /opt/venice-web/src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 …"` (or `--browser brave --profile Default` on a machine where his browser is signed in). The `__client` cookie is httpOnly: take it from a real browser profile or a CDP cookie dump, not from page JS.
- `cf_clearance` is IP- and UA-bound, so a cookie minted in a different browser/IP may still be challenged from the VPS.
- While Venice is down the page keeps working through `/opt/venice-chat/gemini_shim.py` (`gemini-3.5-flash-lite`, `gemini-2.5-flash` is retired for new users).

## 5. Page rules (do not undo these without asking Abhay)

1. Page = live PC screen + plain chat box. Nothing else: no status badges, no coloured chrome, no step narration, no key pad, no type box.
2. Task results are announced **on the PC** (always-on-top notice), not in the page.
3. No green anywhere; the chat must stay usable for commands.
4. Layout must not scroll or jump when the phone keyboard opens (`interactive-widget=resizes-content`, fixed 100% height, panel height in `dvh`).

## 6. Known limits / next steps

- **PC socket is dead.** `pc-sock.mjs` runs on the PC but the VPS side reports `pc sock band hai`, so every bridge call falls back to HTTP (~1.3–1.5 s init + ~1 s per call). Read `C:\pcagent\pc-sock.log`, fix the reconnect loop. Biggest single speed win.
- **Perception is sequential.** Gemini describes the screen, then the model decides. Fetching the next frame while the model thinks would cut a step.
- **UIA verification** is already the fast path for typing (`verified:"uia-text"`, ~9 s end to end); keep it ahead of screen-text scanning.
- **Close on UWP apps** (e.g. Calculator) can fail: `CloseMainWindow()` does not always end the modern app. A safe fallback (taskkill only for non-editor apps) is not implemented.
- **Ultron ideas** (`github.com/AbuZar-Ansarii/Ultron`): its structured screen parsing, multi-step planning/recovery and anti-loop guards were not ported yet. Do not replace this loop with it; borrow only what improves it.
- The model is asked for one JSON action per step; keep the `WINDOWS` list in the prompt — without it the model guesses window names and wanders.

## 7. Credentials

Everything sensitive is on the VPS (`/opt/venice-chat/*.txt`, `agent-tools.env`, `/opt/venice-web/session.json`) and in Abhay's vault. This repo carries paths and names only.
