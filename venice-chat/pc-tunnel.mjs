/* 25 Dec: PC <-> VPS persistent tunnel (long-poll).
 * PC ek lambi-poll request khuli rakhta hai; VPS usi par command bhejta hai.
 * Socket na ho to agent-tools purane HTTP bridge par gir jata hai (fallback).
 */
import fs from 'node:fs';

const TOKEN_FILE = '/opt/venice-chat/pc_sock_token.txt';
const HOLD_MS = 25000;
const ALIVE_MS = 45000;

let token = null;
try { token = (fs.readFileSync(TOKEN_FILE, 'utf8') || '').trim() || null; } catch { token = null; }

let waiters = [];
let queue = [];
const inflight = new Map();
let lastPoll = 0;
let seq = 0;
const stats = { polls: 0, cmds: 0, lastCmdAt: 0, lastRttMs: 0, since: Date.now() };

function saveToken(t) {
  token = t;
  try { fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 }); } catch (e) { console.log('[pc-sock] token save fail', e && e.message); }
}

function tokOk(t) {
  if (!token) return false;
  return typeof t === 'string' && t.length >= 16 && t === token;
}

function sendJson(res, code, obj) {
  if (res.writableEnded) return;
  if (code === 204) {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const b = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(b),
  });
  res.end(b);
}

export function isAlive() { return lastPoll > 0 && (Date.now() - lastPoll) < ALIVE_MS; }

export function tunnelStats() {
  return {
    alive: isAlive(),
    lastPollAgeMs: lastPoll ? Date.now() - lastPoll : null,
    polls: stats.polls,
    cmds: stats.cmds,
    lastCmdAgeMs: stats.lastCmdAt ? Date.now() - stats.lastCmdAt : null,
    lastRttMs: stats.lastRttMs,
    queued: queue.length,
    waiting: waiters.length,
    tokenSet: !!token,
  };
}

/* PC ka poll: pehla token trust-on-first-use se save hota hai (file 600). */
export function poll(req, res, tok) {
  lastPoll = Date.now();
  stats.polls++;
  if (!token && typeof tok === 'string' && tok.trim().length >= 16) saveToken(tok.trim());
  if (!tokOk(typeof tok === 'string' ? tok.trim() : tok)) { sendJson(res, 401, { error: 'pc sock token galat' }); return; }
  if (queue.length) {
    const cmd = queue.shift();
    stats.cmds++;
    stats.lastCmdAt = Date.now();
    sendJson(res, 200, cmd);
    return;
  }
  let done = false;
  const w = {
    send(cmd) {
      if (done) return;
      done = true;
      clearTimeout(w.timer);
      waiters = waiters.filter((x) => x !== w);
      stats.cmds++;
      stats.lastCmdAt = Date.now();
      sendJson(res, 200, cmd);
    },
  };
  w.timer = setTimeout(() => {
    if (done) return;
    done = true;
    waiters = waiters.filter((x) => x !== w);
    sendJson(res, 204, null);
  }, HOLD_MS);
  req.on('close', () => {
    if (done) return;
    done = true;
    clearTimeout(w.timer);
    waiters = waiters.filter((x) => x !== w);
  });
  waiters.push(w);
}

export function result(res, tok, body) {
  if (!tokOk(typeof tok === 'string' ? tok.trim() : tok)) { sendJson(res, 401, { error: 'pc sock token galat' }); return; }
  const id = body && body.id;
  const p = id && inflight.get(id);
  if (p) {
    inflight.delete(id);
    clearTimeout(p.timer);
    p.resolve({ status: Number(body.status) || 0, headers: body.headers || {}, text: typeof body.text === 'string' ? body.text : '' });
  }
  sendJson(res, 200, { ok: true, matched: !!p });
}

/* agent-tools se: ek JSON-RPC request tunnel par bhejo aur jawab lo. */
export function rpc(url, headers, bodyStr, timeoutMs) {
  if (!isAlive()) return Promise.reject(new Error('pc sock band hai'));
  const id = 'c' + (++seq) + '-' + Date.now().toString(36);
  const cmd = { id, url, headers: headers || {}, body: bodyStr };
  const p = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      inflight.delete(id);
      reject(new Error('pc sock timeout'));
    }, Math.max(1000, Math.min(Number(timeoutMs) || 15000, 20000)));
    inflight.set(id, { resolve, reject, timer });
  });
  const t0 = Date.now();
  const w = waiters.shift();
  if (w) w.send(cmd);
  else queue.push(cmd);
  return p.then((r) => { stats.lastRttMs = Date.now() - t0; return r; });
}

export function sockClientSource(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
