#!/usr/bin/env python3
"""Venice down ho to /ak ka chat Gemini se chale — chhota OpenAI-compatible shim."""
import json, os, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = open('/opt/venice-gateway/gemini_key.txt').read().strip()
UP = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
MODEL = os.environ.get('SHIM_MODEL', 'gemini-2.5-flash')
PORT = int(os.environ.get('SHIM_PORT', '8913'))


class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def _cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')

    def do_OPTIONS(self):
        self.send_response(200); self._cors(); self.send_header('Content-Length', '0'); self.end_headers()

    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        raw = self.rfile.read(n)
        try:
            body = json.loads(raw or b'{}')
        except Exception:
            body = {}
        body['model'] = MODEL
        body.pop('mind', None)
        stream = bool(body.get('stream'))
        data = json.dumps(body).encode()
        req = urllib.request.Request(UP, data=data, headers={
            'content-type': 'application/json',
            'authorization': 'Bearer ' + KEY,
        })
        try:
            up = urllib.request.urlopen(req, timeout=120)
        except urllib.error.HTTPError as e:
            msg = e.read().decode('utf-8', 'replace')[:400]
            out = json.dumps({'error': {'message': 'gemini shim: ' + msg}}).encode()
            self.send_response(e.code); self._cors()
            self.send_header('content-type', 'application/json')
            self.send_header('content-length', str(len(out)))
            self.end_headers(); self.wfile.write(out); return
        except Exception as e:
            out = json.dumps({'error': {'message': 'gemini shim: ' + str(e)[:200]}}).encode()
            self.send_response(502); self._cors()
            self.send_header('content-type', 'application/json')
            self.send_header('content-length', str(len(out)))
            self.end_headers(); self.wfile.write(out); return

        if stream:
            self.send_response(200); self._cors()
            self.send_header('content-type', 'text/event-stream; charset=utf-8')
            self.send_header('cache-control', 'no-cache, no-transform')
            self.send_header('connection', 'close')
            self.end_headers()
            try:
                while True:
                    chunk = up.read(1)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            except Exception:
                pass
            return

        out = up.read()
        self.send_response(200); self._cors()
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(out)))
        self.end_headers(); self.wfile.write(out)


if __name__ == '__main__':
    print('gemini shim on', PORT, 'model', MODEL, flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
