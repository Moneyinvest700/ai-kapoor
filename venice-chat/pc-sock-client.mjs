/* 25 Dec: PC side of the Ai Kapoor tunnel.
 * VPS par /ak/api/pc/poll khuli rakhta hai; jo command aati hai use local MCP bridge
 * (ya jo bhi url VPS bheje) par bhej ke jawab /ak/api/pc/result par wapas karta hai.
 * VPS na mile to 1s baad dobara koshish — boot par scheduled task se khud chalta hai.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const VPS = process.env.AK_VPS || 'https://ak.example.com';
const TOKF = process.env.AK_SOCK_TOKEN || 'C:\\pcagent\\pc_sock_token.txt';
const LOGF = 'C:\\pcagent\\pc-sock.log';
const HOLD_MS = 30000;

let token = '';
try { token = fs.readFileSync(TOKF, 'utf8').trim(); } catch { token = ''; }
if (!token || token.length < 16) {
  token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKF, token, { mode: 0o600 });
}

function log(...a) {
  const line = new Date().toISOString() + ' ' + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  try { fs.appendFileSync(LOGF, line + '\n'); } catch {}
  if (process.stdout) { try { process.stdout.write(line + '\n'); } catch {} }
}

function trimLog() {
  try { const st = fs.statSync(LOGF); if (st.size > 2_000_000) fs.truncateSync(LOGF, 0); } catch {}
}

async function pollOnce() {
  const r = await fetch(VPS + '/ak/api/pc/poll', {
    method: 'POST',
    headers: { 'x-pc-sock': token, 'content-length': '0' },
    signal: AbortSignal.timeout(HOLD_MS + 15000),
  });
  if (r.status === 204) return null;
  if (r.status === 401) { log('401 token reject'); await new Promise((s) => setTimeout(s, 5000)); return null; }
  if (!r.ok) { log('poll http', r.status); return null; }
  return await r.json();
}

async function runCmd(cmd) {
  const t0 = Date.now();
  let out = { id: cmd.id, status: 0, headers: {}, text: '' };
  try {
    const r = await fetch(cmd.url, {
      method: 'POST',
      headers: Object.assign({}, cmd.headers),
      body: cmd.body,
      signal: AbortSignal.timeout(180000),
    });
    const text = await r.text();
    const h = {};
    r.headers.forEach((v, k) => { h[k] = v; });
    out = { id: cmd.id, status: r.status, headers: h, text };
  } catch (e) {
    out = { id: cmd.id, status: 0, headers: {}, text: '', error: String((e && e.message) || e) };
  }
  const ms = Date.now() - t0;
  for (let i = 0; i < 5; i++) {
    try {
      const rr = await fetch(VPS + '/ak/api/pc/result', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pc-sock': token },
        body: JSON.stringify(out),
        signal: AbortSignal.timeout(20000),
      });
      if (rr.ok) break;
      log('result http', rr.status);
    } catch (e) { log('result post fail', String((e && e.message) || e)); }
    await new Promise((s) => setTimeout(s, 700));
  }
  log('cmd', cmd.id, 'local=' + ms + 'ms', 'status=' + out.status);
}

let running = true;
async function loop() {
  log('start vps=' + VPS);
  let lastTrim = 0;
  while (running) {
    try {
      const cmd = await pollOnce();
      if (cmd && cmd.id) await runCmd(cmd);
    } catch (e) {
      log('loop error', String((e && e.message) || e));
      await new Promise((s) => setTimeout(s, 1000));
    }
    if (Date.now() - lastTrim > 600000) { lastTrim = Date.now(); trimLog(); }
  }
}

process.on('SIGTERM', () => { running = false; process.exit(0); });
process.on('uncaughtException', (e) => log('uncaught', String((e && e.message) || e)));
loop();
