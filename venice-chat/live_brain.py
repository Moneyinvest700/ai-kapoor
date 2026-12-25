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
import asyncio, base64, json, os, re, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from google import genai
from google.genai import types

FRAME = '/opt/venice-chat/run/pc-live.jpg'
PORT = 8912
LIVE_MODEL = 'gemini-4-live'
GKEY = open('/opt/venice-gateway/gemini_key.txt').read().strip()
VKEY = open('/opt/venice-chat/api_key.txt').read().strip()
VENICE = 'https://k7x2m.187-127-132-18.sslip.io/v1/chat/completions'
BRAIN_MODEL = os.environ.get('AK_BRAIN_MODEL', 'deepseek-v4-1-flash-uncensored')
STEP_MODEL = os.environ.get('AK_STEP_MODEL', 'z-ai-glm-5-3-flash')  # per-step decision: fast model, uncensored model command samajhne ke liye
MAX_STEPS = int(os.environ.get('AK_MAX_STEPS', '9'))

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


def windows_brief(limit=8, wins=None):
    """Khuli windows ke titles — bridge ki apni window list se (taskbar guess nahi)."""
    try:
        titles = [str(w.get('title') or '').strip() for w in (wins if wins is not None else window_list())
                  if str(w.get('title') or '').strip() and w.get('visible', True) and not w.get('minimized')]
        out = []
        for t in titles:
            if t not in out:
                out.append(t)
        return out[:limit]
    except Exception:
        return []


def bridge_state():
    """Bridge ki apni state: foreground window title + UIA tree blob."""
    title = ''
    blob = ''
    hw = 0
    try:
        hw = fg_hwnd()
    except Exception:
        hw = 0
    if not hw:
        hw = int(LAST.get('hwnd') or 0)
    if hw:
        for w in window_list():
            if int(w.get('hwnd') or 0) == int(hw):
                title = str(w.get('title') or '')
                break
    try:
        if hw:
            t = bridge('pc_uia', {'op': 'tree', 'hwnd': int(hw), 'depth': 4})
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


# ---------------- 26 Dec: dialogs by UIA + end-state truth ----------------
LAST = {'hwnd': None, 'title': '', 'task': ''}
DLG_BTN_OK = ('save', "don't save", 'dont save', 'cancel', 'yes', 'no', 'ok', 'close', 'replace',
              'continue', 'retry', 'delete', 'overwrite', 'open', 'discard', 'keep')


def window_list():
    """Saari visible top-level windows: hwnd, title, class, pid."""
    try:
        r = bridge('pc_window', {'op': 'list'})
        d = r.get('data') if isinstance(r.get('data'), dict) else r
        return d.get('windows') or []
    except Exception:
        return []


def uia_elements(hwnd, limit=90):
    try:
        r = bridge('pc_elements', {'hwnd': int(hwnd), 'limit': limit})
        d = r.get('data') if isinstance(r.get('data'), dict) else r
        return d.get('elements') or []
    except Exception:
        return []


def _norm(s):
    return str(s or '').strip().lower().replace('&', '').replace('\u2019', "'")


def dialog_signature(els):
    """UIA elements me dialog ka naksh: 2+ standard buttons, ya '?' wala text + button."""
    names, auto = [], []
    for e in els:
        if str(e.get('role') or '') in ('Button', 'Pane', 'SplitButton') and str(e.get('name') or '').strip():
            names.append(str(e.get('name')).strip())
            auto.append(str(e.get('autoId') or ''))
    btns = [n for n in names if _norm(n).rstrip('.') in DLG_BTN_OK]
    ids = [a for a in auto if a in ('PrimaryButton', 'SecondaryButton', 'CloseButton')]
    texts = [str(e.get('name') or '').strip() for e in els if str(e.get('role') or '') in ('Text', 'StaticText')]
    q = [t for t in texts if t.endswith('?')]
    if len(btns) >= 2 or (btns and q) or (len(ids) >= 2 and len(btns) >= 1):
        title = q[0] if q else (texts[0] if texts else 'dialog')
        return title, btns
    return None


FG_CACHE = {'t': 0.0, 'v': 0}


def fg_hwnd():
    now = time.time()
    if FG_CACHE['v'] and now - FG_CACHE['t'] < 2.0:
        return FG_CACHE['v']
    v = _fg_hwnd_raw()
    FG_CACHE['t'] = now
    FG_CACHE['v'] = v
    return v


def _fg_hwnd_raw():
    """Asli foreground window — bridge ka process session 0 me hai, isliye PC par GetForegroundWindow chalate hain."""
    script = ('Add-Type -MemberDefinition '
              "'[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();' "
              '-Name Fg -Namespace AkW -ErrorAction SilentlyContinue; '
              '[AkW.Fg]::GetForegroundWindow().ToInt64()')
    try:
        out = ps(script, 15000)
        for line in reversed(str(out).strip().splitlines()):
            line = line.strip()
            if line.isdigit() and int(line) > 0:
                return int(line)
        return 0
    except Exception:
        return 0


def dialog_probe(force_hwnd=None, wins=None):
    """Khula dialog UIA se pakdo — title aur buttons ke naam. Coordinates kabhi nahi."""
    wins = wins if wins is not None else window_list()
    order = []
    try:
        fg = fg_hwnd()
    except Exception:
        fg = 0
    if fg:
        for w in wins:
            if int(w.get('hwnd') or 0) == int(fg):
                order.append(w)
    if force_hwnd:
        for w in wins:
            if int(w.get('hwnd') or 0) == int(force_hwnd):
                order.append(w)
    for w in wins:
        if not w.get('visible', True) or w.get('minimized'):
            continue
        cls = str(w.get('class') or '')
        if cls in ('#32770', '#32768'):
            order.insert(0, w)
        elif w.get('focused'):
            order.insert(0, w)
        elif LAST.get('hwnd') and int(w.get('hwnd') or 0) == int(LAST['hwnd']):
            order.insert(0, w)
    seen = set()
    for w in order[:3]:
        hw = int(w.get('hwnd') or 0)
        if not hw or hw in seen:
            continue
        seen.add(hw)
        els = uia_elements(hw)
        sig = dialog_signature(els)
        if sig:
            return {'hwnd': hw, 'window': str(w.get('title') or ''), 'title': sig[0][:120],
                    'buttons': sig[1], 'elements': els}
    return None


BTN_ALIAS = {
    'save': 'save', 'save as': 'save', 'save karo': 'save', 'सेव': 'save',
    "don't save": "don't save", 'dont save': "don't save", 'do not save': "don't save",
    'save nahi': "don't save", 'nahi save': "don't save", 'nahi': "don't save", 'नहीं': "don't save",
    'cancel': 'cancel', 'radd': 'cancel', 'रद्द': 'cancel', 'band': 'cancel',
    'yes': 'yes', 'haan': 'yes', 'हाँ': 'yes', 'ok': 'ok', 'okay': 'ok', 'no': 'no',
    'replace': 'replace', 'continue': 'continue', 'retry': 'retry', 'close': 'close',
    'discard': 'discard', 'keep': 'keep',
}


def pick_button(buttons, want):
    w = BTN_ALIAS.get(_norm(want), _norm(want))
    for b in buttons:
        if _norm(b).rstrip('.') == w:
            return b
    for b in buttons:
        if w and w in _norm(b):
            return b
    return None


ROLES_CLICKABLE = ('Button', 'Pane', 'SplitButton', 'MenuItem')


def find_aid(els, name, roles=ROLES_CLICKABLE):
    for e in els:
        if str(e.get('role') or '') in roles and _norm(e.get('name')) == _norm(name):
            return e.get('aid')
    for e in els:
        if str(e.get('role') or '') in roles and _norm(name) in _norm(e.get('name')):
            return e.get('aid')
    return None


def set_dialog_field(els, path):
    """Save/Save As dialog ka file-name field UIA se bharo (naam se, coordinates nahi)."""
    edit = None
    for e in els:
        nm = _norm(e.get('name'))
        if 'file name' in nm or 'filename' in nm or str(e.get('autoId') or '') == '1001':
            edit = e
            break
    if not edit:
        for e in els:
            if str(e.get('role') or '') == 'Edit':
                edit = e
                break
    if not edit:
        return False, 'file name field UIA me nahi mila'
    r = bridge('pc_field_set', {'aid': edit.get('aid'), 'text': path, 'enter': False})
    return bool(r.get('ok')), 'file name = ' + path


def dialog_gone(hwnd, title):
    """Dialog band hua ya nahi — usi hwnd ka UIA dobara padho."""
    time.sleep(0.6)
    d = dialog_probe(force_hwnd=hwnd)
    if not d:
        return True
    return str(d.get('title') or '') != str(title or '')


def focus_win(hwnd):
    """Click se pehle window ko asli foreground banao — warna click doosri window par jata hai."""
    try:
        bridge('pc_window', {'op': 'focus', 'hwnd': int(hwnd), 'timeout_ms': 2000})
        time.sleep(0.45)
        return True
    except Exception:
        return False


def press_button(hwnd, aid, name, els, d):
    """Button ko NAAM se dabao: window focus -> pc_invoke (UIA bounds click) -> pc_uia invoke -> bounds click.
    Har koshish ke baad ASLI check: dialog band hua ya nahi."""
    focus_win(hwnd)
    try:
        r = bridge('pc_invoke', {'aid': aid})
        if r.get('ok') and dialog_gone(hwnd, d.get('title')):
            return True, 'pc_invoke aid (focus ke baad)'
    except Exception:
        pass
    for op in ('invoke', 'press'):
        try:
            r = bridge('pc_uia', {'op': op, 'hwnd': int(hwnd), 'name': name, 'role': 'Button'})
            if r.get('ok') and dialog_gone(hwnd, d.get('title')):
                return True, 'pc_uia op=' + op
        except Exception:
            pass
    el = None
    for e in els:
        if e.get('aid') == aid:
            el = e
            break
    if el and el.get('w') and el.get('h'):
        x = int(el['x']) + int(el['w']) // 2
        y = int(el['y']) + int(el['h']) // 2
        for attempt in range(2):
            try:
                bridge('pc_input', {'op': 'click', 'x': x, 'y': y})
                if dialog_gone(hwnd, d.get('title')):
                    return True, 'named control ke bounds par click (%d,%d)' % (x, y)
            except Exception:
                pass
            focus_win(hwnd)
    return False, 'button mila par dabaya nahi gaya (teen tarike fail)'


def do_dialog(button, path=''):
    """Dialog ka button NAAM se dabao — focus, UIA, phir verify."""
    d = dialog_probe()
    if not d:
        return False, 'koi dialog khula nahi mila'
    btn = pick_button(d['buttons'], button)
    if not btn:
        return False, 'dialog "%s" me "%s" button nahi (hai: %s)' % (d['title'][:50], button, ', '.join(d['buttons']))
    note = ''
    if path:
        okf, note = set_dialog_field(d['elements'], path)
        time.sleep(0.4)
        d = dialog_probe() or d
        btn = pick_button(d['buttons'], button) or btn
    aid = find_aid(d['elements'], btn)
    if not aid:
        return False, 'button "%s" ka UIA aid nahi mila' % btn
    okp, how = press_button(d['hwnd'], aid, btn, d['elements'], d)
    return okp, 'dialog "%s" -> "%s" (%s)%s' % (d['title'][:50], btn, how, (' [' + note + ']') if note else '')


def ps(script, ms=25000):
    return _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': ms}))


def send_keys(keys):
    """Keyboard — bridge ka pc_input key path chords nahi bhejta, isliye WScript.Shell SendKeys."""
    safe = str(keys).replace("'", "''")
    script = ("$ws = New-Object -ComObject WScript.Shell; $ws.SendKeys('%s'); Start-Sleep -Milliseconds 250; 'ok'"
              % safe)
    r = bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 20000})
    return bool(r.get('ok'))


def find_field(els):
    """Save dialog ka file-name field: Pane/Edit jiska autoId 1001 ho ya naam 'File name' ho."""
    for e in els:
        auto = str(e.get('autoId') or '')
        role = str(e.get('role') or '')
        if auto == '1001' and role in ('Pane', 'Edit', 'ComboBox') and 'address' not in _norm(e.get('name')):
            return e
    for e in els:
        if 'file name' in _norm(e.get('name')) and str(e.get('role') or '') in ('Edit', 'Pane', 'ComboBox'):
            return e
    return None


def press_any(hwnd, aid):
    """Named control dabao: focus -> pc_invoke. Return (ok, how)."""
    focus_win(hwnd)
    try:
        r = bridge('pc_invoke', {'aid': aid})
        time.sleep(0.8)
        return bool(r.get('ok')), 'pc_invoke'
    except Exception as e:
        return False, str(e)[:40]


def _ctrl(els, want, roles=('Button', 'Pane', 'SplitButton'), ban=('type', 'name', 'file')):
    """Naam se clickable control: exact pehle, phir contains — par 'Save as type:' jaisa label nahi."""
    w = _norm(want)
    for e in els:
        if str(e.get('role') or '') in roles and _norm(e.get('name')) == w:
            return e
    for e in els:
        if str(e.get('role') or '') not in roles:
            continue
        nm = _norm(e.get('name'))
        if w in nm and not any(b in nm for b in ban):
            return e
    return None


def file_exists(path):
    p = str(path).replace("'", "''")
    out = ps("if (Test-Path -LiteralPath '%s') { 'YES' } else { 'NO' }" % p, 15000)
    return 'YES' in out


def _find_save_dialog():
    """Klassik 'Save as' dialog (#32770) dhundo — title me save ho."""
    for w in window_list():
        if str(w.get('class') or '') != '#32770':
            continue
        if not w.get('visible', True):
            continue
        if 'save' in _norm(w.get('title')):
            return w
    return None


def _save_pane(els):
    """Save button: Pane autoId 1 jiska naam exactly 'save' ho. 'Save as type:' jaisa label kabhi nahi."""
    for e in els:
        if str(e.get('autoId') or '') == '1' and _norm(e.get('name')) == 'save':
            return e
    for e in els:
        if _norm(e.get('name')) == 'save' and str(e.get('role') or '') in ('Button', 'Pane', 'SplitButton'):
            return e
    return None


def _press_save_pane(hwnd, els):
    """Save dabao: focus -> pc_invoke -> (agar band na hua) bounds click."""
    sv = _save_pane(els)
    if not sv:
        return False, 'Save control nahi mila'
    focus_win(hwnd)
    try:
        r = bridge('pc_invoke', {'aid': sv.get('aid')})
        if r.get('ok'):
            time.sleep(1.0)
            return True, 'pc_invoke (autoId 1)'
    except Exception:
        pass
    if sv.get('w'):
        x = int(sv['x']) + int(sv['w']) // 2
        y = int(sv['y']) + int(sv['h']) // 2
        try:
            bridge('pc_input', {'op': 'click', 'x': x, 'y': y})
            time.sleep(1.0)
            return True, 'bounds click (%d,%d)' % (x, y)
        except Exception:
            pass
    return False, 'Save dabaya nahi gaya'


def _fill_filename(dlg_hwnd, path):
    """File name field: click -> Ctrl+A -> SendKeys poora path -> UIA se value wapas padho (confirm)."""
    last = ''
    for attempt in range(3):
        els = uia_elements(dlg_hwnd, limit=140)
        fld = find_field(els)
        if not fld or not fld.get('w'):
            return False, 'file name field nahi mila (try %d)' % (attempt + 1)
        x = int(fld['x']) + int(fld['w']) // 2
        y = int(fld['y']) + int(fld['h']) // 2
        focus_win(dlg_hwnd)
        bridge('pc_input', {'op': 'click', 'x': x, 'y': y})
        time.sleep(0.35)
        send_keys('^a')
        time.sleep(0.25)
        send_keys(path)
        time.sleep(0.7)
        fld2 = find_field(uia_elements(dlg_hwnd, limit=140))
        last = str((fld2 or {}).get('name') or '')
        if last.strip() == path:
            return True, 'field confirm (UIA read-back): %s' % last
        # doosra rasta: ^a ke baad UIA field_set
        if fld2:
            focus_win(dlg_hwnd)
            bridge('pc_input', {'op': 'click', 'x': x, 'y': y})
            time.sleep(0.3)
            send_keys('^a')
            bridge('pc_field_set', {'aid': fld2.get('aid'), 'text': path, 'enter': False})
            time.sleep(0.7)
            fld3 = find_field(uia_elements(dlg_hwnd, limit=140))
            last = str((fld3 or {}).get('name') or '')
            if last.strip() == path:
                return True, 'field confirm (pc_field_set): %s' % last
    return False, 'field me path nahi gaya (aakhri value: %r)' % last


def do_save(path):
    """Ctrl+S -> format chooser -> Save As (#32770) -> field confirm -> Save Pane -> file ka wajood."""
    t_start = time.time()
    hw = int(LAST.get('hwnd') or 0) or fg_hwnd()
    if not hw:
        return False, 'save: koi window nahi mili'
    LAST['hwnd'] = hw
    focus_win(hw)
    if not send_keys('^s'):
        return False, 'Ctrl+S nahi gaya'
    notes = []
    dlg = None
    chooser_done = False
    t0 = time.time()
    while time.time() - t0 < 12:
        time.sleep(0.6)
        dlg = _find_save_dialog()
        if dlg:
            break
        if not chooser_done:
            c = None
            for e in uia_elements(hw, limit=140):
                if _norm(e.get('name')) == 'save as text file' and str(e.get('role') or '') == 'Button':
                    c = e
                    break
            if c:
                focus_win(hw)
                r = bridge('pc_invoke', {'aid': c.get('aid')})
                notes.append('chooser: Save as text file (%s)' % ('pc_invoke' if r.get('ok') else 'fail'))
                chooser_done = True
                time.sleep(1.2)
        elif time.time() - t0 > 3 and file_exists(path):
            return True, 'save: seedha save ho gaya (chooser nahi aaya), file maujood %.1fs' % (time.time() - t_start)
    if not dlg:
        if file_exists(path):
            return True, 'save: file maujood %.1fs | %s' % (time.time() - t_start, ' | '.join(notes))
        return False, 'save: Save As dialog nahi khula | ' + ' | '.join(notes)
    dh = int(dlg.get('hwnd') or 0)
    notes.append('dialog #%d' % dh)
    okf, note = _fill_filename(dh, path)
    notes.append(note)
    if not okf:
        return False, 'save: ' + ' | '.join(notes)
    okp, how = _press_save_pane(dh, uia_elements(dh, limit=140))
    notes.append('Save: ' + how)
    if not okp:
        return False, 'save: ' + ' | '.join(notes)
    time.sleep(1.2)
    d2 = dialog_probe()
    if d2 and str(d2.get('hwnd') or '') != str(dh):
        for want in ('yes', 'replace', 'ok'):
            b = pick_button(d2['buttons'], want)
            if b:
                aid = find_aid(d2['elements'], b)
                if aid:
                    press_button(d2['hwnd'], aid, b, d2['elements'], d2)
                    notes.append('overwrite dialog: ' + b)
                    break
        time.sleep(1.0)
    for _ in range(3):
        if file_exists(path):
            return True, 'save: file maujood (%.1fs) %s | %s' % (time.time() - t_start, path, ' | '.join(notes))
        time.sleep(1.0)
    return False, 'save: file nahi bani (%s) | %s' % (path, ' | '.join(notes))


def find_file(name):
    safe = name.replace("'", "''")
    out = ps("Get-ChildItem -Path $env:USERPROFILE -Recurse -Depth 3 -Filter '" + safe + "' -ErrorAction SilentlyContinue | Select-Object -First 3 -ExpandProperty FullName", 30000)
    for line in str(out).splitlines():
        line = line.strip()
        if line and '\\' in line:
            return line
    return ''


def read_text(path):
    p = path.replace("'", "''")
    return str(ps("if (Test-Path -LiteralPath '" + p + "') { Get-Content -LiteralPath '" + p + "' -Raw }", 20000) or '')


def expected_text(task):
    m = re.search(r'(?:usme|us mein|isme|ismein|text me|likho)\s*[:\-]?\s*["\u201c]([^"\u201d]{2,80})["\u201d]', task)
    if m:
        return m.group(1).strip()
    m = re.search(r'usme\s+(.{2,80}?)\s+(?:likho|likh do|likhna|type)', task, re.I)
    if m:
        return m.group(1).strip()
    m = re.search(r'["\u201c]([^"\u201d]{2,80})["\u201d]', task)
    return m.group(1).strip() if m else ''


def verify_end(task):
    """'Ho gaya' sirf tab jab asli end state sahi ho: dialog band, file maujood + text sahi, app band."""
    problems, proof = [], []
    d = dialog_probe()
    if d:
        problems.append('dialog khula hai: "%s" [%s]' % (d['title'][:60], ', '.join(d['buttons'])))
    tl = task.lower()
    want_text = expected_text(task)
    files = re.findall(r'([A-Za-z0-9_\-]{1,40}\.(?:txt|md|csv|json|log|py|html|png|jpg|pdf|docx|xlsx))', task)
    for name in files:
        name = name.strip()
        path = find_file(name)
        if not path:
            problems.append('file nahi mila: ' + name)
            continue
        body = read_text(path)
        if want_text and want_text.lower() not in (body or '').lower():
            problems.append('%s me likha text nahi mila (chaha: %s)' % (path, want_text[:40]))
            continue
        if 'desktop' in tl and '\\desktop\\' not in path.lower():
            problems.append('%s Desktop par nahi hai' % path)
            continue
        proof.append('%s mil gaya, andar: "%s"' % (path, (body or '').strip()[:80]))
    closing = ('band' in tl or 'close' in tl)
    for app in ('notepad', 'calculator', 'paint', 'chrome', 'word', 'excel'):
        if app in tl and closing:
            still = [w.get('title') for w in window_list()
                     if app in str(w.get('title') or '').lower() and w.get('visible')]
            if still:
                problems.append('%s band nahi hua (window "%s")' % (app, str(still[0])[:50]))
            else:
                proof.append('%s ki koi window nahi bachi' % app)
    return problems, proof


def do_action(a):
    """Venice ka action chalao. Return (ok, kya kiya)."""
    kind = str(a.get('action') or '').lower()
    try:
        if kind in ('focus', 'window'):
            title = str(a.get('title') or '')
            r = bridge('pc_window', {'op': 'focus', 'title': title, 'timeout_ms': 1200})
            LAST['title'] = title
            for w in window_list():
                if title and title.lower() in str(w.get('title') or '').lower():
                    LAST['hwnd'] = w.get('hwnd')
                    break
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
            if LAST.get('hwnd'):
                focus_win(LAST['hwnd'])
            # 26 Dec: Notepad me 'likho' ka matlab hai likho — purana text pehle select karke replace karo
            try:
                cls = ''
                for w in window_list():
                    if int(w.get('hwnd') or 0) == int(LAST.get('hwnd') or 0):
                        cls = str(w.get('class') or '')
                        break
                if cls.lower() == 'notepad':
                    send_keys('^a')
                    time.sleep(0.25)
            except Exception:
                pass
            r = bridge('pc_input', {'op': 'type', 'text': text})
            if r.get('ok'):
                time.sleep(0.4)
                # pehle 2-3 characters kabhi chhoot jate hain — UIA se check karke ek retry
                try:
                    blob = json.dumps(bridge('pc_uia', {'op': 'tree', 'hwnd': int(LAST.get('hwnd') or 0), 'depth': 4}))
                except Exception:
                    blob = ''
                head = text[:min(12, len(text))]
                if head and head not in blob:
                    if LAST.get('hwnd'):
                        focus_win(LAST['hwnd'])
                    send_keys('^a')
                    bridge('pc_input', {'op': 'type', 'text': text})
                    time.sleep(0.4)
                    return True, 'type (retry, pehla adhoora aaya): ' + text[:60]
                return True, 'type: ' + text[:60]
            b64 = base64.b64encode(text.encode()).decode()
            bridge('pc_exec', {'lang': 'ps1', 'script': 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("%s")))' % b64, 'timeout_ms': 8000})
            bridge('pc_input', {'op': 'key', 'keys': '^v'})
            return True, 'type (clipboard): ' + text[:60]
        if kind == 'key':
            keys = str(a.get('keys') or '')
            ok = send_keys(keys)
            return bool(ok), 'key: ' + keys
        if kind in ('close', 'close_window'):
            title = str(a.get('title') or '').strip()
            if not title:
                return False, 'close: title nahi mila'
            safe = title.replace("'", "''")
            script = ("$m = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -like '*" + safe + "*' }); "
                      "if ($m.Count -eq 0) { 'NONE' } else { $m | ForEach-Object { $n = $_.MainWindowTitle; $null = $_.CloseMainWindow(); Start-Sleep -Milliseconds 400; 'CLOSED: ' + $n } }")
            out = _text_of(bridge('pc_exec', {'lang': 'ps1', 'script': script, 'timeout_ms': 30000}))
            time.sleep(0.6)
            dd = dialog_probe()
            if dd:
                okd, howd = do_dialog("Don't save")
                time.sleep(0.4)
                dd2 = dialog_probe()
                if okd and not dd2:
                    return True, 'close: %s, phir %s' % (title[:40], howd)
                return False, 'close: dialog khula raha (%s)' % (howd if okd else howd)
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
                send_keys(key)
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
        if kind == 'dialog':
            return do_dialog(str(a.get('button') or a.get('text') or ''), str(a.get('path') or ''))
        if kind == 'save':
            p = str(a.get('path') or a.get('text') or '').strip()
            if not p:
                return False, 'save: path nahi mila'
            if '\\' not in p:
                p = 'C:\\Users\\HP\\Desktop\\' + p
            return do_save(p)
        if kind == 'verify':
            probs, proof = verify_end(str(a.get('task') or LAST.get('task') or ''))
            return (not probs), ('verify: ' + (' | '.join(probs) if probs else ' | '.join(proof)))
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


def venice(task, seen, history, elements='', last_action='', windows=None, dialog=None):
    sys_msg = ('Tum Abhay ke PC ko control kar rahe ho. Screen ka live description aur elements milte hain. '
               'Sirf EK agla action do, pure JSON me:\n'
               '{"action":"focus|click|type|key|open|close|scroll|ps|clip|file|save|dialog|verify|wait|done","title":"...","x":0,"y":0,"text":"...","keys":"...","target":"...","button":"...","path":"...","amount":3,"say":"Hindi me 1 line"}\n'
               'Actions ka matlab: focus=window laao, click=x,y par click, type=likho, key=key dabao (jaise {ENTER}, ^s, {TAB}), '
               'open/launch=app ya URL kholo (target me), close=window band karo (title), scroll=page up/down (amount +3 ya -3), '
               'ps=PowerShell chalao (text me script), clip=clipboard (target: get ya set, set me text), '
               'file=file kaam PowerShell se (text me script jaise Get-ChildItem ya Set-Content), wait=chhota intezaar.\n'
               'Rules: (1) agar task me likhne ko kaha hai to window focus karne ke baad usi step me type karo, '
               'focus par mat ruko. (2) click ke liye elements list se x,y lo. (3) jo action pichhli baar kiya wahi dobara mat karo — '
               'agar focus ho chuka hai to ab click ya type karo. (4) kaam poora ho to {"action":"done"}. '
               '(5) kuch band/close karna ho to WINDOWS list se wahi title lo aur {"action":"close","title":"<exact title>"} do — Alt+F4, taskbar click ya Esc se band karne ki koshish mat karo. '
               '(6) WINDOWS list me jo hai wahi sach hai; screen description se window ka naam guess mat karo. '
               '(7) DIALOG khula hai to uske buttons SIRF naam se dabao: {"action":"dialog","button":"Save"} ya '
               '{"action":"dialog","button":"Don\'t save"} — coordinates se dialog par click bilkul mat karo, aur Esc/Alt+F4 se dialog band karne ki koshish mat karo. '
               '(8) File save karni ho to {"action":"save","path":"C:\\Users\\HP\\Desktop\\<naam>"} do — ye khud Ctrl+S karta hai, '
               'save dialog ka naam field bharta hai aur Save button UIA se dabata hai. Save dialog me folder tree par click mat karo. '
               'Sirf JSON, koi markdown nahi.')
    dlg = '(koi dialog khula nahi)'
    if dialog:
        dlg = '"%s" — buttons: %s' % (str(dialog.get('title'))[:80], ', '.join(dialog.get('buttons') or []))
    user = ('TASK: %s\n\nSCREEN ABHI: %s\n\nWINDOWS: %s\n\nDIALOG: %s\n\nELEMENTS: %s\n\nAB TAK: %s\nPICHHLA ACTION: %s'
            % (task, seen, (', '.join(windows) if windows else '(koi window nahi mili)'), dlg, elements or '(none)',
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
    oks = {}
    done_tries = 0
    LAST['task'] = task
    last_action = ''
    ok = True
    try:
        push('task mili: ' + task[:80])
        bridge_init()
        seen = asyncio.run(look('Screen par kya hai? Window title, buttons aur likha text batao.', frames=1))
        push('Gemini eyes ready')
        push('Gemini ne dekha: ' + (seen[:150] or '(kuch nahi dikha)'))
        final_proof = []
        final_problems = []
        for step in range(MAX_STEPS):
            try:
                # 26 Dec speed: window list sirf ek baar, phir dialog + elements EK SAATH
                wlist = window_list()
                pre = {}
                def _dlg():
                    try:
                        pre['dlg'] = dialog_probe(wins=wlist)
                    except Exception:
                        pre['dlg'] = None
                def _els():
                    try:
                        pre['els'] = elements_brief()
                    except Exception:
                        pre['els'] = ''
                _t1 = threading.Thread(target=_dlg, daemon=True)
                _t2 = threading.Thread(target=_els, daemon=True)
                _t1.start(); _t2.start()
                wins = windows_brief(wins=wlist)
                _t1.join(timeout=20); _t2.join(timeout=20)
                dlg = pre.get('dlg')
                if dlg:
                    push('DIALOG: "%s" — buttons: %s' % (str(dlg.get('title'))[:70], ', '.join(dlg.get('buttons') or [])))
                els = '' if dlg else (pre.get('els') or '')
                a, ms, model = venice(task, seen, history, els, last_action, wins, dlg)
            except Exception as e:
                push('Venice API fail: ' + str(e)[:100])
                ok = False
                break
            say = str(a.get('say') or a.get('action') or '')
            push('model %s (%d ms): %s' % (model, ms, say[:120]))
            if str(a.get('action', '')).lower() == 'done':
                push('model ne "done" kaha — ab asli end state check ho raha hai')
                try:
                    final_problems, final_proof = verify_end(task)
                except Exception as e:
                    final_problems, final_proof = ['verify fail: ' + str(e)[:80]], []
                if not final_problems:
                    for pl in final_proof:
                        push('VERIFY OK: ' + pl)
                    ok = True
                    break
                ok = False
                for pl in final_problems:
                    push('VERIFY FAIL: ' + pl)
                history.append('VERIFY FAIL (kaam abhi poora nahi): ' + ' | '.join(final_problems)[:200])
                if done_tries >= 1:
                    push('doosri baar bhi verify fail — task adhoora hai')
                    break
                done_tries += 1
                continue
            # 26 Dec speed: before-state (UIA tree ~9s) sirf un actions ke liye jinke verify ko chahiye
            if str(a.get('action') or '').lower() in ('type', 'key', 'click'):
                b_title, b_blob = bridge_state()
            else:
                b_title, b_blob = '', ''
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
                oks[key] = oks.get(key, 0) + 1
                if oks[key] == 2:
                    hint2 = ('YEH ACTION (%s) DOOSRI BAAR SAFAL HUA — agar task ka kaam ho gaya hai to ab {"action":"done"} do; '
                             'wahi action teesri baar mat do.' % key[:40])
                    history.append(hint2)
                    push('anti-loop: ' + hint2[:90])
            else:
                fails[key] = fails.get(key, 0) + 1
                if fails[key] >= 2:
                    hint = ('PICHHLI BAAR YAHI ACTION (%s) FAIL HUA — wahi dobara mat karo, doosra rasta lo '
                            '(focus/close/open/click me se koi alag).' % key[:40])
                    history.append(hint)
                    push('anti-loop: ' + hint[:90])
                    fails[key] = 0
        if not final_proof and not final_problems:
            try:
                final_problems, final_proof = verify_end(task)
            except Exception:
                pass
        if final_proof and not final_problems:
            result = 'हाँ भाई, हो गया — ' + final_proof[-1][:140]
        elif final_problems:
            ok = False
            result = 'नहीं हो पाया — ' + final_problems[0][:140]
        elif ok:
            ok = False
            result = 'नहीं हो पाया — end state verify nahi hua (koi proof nahi mila)'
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
