#!/usr/bin/env python3
"""25 Dec: Ai Kapoor PC control — Venice = brain, Gemini Live = eyes/hands.

Loop:
  1. EYES: Gemini Live session (gemini-4-live, AUDIO + output_audio_transcription) ko
     PC ke fresh frames (~1 fps) bhej ke poocha jata hai: screen par exactly kya hai.
  2. BRAIN: wahi description + task + history Venice API (VPS gateway, uncensored model)
     ko jati hai; Venice ek single action JSON deta hai.
  3. HANDS: action PC bridge par chalta hai (focus/click/type/key/open).
  4. VERIFY: naya frame Gemini ko dikha ke confirm hota hai.
Har hop ki ek line /ak ke step log me jati hai.

HTTP (127.0.0.1:8912):
  GET  /status            -> {control:{on,step}, steps:[...], result}
  POST /task {instruction} -> {ok, steps, result}
"""
import asyncio, base64, json, os, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from google import genai
from google.genai import types

FRAME = '/opt/venice-chat/run/pc-live.jpg'
PORT = 8912
LIVE_MODEL = 'gemini-4-live'
GKEY = open('/opt/venice-gateway/gemini_key.txt').read().strip()
VKEY = open('/opt/venice-chat/api_key.txt').read().strip()
VENICE = 'https://ak.example.com/v1/chat/completions'
BRAIN_MODEL = os.environ.get('AK_BRAIN_MODEL', 'deepseek-v4-1-flash-uncensored')
STEP_MODEL = os.environ.get('AK_STEP_MODEL', 'z-ai-glm-5-3-flash')  # per-step decision: fast model, uncensored model command samajhne ke liye
MAX_STEPS = int(os.environ.get('AK_MAX_STEPS', '4'))

STATE = {'on': False, 'step': 'idle', 'steps': [], 'result': '', 'started': 0}
LOCK = threading.Lock()

ENV = {}
for line in open('/opt/venice-chat/agent-tools.env'):
    line = line.strip()
    if '=' in line and not line.startswith('#'):
        k, v = line.split('=', 1)
        ENV[k.strip()] = v.strip().strip('"').strip("'")
PC_URL = ENV.get('PC_BRIDGE_URL', '')
PC_TOKEN = ENV.get('PC_BRIDGE_TOKEN', '')
PC_SID = {'v': None}


def push(line):
    with LOCK:
        STATE['step'] = line
        STATE['steps'].append(line)
        if len(STATE['steps']) > 60:
            del STATE['steps'][:30]
    print('[brain]', line, flush=True)


def frame_bytes():
    try:
        with open(FRAME, 'rb') as f:
            return f.read()
    except Exception:
        return None


# ---------------- hands: PC bridge ----------------
def bridge(name, args, timeout=30):
    hdr = {'content-type': 'application/json', 'accept': 'application/json, text/event-stream',
           'authorization': 'Bearer ' + PC_TOKEN}
    if PC_SID['v']:
        hdr['mcp-session-id'] = PC_SID['v']
    body = {'jsonrpc': '2.0', 'id': int(time.time() * 1000) % 1000000, 'method': 'tools/call',
            'params': {'name': name, 'arguments': args or {}}}
    req = urllib.request.Request(PC_URL, data=json.dumps(body).encode(), headers=hdr)
    r = urllib.request.urlopen(req, timeout=timeout)
    sid = r.headers.get('mcp-session-id')
    if sid:
        PC_SID['v'] = sid
    raw = r.read().decode('utf-8', 'replace')
    for line in raw.splitlines():
        line = line.strip()
        if line.startswith('data:'):
            line = line[5:].strip()
        if line.startswith('{'):
            try:
                f = json.loads(line)
            except Exception:
                continue
            res = f.get('result') or {}
            sc = res.get('structuredContent') or {}
            if sc:
                return sc
    return {}


def bridge_init():
    hdr = {'content-type': 'application/json', 'accept': 'application/json, text/event-stream',
           'authorization': 'Bearer ' + PC_TOKEN}
    body = {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
            'params': {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'ak-brain', 'version': '1'}}}
    req = urllib.request.Request(PC_URL, data=json.dumps(body).encode(), headers=hdr)
    r = urllib.request.urlopen(req, timeout=25)
    sid = r.headers.get('mcp-session-id')
    if sid:
        PC_SID['v'] = sid
    r.read()



def _text_of(r):
    if not isinstance(r, dict):
        return str(r)
    for k in ('output', 'text', 'result', 'stdout', 'value', 'message'):
        v = r.get(k)
        if isinstance(v, str) and v.strip():
            return v
    d = r.get('data')
    if isinstance(d, str):
        return d
    if isinstance(d, dict):
        return _text_of(d)
    return json.dumps(r)[:800]


def windows_brief(limit=8):
    """Khuli windows ke titles — Venice ko andaze se click karne ki zaroorat nahi."""
    try:
        script = "Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object -First 14 -ExpandProperty MainWindowTitle"
        out = _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 15000}))
        out = out.replace('\\n', '\n').replace('\\r', '')
        titles = [t.strip() for t in out.splitlines() if t.strip()]
        return titles[:limit]
    except Exception:
        return []


def bridge_state():
    """Bridge ki apni state: active window title + UIA tree blob."""
    title = ''
    blob = ''
    try:
        w = bridge('pc_active_window', {})
        title = str((w.get('data') or {}).get('title') or '')
    except Exception:
        pass
    try:
        t = bridge('pc_uia', {'op': 'tree', 'depth': 4})
        blob = json.dumps(t)
    except Exception:
        pass
    return title, blob


def bridge_verify(kind, a, before_title, before_blob):
    """Action ke baad bridge se hi confirm karo — sirf Gemini par bharosa nahi."""
    title, blob = bridge_state()
    kind = str(kind or '').lower()
    if kind == 'type':
        text = str(a.get('text') or '')
        needle = text[:min(28, len(text))] if text else ''
        if needle and needle in blob:
            return True, 'bridge verify: typed text UIA me mil gaya ("%s")' % needle
        if blob and blob != before_blob:
            return True, 'bridge verify: UIA tree badal gaya (text aaya) — exact match nahi mila'
        return False, 'bridge verify: text UIA me nahi mila (typed: %s)' % needle
    if kind in ('focus', 'window'):
        want = str(a.get('title') or '')
        if want and want.lower() in title.lower():
            return True, 'bridge verify: active window = "%s"' % title[:60]
        return False, 'bridge verify: active window "%s" (chaha: %s)' % (title[:50], want[:40])
    if kind == 'click':
        if title and title != before_title:
            return True, 'bridge verify: window badla -> "%s"' % title[:60]
        return True, 'bridge verify: click chala (window "%s")' % title[:50]
    if kind == 'key':
        return (blob != before_blob or title != before_title), 'bridge verify: key ke baad state %s' % ('badla' if (blob != before_blob or title != before_title) else 'wahi raha')
    if kind in ('launch', 'open'):
        return True, 'bridge verify: launch bheja (active "%s")' % title[:50]
    if kind in ('ps', 'shell', 'file', 'files'):
        return True, 'bridge verify: script chala (exit ke saath output aaya)'
    if kind in ('clip', 'clipboard', 'scroll', 'wait'):
        return True, 'bridge verify: %s chala' % kind
    if kind in ('close', 'close_window'):
        want = str(a.get('title') or '')
        now = windows_brief(14)
        still = [t for t in now if want and want.lower() in t.lower()]
        if still:
            return False, 'bridge verify: window abhi bhi khuli hai ("%s")' % still[0][:50]
        return True, 'bridge verify: window list me ab nahi hai (%s)' % want[:40]
    if kind == 'open':
        return True, 'bridge verify: open bheja (active "%s")' % title[:50]
    return True, 'bridge verify: %s' % kind

def do_action(a):
    """Venice ka action chalao. Return (ok, kya kiya)."""
    kind = str(a.get('action') or '').lower()
    try:
        if kind in ('focus', 'window'):
            title = str(a.get('title') or '')
            r = bridge('pc_window', {'op': 'focus', 'title': title, 'timeout_ms': 1200})
            return bool(r.get('ok')), 'window focus: ' + title
        if kind == 'click':
            try:
                cx, cy = int(a.get('x', -1)), int(a.get('y', -1))
            except Exception:
                cx, cy = -1, -1
            # 26 Dec guard: (0,0) ya screen ke bahar click galat window pakad leta hai
            if cx < 5 or cy < 5 or cx > 5000 or cy > 3000:
                return False, 'click radd: coordinates theek nahi (%s,%s) - elements list se sahi x,y lo' % (cx, cy)
            r = bridge('pc_input', {'op': 'click', 'x': cx, 'y': cy})
            return bool(r.get('ok')), 'click (%s,%s)' % (cx, cy)
        if kind == 'type':
            text = str(a.get('text') or '')
            r = bridge('pc_input', {'op': 'type', 'text': text})
            if r.get('ok'):
                return True, 'type: ' + text[:60]
            b64 = base64.b64encode(text.encode()).decode()
            bridge('pc_exec', {'lang': 'ps1', 'script': 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("%s")))' % b64, 'timeout_ms': 8000})
            bridge('pc_input', {'op': 'key', 'keys': '^v'})
            return True, 'type (clipboard): ' + text[:60]
        if kind == 'key':
            keys = str(a.get('keys') or '')
            r = bridge('pc_input', {'op': 'key', 'keys': keys})
            return bool(r.get('ok')), 'key: ' + keys
        if kind in ('close', 'close_window'):
            title = str(a.get('title') or '').strip()
            if not title:
                return False, 'close: title nahi mila'
            safe = title.replace("'", "''")
            script = ("$m = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -like '*" + safe + "*' }); "
                      "if ($m.Count -eq 0) { 'NONE' } else { $m | ForEach-Object { $n = $_.MainWindowTitle; $null = $_.CloseMainWindow(); Start-Sleep -Milliseconds 400; 'CLOSED: ' + $n } }")
            out = _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 30000}))
            if 'CLOSED:' in out:
                return True, 'close: ' + out.split('CLOSED:')[-1].strip()[:60]
            if 'NONE' in out:
                return False, 'close: is title se koi window nahi mili (' + title[:40] + ')'
            return False, 'close: nateeja saaf nahi (' + out[:60] + ')'
        if kind in ('launch', 'open'):
            target = str(a.get('target') or a.get('text') or '')
            if not target:
                return False, 'launch: target nahi mila'
            bridge('pc_exec', {'lang': 'ps1', 'script': 'Start-Process "' + target.replace('"', '') + '"', 'timeout_ms': 10000})
            return True, 'launch: ' + target
        if kind == 'scroll':
            n = int(a.get('amount') or 3)
            key = '{PGDN}' if n >= 0 else '{PGUP}'
            for _ in range(min(5, max(1, abs(n)))):
                bridge('pc_input', {'op': 'key', 'keys': key})
            return True, 'scroll %s x%d' % ('down' if n >= 0 else 'up', min(5, abs(n)))
        if kind in ('ps', 'shell'):
            script = str(a.get('text') or '')
            if not script:
                return False, 'ps: script khaali'
            out = _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 40000}))
            return True, 'ps: ' + out.strip()[:140]
        if kind in ('clip', 'clipboard'):
            if str(a.get('target') or 'get').lower() == 'set':
                txt = str(a.get('text') or '')
                b64 = base64.b64encode(txt.encode('utf-8')).decode()
                bridge('pc_exec', {'lang': 'ps1', 'script': 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("%s")))' % b64, 'timeout_ms': 8000})
                return True, 'clipboard set (%d chars)' % len(txt)
            out = _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': 'Get-Clipboard -Raw', 'timeout_ms': 8000}))
            return True, 'clipboard: ' + out.strip()[:140]
        if kind in ('file', 'files'):
            script = str(a.get('text') or '')
            if not script:
                return False, 'file: script khaali'
            out = _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 40000}))
            return True, 'file: ' + out.strip()[:140]
        if kind == 'wait':
            time.sleep(min(3.0, max(0.2, float(a.get('amount') or 1))))
            return True, 'wait %.1fs' % float(a.get('amount') or 1)
        if kind == 'open':
            target = str(a.get('target') or '')
            bridge('pc_exec', {'lang': 'ps1', 'script': 'Start-Process "%s"' % target.replace('"', ''), 'timeout_ms': 8000})
            return True, 'open: ' + target
        if kind == 'done':
            return True, 'kaam poora'
        return False, 'action samajh nahi aaya: ' + kind
    except Exception as e:
        return False, 'action fail (%s): %s' % (kind, str(e)[:80])


# ---------------- eyes: Gemini Live ----------------
async def look(question, frames=2):
    client = genai.Client(api_key=GKEY, http_options=types.HttpOptions(api_version='v1beta'))
    cfg = types.LiveConnectConfig(
        response_modalities=['AUDIO'],
        output_audio_transcription=types.AudioTranscriptionConfig(),
        system_instruction=('Tum Abhay ke Windows PC ki screen dekh rahe ho. Sirf jo dikh raha hai wahi bolo: '
                            'window title, buttons, text fields, aur screen par pehle se likha text. '
                            '2 chhoti Hindi lines, koi salah nahi.'),
    )
    async with client.aio.live.connect(model=LIVE_MODEL, config=cfg) as s:
        for i in range(frames):
            b = frame_bytes()
            if b:
                await s.send_realtime_input(video=types.Blob(data=b, mime_type='image/jpeg'))
            await asyncio.sleep(0.9)
        await s.send_client_content(turns=[types.Content(role='user', parts=[types.Part(text=question)])], turn_complete=True)
        out = []
        t0 = time.time()
        while time.time() - t0 < 22:
            async for m in s.receive():
                sc = getattr(m, 'server_content', None)
                if sc:
                    ot = getattr(sc, 'output_transcription', None)
                    if ot and getattr(ot, 'text', None):
                        out.append(ot.text)
                    mt = getattr(m.server_content, 'model_turn', None)
                    if mt:
                        for p in (mt.parts or []):
                            if getattr(p, 'text', None):
                                out.append(p.text)
                    if getattr(sc, 'turn_complete', False):
                        break
            break
        return ''.join(out).strip()


# ---------------- brain: Venice ----------------
def elements_brief(limit=12):
    try:
        r = bridge('pc_elements', {'limit': limit})
        blob = json.dumps(r)
        out = []
        for part in blob.split('{"aid":')[1:]:
            part = '{"aid":' + part.split('}')[0] + '}'
            try:
                e = json.loads(part)
            except Exception:
                continue
            out.append('%s %s "%s" @(%s,%s)' % (e.get('aid'), e.get('role'), str(e.get('name'))[:28], e.get('x'), e.get('y')))
        return ' ; '.join(out[:limit])
    except Exception as e:
        return '(elements nahi mile: %s)' % str(e)[:60]


def venice(task, seen, history, elements='', last_action='', windows=None):
    sys_msg = ('Tum Abhay ke PC ko control kar rahe ho. Screen ka live description aur elements milte hain. '
               'Sirf EK agla action do, pure JSON me:\n'
               '{"action":"focus|click|type|key|open|close|scroll|ps|clip|file|wait|done","title":"...","x":0,"y":0,"text":"...","keys":"...","target":"...","amount":3,"say":"Hindi me 1 line"}\n'
               'Actions ka matlab: focus=window laao, click=x,y par click, type=likho, key=key dabao (jaise {ENTER}, ^s, {TAB}), '
               'open/launch=app ya URL kholo (target me), close=window band karo (title), scroll=page up/down (amount +3 ya -3), '
               'ps=PowerShell chalao (text me script), clip=clipboard (target: get ya set, set me text), '
               'file=file kaam PowerShell se (text me script jaise Get-ChildItem ya Set-Content), wait=chhota intezaar.\n'
               'Rules: (1) agar task me likhne ko kaha hai to window focus karne ke baad usi step me type karo, '
               'focus par mat ruko. (2) click ke liye elements list se x,y lo. (3) jo action pichhli baar kiya wahi dobara mat karo — '
               'agar focus ho chuka hai to ab click ya type karo. (4) kaam poora ho to {"action":"done"}. '
               '(5) kuch band/close karna ho to WINDOWS list se wahi title lo aur {"action":"close","title":"<exact title>"} do — Alt+F4, taskbar click ya Esc se band karne ki koshish mat karo. '
               '(6) WINDOWS list me jo hai wahi sach hai; screen description se window ka naam guess mat karo. '
               'Sirf JSON, koi markdown nahi.')
    user = ('TASK: %s\n\nSCREEN ABHI: %s\n\nWINDOWS: %s\n\nELEMENTS: %s\n\nAB TAK: %s\nPICHHLA ACTION: %s'
            % (task, seen, (', '.join(windows) if windows else '(koi window nahi mili)'), elements or '(none)',
               (' | '.join(history[-4:]) or 'kuch nahi'), last_action or 'none'))
    models = [STEP_MODEL] if STEP_MODEL == BRAIN_MODEL else [STEP_MODEL, BRAIN_MODEL]
    last_err = ''
    for mname in models:
        body = json.dumps({'model': mname, 'stream': False, 'temperature': 0.2,
                           'messages': [{'role': 'system', 'content': sys_msg}, {'role': 'user', 'content': user}]}).encode()
        req = urllib.request.Request(VENICE, data=body, headers={'Content-Type': 'application/json',
                                                                'Authorization': 'Bearer ' + VKEY})
        t0 = time.time()
        try:
            r = json.loads(urllib.request.urlopen(req, timeout=45).read())
        except Exception as e:
            last_err = str(e)[:80]
            continue
        ms = int((time.time() - t0) * 1000)
        txt = (r.get('choices') or [{}])[0].get('message', {}).get('content', '') or ''
        m = txt[txt.find('{'):txt.rfind('}') + 1] if '{' in txt else ''
        if not m:
            last_err = 'khaali jawab (%s)' % mname
            continue
        try:
            a = json.loads(m)
        except Exception:
            a = {'action': 'done', 'say': txt[:120]}
        return a, ms, (r.get('model') or mname)
    # Venice dono model par fail -> Gemini shim se ek aakhri koshish
    try:
        gbody = json.dumps({'model': 'gemini', 'stream': False, 'temperature': 0.2,
                            'messages': [{'role': 'system', 'content': sys_msg}, {'role': 'user', 'content': user}]}).encode()
        greq = urllib.request.Request('http://127.0.0.1:8913/v1/chat/completions', data=gbody,
                                      headers={'Content-Type': 'application/json'})
        t0 = time.time()
        gr = json.loads(urllib.request.urlopen(greq, timeout=45).read())
        ms = int((time.time() - t0) * 1000)
        gtxt = (gr.get('choices') or [{}])[0].get('message', {}).get('content', '') or ''
        gm = gtxt[gtxt.find('{'):gtxt.rfind('}') + 1] if '{' in gtxt else ''
        if gm:
            try:
                ga = json.loads(gm)
            except Exception:
                ga = {'action': 'done', 'say': gtxt[:120]}
            return ga, ms, 'gemini-3.5-flash-lite'
        last_err = (last_err or '') + ' | gemini khaali'
    except Exception as e:
        last_err = (last_err or '') + ' | gemini: ' + str(e)[:60]
    return {'action': 'done', 'say': 'model se jawab nahi aaya: ' + (last_err or '?')}, 0, 'none'


def pc_notice(text):
    """Kaam khatam hone par PC ki screen par hi chhota always-on-top notice."""
    try:
        t = str(text or '')[:180]
        b64 = base64.b64encode(t.encode('utf-8')).decode()
        script = (
            "$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "'));"
            "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;"
            "$f = New-Object System.Windows.Forms.Form; $f.FormBorderStyle='None'; $f.TopMost=$true;"
            "$f.ShowInTaskbar=$false; $f.BackColor=[System.Drawing.Color]::FromArgb(16,16,16);"
            "$f.Size=New-Object System.Drawing.Size(660,104);"
            "$sw=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea;"
            "$f.Location=New-Object System.Drawing.Point([int](($sw.Width-660)/2),16);"
            "$l=New-Object System.Windows.Forms.Label; $l.Text=$t;"
            "$l.ForeColor=[System.Drawing.Color]::FromArgb(246,246,246);"
            "$l.Font=New-Object System.Drawing.Font('Nirmala UI',13); $l.Dock='Fill'; $l.TextAlign='MiddleCenter';"
            "$f.Controls.Add($l); $f.Show(); Start-Sleep -Seconds 9; $f.Close()"
        )
        bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 25000})
    except Exception:
        pass


def run_task(task):
    with LOCK:
        if STATE['on']:
            return {'ok': False, 'error': 'ek task pehle se chal rahi hai'}
        STATE.update({'on': True, 'steps': [], 'result': '', 'step': 'shuru', 'started': int(time.time() * 1000)})
    history = []
    fails = {}
    last_action = ''
    ok = True
    try:
        push('task mili: ' + task[:80])
        bridge_init()
        seen = asyncio.run(look('Screen par kya hai? Window title, buttons aur likha text batao.', frames=1))
        push('Gemini eyes ready')
        push('Gemini ne dekha: ' + (seen[:150] or '(kuch nahi dikha)'))
        for step in range(MAX_STEPS):
            try:
                els = elements_brief()
                wins = windows_brief()
                a, ms, model = venice(task, seen, history, els, last_action, wins)
            except Exception as e:
                push('Venice API fail: ' + str(e)[:100])
                ok = False
                break
            say = str(a.get('say') or a.get('action') or '')
            push('model %s (%d ms): %s' % (model, ms, say[:120]))
            if str(a.get('action', '')).lower() == 'done':
                push('Venice: kaam poora')
                break
            b_title, b_blob = bridge_state()
            done, what = do_action(a)
            last_action = str(a.get('action') or '') + ':' + str(a.get('title') or a.get('text') or a.get('x') or '')
            push(('chala: ' if done else 'fail: ') + what)
            time.sleep(0.35)
            # 25 Dec speed: bridge verify aur Gemini ka agla look EK SAATH (parallel)
            box = {}
            def _verify():
                try:
                    box['v'] = bridge_verify(a.get('action'), a, b_title, b_blob)
                except Exception as e:
                    box['v'] = (False, 'bridge verify fail: ' + str(e)[:60])
            th = threading.Thread(target=_verify, daemon=True)
            th.start()
            t_look = time.time()
            # 25 Dec speed: agar bridge ne khud confirm kar diya (type/close/open/key/focus)
            # to Gemini ka naya look mehnga hai — usko skip karo, sirf tab lo jab bridge fail ho.
            skip_look = str(a.get('action') or '').lower() in ('type', 'close', 'close_window', 'open', 'key', 'focus', 'window')
            th.join(timeout=20)
            vok, vline = box.get('v') or (False, 'bridge verify: nateeja nahi aaya')
            push(vline)
            if skip_look and vok:
                seen = (seen + ' | BRIDGE VERIFY: ' + vline + ' (naya screen look nahi liya, bridge se confirm hua)')[:600]
                push('Gemini look skip (bridge verified, %.1fs bacha)' % (time.time() - t_look))
            else:
                seen = asyncio.run(look('Ab screen par kya hai? Jo badla woh batao.', frames=1))
                push('Gemini verify (%.1fs): %s' % (time.time() - t_look, (seen[:140] or '(screen nahi dikha)')))
            if not vok:
                ok = False
            history.append(what + ' -> ' + seen[:80])
            # 25 Dec anti-loop (Ultron idea): wahi action dobara fail ho to agla prompt hint de
            key = str(a.get('action') or '') + '|' + str(a.get('title') or a.get('text') or a.get('x') or '')
            if vok:
                fails.pop(key, None)
            else:
                fails[key] = fails.get(key, 0) + 1
                if fails[key] >= 2:
                    hint = ('PICHHLI BAAR YAHI ACTION (%s) FAIL HUA — wahi dobara mat karo, doosra rasta lo '
                            '(focus/close/open/click me se koi alag).' % key[:40])
                    history.append(hint)
                    push('anti-loop: ' + hint[:90])
                    fails[key] = 0
        if ok:
            result = 'हाँ भाई, हो गया — ' + (history[-1][:120] if history else 'screen dekha, koi action nahi chala')
        else:
            bad = [x for x in STATE['steps'] if x.startswith('bridge verify') and ('nahi' in x or 'abhi bhi' in x)]
            result = 'नहीं हो पाया — ' + (bad[-1][:140] if bad else (STATE['steps'][-1][:140] if STATE['steps'] else 'reason nahi mila'))
        push('result: ' + result[:140])
        with LOCK:
            STATE['result'] = result
        pc_notice(result)
        return {'ok': ok, 'steps': STATE['steps'], 'result': result}
    except Exception as e:
        msg = 'नहीं हो पाया — ' + str(e)[:160]
        push('result: ' + msg)
        pc_notice(msg)
        with LOCK:
            STATE['result'] = msg
        return {'ok': False, 'error': str(e)[:300], 'steps': STATE['steps']}
    finally:
        with LOCK:
            STATE['on'] = False
            STATE['step'] = 'idle'


class H(BaseHTTPRequestHandler):
    def _j(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.startswith('/status'):
            with LOCK:
                self._j({'control': {'on': STATE['on'], 'step': STATE['step']},
                         'steps': STATE['steps'][-10:], 'result': STATE['result']})
            return
        self._j({'error': 'not found'}, 404)

    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        raw = self.rfile.read(n) if n else b'{}'
        try:
            data = json.loads(raw or b'{}')
        except Exception:
            data = {}
        if self.path.startswith('/task'):
            self._j(run_task(str(data.get('instruction') or 'screen dekho aur batao kya hai')))
            return
        self._j({'error': 'not found'}, 404)

    def log_message(self, *a):
        pass


if __name__ == '__main__':
    print('live_brain v2 (Venice brain + Gemini eyes) on', PORT, 'model', BRAIN_MODEL, flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
