#!/usr/bin/env python3
"""25 Dec: pull a fresh PC screen frame ~1x/sec through the PC bridge (no PC-side script,
his antivirus blocks screen-capture scripts on disk) and keep it for the /ak live panel
and the Gemini Live brain."""
import json, os, time, urllib.request, base64, sys, threading

ENV = '/opt/venice-chat/agent-tools.env'
vals = {}
for line in open(ENV):
    line = line.strip()
    if '=' in line and not line.startswith('#'):
        k, v = line.split('=', 1)
        vals[k.strip()] = v.strip().strip('"').strip("'")
URL = vals.get('PC_BRIDGE_URL', '')
TOKEN = vals.get('PC_BRIDGE_TOKEN', '')
OUT = '/opt/venice-chat/run/pc-live.jpg'
META = '/opt/venice-chat/run/pc-live.meta'
STATE = '/tmp/pc-live.state.json'

SID = None

def rpc(method, params, notify=False, timeout=25):
    global SID
    hdr = {'content-type': 'application/json', 'accept': 'application/json, text/event-stream',
           'authorization': 'Bearer ' + TOKEN}
    if SID:
        hdr['mcp-session-id'] = SID
    body = {'jsonrpc': '2.0', 'method': method, 'params': params}
    if not notify:
        body['id'] = int(time.time() * 1000) % 1000000
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers=hdr)
    r = urllib.request.urlopen(req, timeout=timeout)
    sid = r.headers.get('mcp-session-id')
    if sid:
        SID = sid
    raw = r.read().decode('utf-8', 'replace')
    frames = []
    for line in raw.splitlines():
        line = line.strip()
        if line.startswith('data:'):
            line = line[5:].strip()
        if line.startswith('{'):
            try:
                frames.append(json.loads(line))
            except Exception:
                pass
    for f in frames:
        if f.get('result') or f.get('error'):
            return f
    return None

def init():
    try:
        rpc('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {},
                           'clientInfo': {'name': 'ak-live', 'version': '1'}})
        try:
            rpc('notifications/initialized', {}, notify=True)
        except Exception:
            pass
        return True
    except Exception as e:
        log('init fail ' + str(e)[:120])
        return False

def log(msg):
    try:
        with open('/tmp/pc-live.log', 'a') as f:
            f.write(time.strftime('%H:%M:%S ') + msg + '\n')
    except Exception:
        pass

def grab():
    """Ask the PC bridge for a screenshot; return jpeg bytes or None."""
    for name in ('pc_screen', 'pc_screenshot', 'screenshot'):
        try:
            args = {'mode': 'shot'} if name == 'pc_screen' else {}
            res = rpc('tools/call', {'name': name, 'arguments': args}, timeout=20)
        except Exception as e:
            log('call fail ' + str(e)[:80])
            return None
        if not res:
            continue
        if res.get('error'):
            continue
        result = res.get('result') or {}
        parts = result.get('content') or []
        for p in parts:
            if p.get('type') == 'image' and p.get('data'):
                try:
                    return base64.b64decode(p['data'])
                except Exception:
                    pass
            if p.get('type') == 'text':
                t = p.get('text') or ''
                if len(t) > 5000:
                    try:
                        return base64.b64decode(t)
                    except Exception:
                        pass
        sc = result.get('structuredContent')
        if isinstance(sc, dict):
            for k in ('image', 'data', 'base64', 'png', 'jpeg'):
                if isinstance(sc.get(k), str) and len(sc[k]) > 5000:
                    try:
                        return base64.b64decode(sc[k])
                    except Exception:
                        pass
        return None
    return None

def main():
    log('live_frames start')
    if not URL or not TOKEN:
        log('bridge not configured'); return
    ok = init()
    if not ok:
        time.sleep(2)
        init()
    fails = 0
    while True:
        t0 = time.time()
        try:
            b = grab()
            if b and len(b) > 2000:
                with open(OUT + '.tmp', 'wb') as f:
                    f.write(b)
                os.replace(OUT + '.tmp', OUT)
                with open(META, 'w') as f:
                    json.dump({'at': int(time.time() * 1000), 'bytes': len(b)}, f)
                fails = 0
            else:
                fails += 1
                if fails % 20 == 1:
                    log('no frame (fails=%d)' % fails)
                    if fails % 60 == 1:
                        SID = None
                        init()
        except Exception as e:
            log('loop err ' + str(e)[:100])
            SID = None
            time.sleep(1)
        dt = time.time() - t0
        time.sleep(max(0.3, 2.5 - dt))

if __name__ == '__main__':
    main()
