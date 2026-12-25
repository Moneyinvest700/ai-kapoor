# HANDOVER — Ai Kapoor (/ak) PC-control page

Written 25 Dec 2026 for whoever picks this up next (human or AI). Read top to bottom before touching anything. No secrets live in this repo: keys, tokens and cookies are on the VPS and in Abhay's vault. Paths and names only.

---

## 1. What this is

`/ak` is Abhay's private chat page that also drives his Windows PC.

**Loop:** Gemini Live = eyes (describes the screen in words) → a model = brain (returns exactly one JSON action per step) → the PC bridge = hands (executes it) → bridge state = truth (window title / UIA tree / screen text verifies the step). Gemini's description is never trusted as proof; it is often wrong.

**Page:** one big live PC screen (JPEG pulled every ~2.5 s) on top, a plain chat box at the bottom. Nothing else — no badges, no step log, no key pad, no type box. Results are announced **on the PC itself**: a 9-second always-on-top notice reading `हाँ भाई, हो गया — <what was done>`, or `नहीं हो पाया — <what failed>`.

**Public URLs** (Traefik → services on the VPS):
- `https://ak.example.com/ak` — the page
- `https://ak.example.com/v1` — OpenAI-compatible gateway (Venice web session)
- `https://ak.example.com/ak/api/*` — page API (see §4)

---

## 2. Machine layout

### VPS — `203.0.113.10` (`vps.example.com`, AlmaLinux 10, Hostinger KVM 4)

| Path | What it does |
| --- | --- |
| `/opt/venice-chat/server.mjs` | page server, `/ak/api/*`, OpenAI proxy, PC-command routing, PC-side notice |
| `/opt/venice-chat/agent-tools.mjs` | bridge tools + typing/verification helpers + agent loop |
| `/opt/venice-chat/live_brain.py` | the loop: Gemini eyes → model brain → bridge hands → verify (port 8912) |
| `/opt/venice-chat/live_frames.py` | pulls `pc_screen mode=shot` every ~2.5 s → `run/pc-live.jpg` + `.meta` |
| `/opt/venice-chat/gemini_shim.py` | local OpenAI-compatible Gemini fallback (port 8913) |
| `/opt/venice-chat/public/ak.html` | the page (screen + chat only) |
| `/opt/venice-chat/agent-tools.env` | `PC_BRIDGE_URL`, `PC_BRIDGE_TOKEN`, agent settings — **secret** |
| `/opt/venice-chat/api_key.txt` | key the page/brain present to the gateway — **secret** |
| `/opt/venice-chat/run/pc-live.jpg`, `.meta` | latest frame + timestamp |
| `/opt/venice-gateway/venice_api_gateway.mjs` | gateway on `127.0.0.1:8797`, cookie session, OpenAI-compatible |
| `/opt/venice-gateway/{api_key,gemini_key,astra_key}.txt` | provider keys — **secret** |
| `/opt/venice-web/src/proxy.mjs` | exposes the venice.ai **web** session as `127.0.0.1:3456/v1` |
| `/opt/venice-web/src/login.mjs` | stores that session (Clerk `__client` cookie + UA) in `session.json` |

### PC — Abhay's Windows box (user `HP`)

| Path | What it does |
| --- | --- |
| `C:\pcagent\pc-sock.mjs` | tunnel client: dials the VPS, holds `/ak/api/pc/poll`, forwards to the local MCP bridge |
| `C:\pcagent\pc_sock_token.txt` | shared token — **secret** |
| `C:\pcagent\pc-sock.log` | its log — first place to look when the socket is down |
| MCP bridge | `https://pc.example.com/pcmcp18/mcp`, bearer token in `agent-tools.env` |

Bridge tools: `pc_screen{mode:shot|text|info}`, `pc_input{op:click|type|key}`, `pc_window{op:focus,title}`, `pc_elements`, `pc_uia{op:tree}`, `pc_field_set`, `pc_exec{lang:ps1|cmd,script}`, `pc_active_window`.

---

## 3. Run it from scratch

```bash
# services
systemctl status venice-web venice-gateway venice-chat venice-brain venice-live venice-gemini-shim
systemctl restart venice-web venice-gateway      # session / model gateway
systemctl restart venice-chat                    # page + API
systemctl restart venice-brain                   # PC loop
journalctl -u venice-brain -f                    # live steps

# smoke tests
curl -s https://ak.example.com/ak/api/pc/live/status | jq
curl -sN -X POST https://ak.example.com/ak/api/chat \
  -H 'content-type: application/json' \
  -d '{"model":"deepseek-v4-1-flash-uncensored","stream":true,"messages":[{"role":"user","content":"open notepad"}]}'
```

On the PC: `node C:\pcagent\pc-sock.mjs` (normally started by a scheduled task at boot).

---

## 4. `/ak` API

| Route | Purpose |
| --- | --- |
| `POST /ak/api/chat` | OpenAI-style chat (SSE). Detects PC commands, acks immediately, runs the task in the background |
| `GET /ak/api/pc/live.jpg` | latest screen frame |
| `GET /ak/api/pc/live/status` | `{frame:{age_ms,bytes,fresh}, control:{on,step}, steps[], result}` |
| `POST /ak/api/pc/frame` | frame pusher (PC → VPS) |
| `POST /ak/api/pc/key`, `POST /ak/api/pc/type` | direct bridge actions (kept for scripts) |
| `POST /ak/api/pc/agent` | one-shot agent loop (`/pc <task>`) |

Command routing inside `server.mjs`: `isPcIntent()` decides whether a chat message is a PC command. `open X` runs a deterministic bridge rule (Start-Process + window-title verify). Everything else goes to the brain loop. Every finished task (fast path or brain) fires `pcNotice()` → the on-screen notice.

---

## 5. Venice gateway and its cookie login

The gateway is **not** an API-key provider: it drives Abhay's own venice.ai **web** session via `/opt/venice-web`.

- Stale session → `401 … "Venice asked for a Cloudflare challenge (curl); refresh the cookies (login command)"`.
- Refresh: `node /opt/venice-web/src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 …"` (or `--browser brave --profile Default` where his browser is signed in). `__client` is httpOnly — take it from a real browser profile or a CDP cookie dump, not page JS.
- `cf_clearance` is IP- and UA-bound, so a cookie minted elsewhere may still be challenged from the VPS. The block is intermittent: it clears on its own.
- While Venice is down, `gemini_shim.py` (port 8913, `gemini-3.5-flash-lite`; `gemini-2.5-flash` is retired for new users) keeps the page answering. It is registered as the third endpoint in `server.mjs` and as the brain's last resort.

---

## 6. Page rules (do not undo without asking Abhay)

1. Screen + chat box only. No badges, no coloured chrome, no step narration, no key pad, no type box.
2. Results are announced on the PC, not in the page.
3. No green anywhere.
4. The layout must not scroll or jump when the phone keyboard opens (`interactive-widget=resizes-content`, fixed 100 % height, panel height in `dvh`).

---

## 7. State on 25 Dec 2026 — finished, with proof

- Live screen pipeline: `/ak/api/pc/live/status` returns `fresh:true`; frame updates every ~2.5 s.
- Typing reaches the PC and is verified: `POST /ak/api/pc/type` → `{"ok":true,"method":"keystrokes","verified":"uia-text"}` (~9 s), and the text was visible in the PC screenshot.
- "Close you tube" end to end through the loop: `Gemini ne dekha … → model 1575 ms → chala: close: YouTube - Brave → bridge verify: window list me ab nahi hai → result: हाँ भाई, हो गया — close: YouTube - Brave`, with a live frame showing no Brave window.
- "open youtube" / "open notepad" / "open|close calculator" through the deterministic rule, with the PC notice on screen.
- Chat answers again through the Gemini shim while the Venice gateway was 401.
- Page redesign verified at phone width: screen on top, chat below, no badges/steps/keypad; with a 470 px viewport (keyboard-sized) the panel shrinks and the chat box stays at the bottom.

## 8. Known broken / missing (exact symptoms)

1. **PC socket is dead.** `pc-sock.mjs` runs on the PC (process exists) but the VPS reports `[pc-sock] fallback: pc sock band hai`, so every bridge call pays the HTTP fallback: ~1.3–1.5 s initialize + ~1 s per call. Restarting the process kept the same PID and did not reconnect. Start at `C:\pcagent\pc-sock.log`. **Biggest speed win available.**
2. **Perception is sequential:** Gemini describes the screen, then the model decides, then the next frame is pulled. Overlapping the next frame fetch with the model call would cut a step.
3. **`close` on UWP apps can fail:** Calculator's `CloseMainWindow()` sometimes leaves the window open; bridge verify then reports `window abhi bhi khuli hai` and the task ends `नहीं हो पाया`. A force-kill fallback is unsafe for editors (Notepad with unsaved text), so it needs a per-app rule.
4. **Venice gateway is intermittent** (Cloudflare challenge, §5). The Gemini shim masks it but is a different model.
5. **Ultron ideas not ported** (`github.com/AbuZar-Ansarii/Ultron`): structured screen parsing, multi-step planning/recovery, anti-loop guards. Borrow only what improves this loop; do not replace it.
6. **Repo push pending:** this tree was staged on the VPS at `/root/ai-kapoor` (commit `bc27e8f`); the GitHub token creation was blocked by a form validation error on the fine-grained token page ("Required" with every visible field filled).

## 9. Next steps, in order

1. Fix the PC socket reconnect (`pc-sock.log`) → measure a bridge call before/after.
2. Fetch the next frame while the model decides (parallel perception).
3. Add a per-app close rule for UWP apps (Calculator, Settings) that does not touch editors.
4. Port Ultron's anti-loop guard: if the same action repeats twice with no state change, force a different strategy.
5. Keep the Venice session alive: refresh `session.json` before it expires rather than after a 401.
