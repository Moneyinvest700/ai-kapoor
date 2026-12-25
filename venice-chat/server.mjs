#!/usr/bin/env node
/**
 * venice-chat — chhota proxy + static server (do pages, ek hi process).
 *
 *  /chat      -> chat + voice page (custom SSE events)
 *  /ak        -> "Ai Kapoor Uncensored Chat" page (OpenAI-style SSE passthrough)
 *  /chat/api/*, /ak/api/*  -> upstream Venice gateways (VPS primary, PC fallback)
 *
 * API key sirf server par file se padhi jati hai; browser tak kabhi nahi jati.
 * Key kabhi log nahi hoti.
 *
 * Node 22, koi dependency nahi (sirf built-in http/fs/fetch).
 */

import http from 'node:http';
import { agentTurn, pcTypeToolbar, pcKeyToolbar, pcBridge } from './agent-tools.mjs';
import { pcAgent } from './pc-agent.mjs';
import { poll as pcPoll, result as pcResult, tunnelStats, sockClientSource } from './pc-tunnel.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8901);
const HOST = process.env.HOST || '127.0.0.1';
const KEY_FILE = process.env.VENICE_KEY_FILE || '/opt/venice-chat/api_key.txt';
const PRIMARY = (process.env.VENICE_PRIMARY || 'https://ak.example.com/v1').replace(/\/+$/, '');
const FALLBACK = (process.env.VENICE_FALLBACK || 'https://pc.example.com/veniceapi/v1').replace(/\/+$/, '');
const DEFAULT_MODEL = process.env.VENICE_MODEL || 'venice-uncensored-1-2';
const FIRST_BYTE_MS = Number(process.env.FIRST_BYTE_MS || 8000);
const PROBE_MS = Number(process.env.PROBE_MS || 4000);
const MODELS_TTL_MS = 5 * 60 * 1000;
const HEALTH_TTL_MS = 30 * 1000;
const RATE_LIMIT = Number(process.env.RATE_LIMIT || 90); // per IP per 10 min
const CHAT_TOKEN = (process.env.CHAT_TOKEN || '').trim();
const CHAT_FILE = process.env.HTML_FILE || path.join(HERE, 'public', 'index.html');
const AK_FILE = process.env.AK_FILE || path.join(HERE, 'public', 'ak.html');
const MEETING_FILE = path.join(HERE, 'public', 'meeting.html');
const MAX_BODY = 512 * 1024;
const MAX_MESSAGES = 40;

const startedAt = Date.now();

/* ---------------------------------------------------------------- key ---- */

let keyCache = { value: '', mtime: 0 };

function key() {
  const env = (process.env.VENICE_KEY || '').trim();
  if (env) return env;
  try {
    const st = fs.statSync(KEY_FILE);
    if (st.mtimeMs !== keyCache.mtime) {
      keyCache = { value: fs.readFileSync(KEY_FILE, 'utf8').trim(), mtime: st.mtimeMs };
    }
    return keyCache.value;
  } catch {
    return '';
  }
}

/* ----------------------------------------------------------- endpoints --- */

const GEMINI_SHIM = 'http://127.0.0.1:8913/v1';

function endpoints() {
  return [
    { name: 'vps', label: 'VPS', url: PRIMARY },
    { name: 'pc', label: 'PC', url: FALLBACK },
    // Venice web session down ho (Cloudflare/cookie) to bhi page chalta rahe
    { name: 'gemini', label: 'Gemini', url: GEMINI_SHIM },
  ];
}

/* -------------------------------------------------------------- helpers -- */

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sseHeaders(extra) {
  return Object.assign(
    {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
    extra || {}
  );
}

function sse(res, obj) {
  if (res.writableEnded) return;
  res.write('data: ' + JSON.stringify(obj) + '\n\n');
}

/* 25 Dec: PC/live jawab sahi format me — /ak ko OpenAI-style chunks chahiye,
   warna client khaali jawab samajh kar error dikha deta hai. */
function liveReply(res, mode, text, stepText) {
  const t = String(text || '');
  if (mode === 'json') {
    json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: t } }], steps: stepText ? [stepText] : [] });
    return;
  }
  if (!res.headersSent) res.writeHead(200, sseHeaders({ 'X-Venice-Source': 'live', 'X-Venice-Model': 'gemini-4-live' }));
  if (mode === 'raw') {
    if (stepText) sse(res, { type: 'step', text: stepText });
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] }) + '\n\n');
    res.write('data: [DONE]\n\n');
  } else {
    sse(res, { type: 'start', source: 'live', model: 'gemini-4-live', agent: true });
    if (stepText) sse(res, { type: 'step', text: stepText });
    sse(res, { type: 'delta', text: t });
    sse(res, { type: 'done', source: 'live', chars: t.length, steps: [] });
  }
  try { res.end(); } catch (e) {}
}

/* 25 Dec: Gemini Live brain — PC command live screen dekh kar chalta hai */
const LIVE_BRAIN = 'http://127.0.0.1:8912';
const PC_INTENT = /(khol|kholo|band|bandh|close|open|type|likh|likho|click|dabao|press|screenshot|screen|tab|window|notepad|chrome|brave|chatgpt|you\s*tube|minimi|maximi|refresh|reload|scroll|save karo|copy karo|paste|pc |computer|desktop|browser|url|play karo|chalao|esc|enter|backspace|ctrl|volume|mute|pause|resume|खोल|बंद|लिख|दबा|क्लिक|स्क्रीन|विंडो|टैब)/i;

function isPcIntent(text) {
  const t = String(text || '');
  if (!t || t.length > 400) return false;
  return PC_INTENT.test(t);
}

/* 25 Dec: "close youtube" jaisa seedha command — window title match karke band,
   Venice ko andhere me click karne ki zaroorat nahi. */
const PC_APP_WORDS = ['you tube', 'youtube', 'chrome', 'brave', 'notepad', 'whatsapp', 'telegram', 'spotify', 'edge', 'vlc', 'explorer', 'folder', 'settings', 'calculator', 'paint'];

function pcCloseTarget(text) {
  const t = String(text || '').toLowerCase();
  if (!/(close|band|bandh|बंद)/i.test(t)) return null;
  for (const w of PC_APP_WORDS) {
    if (t.indexOf(w) >= 0) return w === 'you tube' ? 'youtube' : w;
  }
  return null;
}

const PC_OPEN_MAP = [
  ['you tube', 'https://www.youtube.com'], ['youtube', 'https://www.youtube.com'],
  ['chatgpt', 'https://chatgpt.com'], ['whatsapp', 'https://web.whatsapp.com'],
  ['gmail', 'https://mail.google.com'], ['google', 'https://www.google.com'],
  ['calculator', 'calc.exe'], ['notepad', 'notepad.exe'], ['paint', 'mspaint.exe'],
  ['chrome', 'chrome.exe'], ['explorer', 'explorer.exe'],
];

function pcOpenTarget(text) {
  const t = String(text || '').toLowerCase().trim();
  if (t.split(/\s+/).length > 6) return null;
  if (!/(open|khol|kholo|खोल|chalao|start)/i.test(t)) return null;
  if (/(close|band|bandh|बंद)/i.test(t)) return null;
  for (const [w, cmd] of PC_OPEN_MAP) {
    if (t.indexOf(w) >= 0) return { word: w === 'you tube' ? 'youtube' : w, cmd };
  }
  return null;
}

async function pcOpenApp(word, cmd) {
  const w = String(word || '').replace(/[^a-z0-9 ]/gi, '').trim();
  const c = String(cmd || '').replace(/["']/g, '');
  if (!w || !c) return { ok: false, out: '' };
  const script = 'Start-Process "' + c + '"; Start-Sleep -Seconds 4; $m = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -match \'' + w + '\' }); if ($m.Count -gt 0) { "OPENED: " + $m[0].MainWindowTitle } else { "STARTED" }';
  const r = await pcBridge('pc_exec', { lang: 'ps1', script, timeout_ms: 40000 });
  return { ok: !!(r && r.ok), out: String((r && (r.result || r.error)) || '') };
}

/* 25 Dec: har PC task ke baad PC ki screen par hi chhota notice */
async function pcNotice(text) {
  try {
    const b64 = Buffer.from(String(text || '').slice(0, 180), 'utf8').toString('base64');
    const script = "$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "'));"
      + "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;"
      + "$f = New-Object System.Windows.Forms.Form; $f.FormBorderStyle='None'; $f.TopMost=$true;"
      + "$f.ShowInTaskbar=$false; $f.BackColor=[System.Drawing.Color]::FromArgb(16,16,16);"
      + "$f.Size=New-Object System.Drawing.Size(660,104);"
      + "$sw=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea;"
      + "$f.Location=New-Object System.Drawing.Point([int](($sw.Width-660)/2),16);"
      + "$l=New-Object System.Windows.Forms.Label; $l.Text=$t;"
      + "$l.ForeColor=[System.Drawing.Color]::FromArgb(246,246,246);"
      + "$l.Font=New-Object System.Drawing.Font('Nirmala UI',13); $l.Dock='Fill'; $l.TextAlign='MiddleCenter';"
      + "$f.Controls.Add($l); $f.Show(); Start-Sleep -Seconds 9; $f.Close()";
    await pcBridge('pc_exec', { lang: 'ps1', script, timeout_ms: 25000 });
  } catch (e) { /* notice na dikhe to kaam par asar nahi */ }
}

async function pcCloseWindow(word) {
  const w = String(word || '').replace(/[^a-z0-9 ]/gi, '').trim();
  if (!w) return { ok: false, out: '' };
  const script = "$m = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -match '" + w + "' }); if ($m.Count -eq 0) { 'NONE' } else { $m | ForEach-Object { $t = $_.MainWindowTitle; $null = $_.CloseMainWindow(); Start-Sleep -Milliseconds 400; 'CLOSED: ' + $t } }";
  const r = await pcBridge('pc_exec', { lang: 'ps1', script, timeout_ms: 45000 });
  const out = String((r && (r.result || r.error)) || '');
  return { ok: !!(r && r.ok), out };
}

function brainPost(pathname, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(bodyObj || {});
    const req = http.request(LIVE_BRAIN + pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      timeout: timeoutMs || 90000,
    }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('brain ka jawab samajh nahi aaya')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('brain timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

function brainGet(pathname, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request(LIVE_BRAIN + pathname, { method: 'GET', timeout: timeoutMs || 4000 }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('brain status samajh nahi aaya')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('brain status timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function pcLiveAnswer(res, mode, text) {
  let steps = [];
  let result = '';
  try {
    const r = await brainPost('/task', { instruction: text }, 150000);
    steps = r.steps || [];
    result = r.result || r.error || 'kuch nahi hua';
  } catch (e) {
    result = 'नहीं हो पाया — live brain se jawab nahi aaya (' + String((e && e.message) || e).slice(0, 120) + ')';
  }
  if (mode === 'json') {
    json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: result } }], steps });
    return;
  }
  if (!res.headersSent) res.writeHead(200, sseHeaders());
  sse(res, { type: 'start', source: 'live', model: 'gemini-4-live', agent: true });
  for (const s of steps) sse(res, { type: 'step', text: s });
  sse(res, { type: 'delta', text: result });
  sse(res, { type: 'done', source: 'live', chars: result.length, steps });
  try { res.end(); } catch (e) { /* ignore */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveFile(res, file) {
  const buf = fs.readFileSync(file);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': buf.length,
  });
  res.end(buf);
}

/* -------------------------------------------------------- rate limiting -- */

const hits = new Map(); // ip -> { count, reset }

function limited(ip) {
  const now = Date.now();
  let e = hits.get(ip);
  if (!e || now > e.reset) {
    e = { count: 0, reset: now + 10 * 60 * 1000 };
    hits.set(ip, e);
  }
  e.count += 1;
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
  }
  return e.count > RATE_LIMIT;
}

function clientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

/* --------------------------------------------------------- token gate ---- */

function parseCookies(header) {
  const out = {};
  (header || '').toString().split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

/** CHAT_TOKEN set hone par hi lagta hai (dono pages par). Warna sab khula. */
function tokenOk(req, url) {
  if (!CHAT_TOKEN) return true;
  if (req.headers['x-chat-token'] === CHAT_TOKEN) return true;
  if (parseCookies(req.headers.cookie).vc_token === CHAT_TOKEN) return true;
  if (url.searchParams.get('k') === CHAT_TOKEN) return true;
  return false;
}

/* ------------------------------------------------------------- upstream -- */

async function fetchModels(ep) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), PROBE_MS);
  try {
    const r = await fetch(ep.url + '/models', {
      headers: { Authorization: 'Bearer ' + key(), Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    return list
      .map((m) => (typeof m === 'string' ? m : m && (m.id || m.name)))
      .filter((x) => typeof x === 'string' && x.length > 0);
  } finally {
    clearTimeout(timer);
  }
}

let modelsCache = { at: 0, data: null };

async function getModels() {
  if (modelsCache.data && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.data;
  const errs = [];
  for (const ep of endpoints()) {
    try {
      const ids = await fetchModels(ep);
      if (!ids.length) throw new Error('empty model list');
      const data = {
        source: ep.name,
        models: ids,
        default_model: ids.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : ids[0],
      };
      modelsCache = { at: Date.now(), data };
      return data;
    } catch (e) {
      errs.push(ep.name + ': ' + String((e && e.message) || e));
    }
  }
  throw new Error(errs.join(' | '));
}

let healthCache = { at: 0, data: null };

async function getHealth() {
  if (healthCache.data && Date.now() - healthCache.at < HEALTH_TTL_MS) return healthCache.data;
  const probe = async (ep) => {
    try {
      const ids = await fetchModels(ep);
      return { up: ids.length > 0, models: ids.length, error: null };
    } catch (e) {
      return { up: false, models: 0, error: String((e && e.message) || e) };
    }
  };
  const [vps, pc] = await Promise.all([probe(endpoints()[0]), probe(endpoints()[1])]);
  const data = {
    ok: vps.up || pc.up,
    key_loaded: key().length > 0,
    primary: { name: 'vps', url: PRIMARY, ...vps },
    fallback: { name: 'pc', url: FALLBACK, ...pc },
    default_model: DEFAULT_MODEL,
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
  };
  healthCache = { at: Date.now(), data };
  return data;
}

let modelsRefreshing = null;

/** Background me list taaza karo — request ko kabhi block na kare. */
function refreshModelsSoon() {
  if (modelsRefreshing) return modelsRefreshing;
  modelsRefreshing = getModels()
    .catch(() => null)
    .finally(() => {
      modelsRefreshing = null;
    });
  return modelsRefreshing;
}

/**
 * Maanga hua model gateway ki list me hai ya nahi. Na ho to default par
 * (aur default bhi na ho to list ke pehle model par) — 400 dene ke bajaye.
 * List cache se padhte hain, taaki upstream slow ho to bhi jawab late na ho.
 */
function resolveModel(requested) {
  const wanted = typeof requested === 'string' ? requested.trim() : '';
  if (!wanted) return { model: DEFAULT_MODEL, replaced: false, requested: '' };

  const list = modelsCache.data ? modelsCache.data.models : null;
  if (!list) {
    refreshModelsSoon();
    return { model: wanted, replaced: false, requested: wanted, note: 'model list warming' };
  }
  if (Date.now() - modelsCache.at > MODELS_TTL_MS) refreshModelsSoon();
  if (list.includes(wanted)) return { model: wanted, replaced: false, requested: wanted };

  const fallbackModel = list.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : list[0];
  return { model: fallbackModel, replaced: true, requested: wanted };
}


/* ---------------------------------------------------------------- minds --- */
/* minds.json: [{"slug":"coder","name":"Coding Assistant","model":"qwen3-coder-480b-a35b-instruct-turbo","system":"..."}]
   Request me `mind:<slug>` (model field) ya `mind` field aane par uska system prompt aage lagta hai
   aur uska base model use hota hai. File na ho to kuch nahi badalta. */
const MINDS_FILE = process.env.MINDS_FILE || '/opt/venice-chat/minds.json';
let mindsCache = { at: 0, data: [] };

function loadMinds() {
  try {
    const st = fs.statSync(MINDS_FILE);
    if (Date.now() - mindsCache.at < 30000 && mindsCache.data.length) return mindsCache.data;
    const raw = JSON.parse(fs.readFileSync(MINDS_FILE, 'utf8'));
    const list = (Array.isArray(raw) ? raw : raw.minds || [])
      .filter((m) => m && typeof m.slug === 'string' && typeof m.system === 'string')
      .map((m) => ({ slug: m.slug.trim().toLowerCase(), name: m.name || m.slug, model: m.model || '', system: m.system, source_model: m.source_model || '', source_missing: !!m.source_missing, source_gated: !!m.source_gated }));
    mindsCache = { at: Date.now(), data: list, mtime: st.mtimeMs };
    return list;
  } catch {
    return mindsCache.data;
  }
}

function describeMind(m, available, gate) {
  const source = (typeof m.source_model === 'string' ? m.source_model : '').trim();
  // MODEL_ALIASES in venice-web/src/lib/models.mjs maps this web ID to the same served ID.
  const route = source === 'deepseek-v4-1-flash-uncensored' && !available.has(source)
    ? 'deepseek-v4-1-flash-free' : source;
  const gated = gate.models.includes(route) || gate.models.includes(source);
  const status = !source || !m.system.trim() ? 'incomplete'
    : gated && !gate.enabled ? 'credit'
    : !available.size ? 'offline'
    : !available.has(route) ? 'unavailable'
    : 'ready';
  return { slug: m.slug, name: m.name, source_model: source, model: route, status, credit: gated };
}

async function mindDirectory(rows) {
  const available = new Set((await getModels().catch(() => null))?.models || []);
  let gate;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(HERE, '../venice-gateway/credit_models.json'), 'utf8'));
    if (!Array.isArray(config.models)) throw new Error('Invalid credit list');
    gate = { enabled: config.enabled === true, models: config.models };
  } catch {
    // A separate systemd user may not have permission to read the gateway config.
    gate = { enabled: false, models: ["obliteratus-kimi-k3-1-pro","kimi-k3-1-pro","e2ee-kimi-k3-1-pro-p","claude-opus-5-6","claude-sonnet-5-6","claude-fable-5-2","claude-fable-5-1","claude-opus-5-5","claude-opus-5","grok-4-7","arlen-1","glm-5-3-flash-uncensored","mistral-5-flash","qwen-4-max","openai-gpt-63-astra"] };
  }
  return rows.map(m => describeMind(m, available, gate));
}

function checkMindFrame(meta, data) {
  if (!meta.original) return '';
  if (data.id === 'chatcmpl-credit' || data.source === 'credit-gate') return 'mind_credit_required';
  if (data.model_replaced || (data.model && data.model !== meta.model && data.model !== meta.original)) return 'mind_model_mismatch';
  return '';
}

function mindFor(body) {
  const raw = (body && (body.mind || (typeof body.model === 'string' && body.model.startsWith('mind:') ? body.model.slice(5) : ''))) || '';
  const slug = String(raw).trim().toLowerCase();
  if (!slug) return null;
  return loadMinds().find((m) => m.slug === slug) || null;
}

/* ---------------------------------------------------------------- chat --- */

function cleanMessages(input) {
  if (!Array.isArray(input)) throw new Error('messages array chahiye');
  const out = [];
  for (const m of input.slice(-MAX_MESSAGES)) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
    const content = typeof m.content === 'string' ? m.content.slice(0, 12000) : '';
    if (!content.trim()) continue;
    out.push({ role, content });
  }
  if (!out.length) throw new Error('messages khaali hain');
  return out;
}

/* ----- mode "events": /chat page ke liye custom events (start/delta/done) - */

async function streamEvents(res, ep, payload, clientGone, meta) {
  const ctrl = new AbortController();
  const onGone = () => ctrl.abort(new Error('client closed'));
  clientGone.signal.addEventListener('abort', onGone, { once: true });
  let timer = setTimeout(() => ctrl.abort(new Error('first-token timeout')), FIRST_BYTE_MS);
  let started = false;

  try {
    const upstream = await fetch(ep.url + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: 'Bearer ' + key(),
      },
      body: JSON.stringify({ ...payload, stream: true }),
      signal: ctrl.signal,
    });

    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      const err = new Error(ep.name + ' HTTP ' + upstream.status + ' ' + t.replace(/\s+/g, ' ').slice(0, 160));
      err.status = upstream.status;
      throw err;
    }
    if (!upstream.body) throw new Error(ep.name + ' ne body nahi bheji');

    const reader = upstream.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let chars = 0;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });

      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        let j;
        try {
          j = JSON.parse(raw);
        } catch {
          continue;
        }
        if (j.error) throw new Error(ep.name + ' error: ' + String(j.error.message || j.error).slice(0, 160));
        const mismatch = checkMindFrame(meta, j);
        if (mismatch) throw new Error(mismatch);
        const ch = j.choices && j.choices[0];
        const delta = (ch && ch.delta && ch.delta.content) || (ch && ch.message && ch.message.content) || '';
        if (!delta) continue;
        if (!started) {
          started = true;
          clearTimeout(timer);
          timer = null;
          res.writeHead(200, sseHeaders({ 'X-Venice-Source': ep.name, 'X-Venice-Model': payload.model }));
          sse(res, { type: 'start', source: ep.name, model: payload.model, replaced: meta.replaced });
        }
        chars += delta.length;
        sse(res, { type: 'delta', text: delta });
      }
    }

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!started) throw new Error(ep.name + ' ne koi text nahi diya');
    sse(res, { type: 'done', source: ep.name, chars });
    res.end();
    return true;
  } finally {
    if (timer) clearTimeout(timer);
    clientGone.signal.removeEventListener('abort', onGone);
  }
}

/* ----- mode "raw": /ak page ke liye upstream SSE jaisa hai waisa hi ------ */

async function streamRaw(res, ep, payload, clientGone, meta) {
  const ctrl = new AbortController();
  const onGone = () => ctrl.abort(new Error('client closed'));
  clientGone.signal.addEventListener('abort', onGone, { once: true });
  let timer = setTimeout(() => ctrl.abort(new Error('first-token timeout')), FIRST_BYTE_MS);
  let started = false;

  try {
    const upstream = await fetch(ep.url + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: 'Bearer ' + key(),
      },
      body: JSON.stringify({ ...payload, stream: true }),
      signal: ctrl.signal,
    });

    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      const err = new Error(ep.name + ' HTTP ' + upstream.status + ' ' + t.replace(/\s+/g, ' ').slice(0, 160));
      err.status = upstream.status;
      throw err;
    }
    if (!upstream.body) throw new Error(ep.name + ' ne body nahi bheji');

    const reader = upstream.body.getReader();
    const dec = new TextDecoder();
    let pending = '';
    let head = '';

    const scan = (text) => {
      // pehla asli frame mil gaya? (choices wala data line)
      const lines = text.split('\n');
      for (const line of lines) {
        const l = line.trim();
        if (!l.startsWith('data:')) continue;
        const raw = l.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        try {
          const j = JSON.parse(raw);
          if (j.error) return { error: String(j.error.message || j.error).slice(0, 160) };
          const mismatch = checkMindFrame(meta, j);
          if (mismatch) return { error: mismatch };
          if (Array.isArray(j.choices)) {
            const d0 = j.choices[0] && j.choices[0].delta;
            const c0 = d0 && typeof d0.content === 'string' ? d0.content : '';
            if (c0 && c0.length) return { ok: true };
            return null; // choices aaye par content khaali — abhi shuru nahi
          }
        } catch {
          /* aadha frame, agle chunk me poora hoga */
        }
      }
      return null;
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = dec.decode(value, { stream: true });

      if (!started) {
        pending += text;
        const verdict = scan(pending);
        if (verdict && verdict.error) throw new Error(ep.name + ' error: ' + verdict.error);
        if (verdict && verdict.ok) {
          started = true;
          clearTimeout(timer);
          timer = null;
          head = ep.name;
          res.writeHead(200, sseHeaders({ 'X-Venice-Source': ep.name, 'X-Venice-Model': payload.model }));
          res.write(pending);
          pending = '';
        }
      } else {
        res.write(text);
      }
    }

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!started) throw new Error(ep.name + ' ne koi text nahi diya');
    res.end();
    return true;
  } finally {
    if (timer) clearTimeout(timer);
    clientGone.signal.removeEventListener('abort', onGone);
  }
}

/* ----- mode "json": stream=false wale clients ke liye -------------------- */

async function callJson(ep, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), FIRST_BYTE_MS * 4);
  try {
    const r = await fetch(ep.url + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ' + key(),
      },
      body: JSON.stringify({ ...payload, stream: false }),
      signal: ctrl.signal,
    });
    const text = await r.text();
    if (!r.ok) {
      const err = new Error(ep.name + ' HTTP ' + r.status + ' ' + text.replace(/\s+/g, ' ').slice(0, 160));
      err.status = r.status;
      throw err;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(ep.name + ' ne JSON nahi bheja');
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function proxyChat(req, res, payload, mode, meta) {
  const clientGone = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) clientGone.abort();
  });

  if (mode === 'json') {
    const errs = [];
    for (const ep of endpoints()) {
      try {
        const data = await callJson(ep, payload);
        const mismatch = checkMindFrame(meta, data);
        if (mismatch) return json(res, 502, { error: mismatch });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Venice-Source': ep.name,
          'X-Venice-Model': payload.model,
        });
        res.end(JSON.stringify({ ...data, model: payload.model, source: ep.name, model_replaced: meta.replaced }));
        return;
      } catch (e) {
        errs.push(String((e && e.message) || e));
      }
    }
    json(res, 502, { error: 'dono API se jawab nahi aaya', detail: errs });
    return;
  }

  const errs = [];
  const fn = mode === 'raw' ? streamRaw : streamEvents;

  for (const ep of endpoints()) {
    let attempt = 0;
    for (;;) {
      try {
        await fn(res, ep, payload, clientGone, meta);
        return;
      } catch (e) {
        const msg = String((e && e.message) || e);
        errs.push(msg);
        if (res.headersSent) {
          if (mode === 'raw') {
            res.write('data: ' + JSON.stringify({ error: { message: 'stream toot gaya: ' + msg } }) + '\n\n');
            res.write('data: [DONE]\n\n');
          } else {
            sse(res, { type: 'error', message: 'stream toot gaya: ' + msg });
          }
          res.end();
          return;
        }
        if (clientGone.signal.aborted) return;

        // model galat nikla (400/404) to usi endpoint par default se ek retry
        const badModel = e && (e.status === 400 || e.status === 404);
        if (!meta.original && badModel && attempt === 0 && payload.model !== DEFAULT_MODEL) {
          attempt = 1;
          meta = { ...meta, replaced: true, requested: meta.requested || payload.model };
          payload = { ...payload, model: DEFAULT_MODEL };
          continue;
        }
        break;
      }
    }
  }

  // EMPTY_RETRY: khaali jawab par ek baar poora model call dobara
  for (const ep of endpoints()) {
    try {
      await fn(res, ep, payload, clientGone, meta);
      return;
    } catch (e) {
      errs.push(String((e && e.message) || e));
      if (res.headersSent || clientGone.signal.aborted) return;
    }
  }

  if (!res.headersSent) {
    // EMPTY_FALLBACK: phir bhi khaali — PC ka kaam lagta hai to task chala do,
    // warna dead error ki jagah seedhi baat.
    const lastU = [...(payload.messages || [])].reverse().find((m) => m && m.role === 'user');
    const uText = lastU ? String(lastU.content || '') : '';
    if (payload && payload.pcForce === true || isPcIntent(uText)) {
      const ack2 = 'ठीक भाई, PC पर कर रहा हूँ.';
      brainPost('/task', { instruction: uText }, 180000).catch(() => {});
      liveReply(res, mode, ack2, 'task shuru: ' + uText.slice(0, 80));
      return;
    }
    liveReply(res, mode, 'Gateway से इस बार कुछ नहीं आया — दोबारा भेज दे. PC का काम हो तो सीधे बोल, मैं स्क्रीन देखकर कर दूंगा.', '');
  }
}

/* --------------------------------------------------------------- server -- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname.indexOf("/api/chat") >= 0) { try { console.log("[req]", new Date().toISOString(), req.method, url.pathname, "ua=" + String(req.headers["user-agent"] || "").slice(0, 40), "xff=" + String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")); } catch (e) {} }
  let p = url.pathname;
  let app = 'chat';

  // Traefik routes: /chat (chat+voice page) aur /ak (Ai Kapoor page)
  if (p === '/ak' || p.startsWith('/ak/')) {
    app = 'ak';
    p = p.slice('/ak'.length) || '/';
  } else if (p === '/chat' || p.startsWith('/chat/')) {
    p = p.slice('/chat'.length) || '/';
  }

  if (app === 'ak' && p === '/api/chat') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') { res.writeHead(200, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' }); res.end(); return; }
  }
  try {
    // 25 Dec: live PC screen pipeline (frame pusher -> phone panel)
    if (app === 'ak' && p === '/api/pc/frame' && req.method === 'POST') {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size < 4 * 1024 * 1024) chunks.push(c); });
      req.on('end', () => {
        try {
          const buf = Buffer.concat(chunks);
          if (buf.length > 1000) {
            fs.writeFileSync('/opt/venice-chat/run/pc-live.jpg', buf);
            fs.writeFileSync('/opt/venice-chat/run/pc-live.meta', JSON.stringify({ at: Date.now(), bytes: buf.length, by: String(req.headers['x-pc-name'] || 'pc') }));
          }
          json(res, 200, { ok: true, bytes: buf.length });
        } catch (e) { json(res, 500, { ok: false, error: String(e && e.message || e) }); }
      });
      return;
    }
    if (app === 'ak' && p === '/api/pc/live.jpg' && req.method === 'GET') {
      try {
        const buf = fs.readFileSync('/opt/venice-chat/run/pc-live.jpg');
        let meta = {};
        try { meta = JSON.parse(fs.readFileSync('/opt/venice-chat/run/pc-live.meta', 'utf8')); } catch (e2) {}
        const age = meta.at ? Date.now() - meta.at : null;
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': buf.length, 'X-Frame-Age-Ms': String(age === null ? -1 : age) });
        res.end(buf);
      } catch (e) { json(res, 404, { error: 'frame nahi hai' }); }
      return;
    }
    if (app === 'ak' && p === '/api/pc/live/pc-live.ps1' && req.method === 'GET') {
      try {
        const buf = fs.readFileSync(path.join(HERE, 'public', 'pc-live.ps1'));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
        res.end(buf);
      } catch (e) { json(res, 404, { error: 'ps1 nahi mila' }); }
      return;
    }
    if (app === 'ak' && p === '/api/pc/live/status' && req.method === 'GET') {
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync('/opt/venice-chat/run/pc-live.meta', 'utf8')); } catch (e3) {}
      const age = meta.at ? Date.now() - meta.at : null;
      let brain = {};
      try { brain = await brainGet('/status'); } catch (e) { brain = {}; }
      json(res, 200, {
        frame: { age_ms: age, bytes: meta.bytes || 0, fresh: age !== null && age < 15000 },
        control: (brain && brain.control) || { on: false, step: 'idle' },
        steps: (brain && brain.steps) || [],
        result: (brain && brain.result) || "",
      });
      return;
    }

    // 25 Dec: PC toolbar (keys + type box) — wahi verified typing path
    if (app === 'ak' && p === '/api/pc/key' && req.method === 'POST') {
      let kb = {};
      try { kb = await readBody(req); } catch (e) {}
      try {
        const r = await pcKeyToolbar(String(kb.keys || ''));
        json(res, 200, { ok: !!(r && r.ok), result: r });
      } catch (e) { json(res, 500, { ok: false, error: String((e && e.message) || e) }); }
      return;
    }
    if (app === 'ak' && p === '/api/pc/type' && req.method === 'POST') {
      let tb = {};
      try { tb = await readBody(req); } catch (e) {}
      const text = String(tb.text || '');
      if (!text) { json(res, 400, { ok: false, error: 'text khaali hai' }); return; }
      try {
        const r = await pcTypeToolbar(text);
        json(res, 200, { ok: !!(r && r.ok), method: r && r.method, verified: r && r.verified, tried: r && r.tried, error: r && r.error });
      } catch (e) { json(res, 500, { ok: false, error: String((e && e.message) || e) }); }
      return;
    }

    if (app === 'ak' && p === '/api/pc/poll' && req.method === 'POST') {
      pcPoll(req, res, req.headers['x-pc-sock']);
      return;
    }
    if (app === 'ak' && p === '/api/pc/result' && req.method === 'POST') {
      let b = {}; try { b = await readBody(req); } catch {}
      pcResult(res, req.headers['x-pc-sock'], b);
      return;
    }
    if (app === 'ak' && p === '/api/pc/sock/status' && req.method === 'GET') {
      json(res, 200, tunnelStats());
      return;
    }
    if (app === 'ak' && p === '/api/pc/sock-client.mjs' && req.method === 'GET') {
      const src = sockClientSource('/opt/venice-chat/pc-sock-client.mjs');
      if (!src) { json(res, 404, { error: 'client nahi mila' }); return; }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(src) });
      res.end(src);
      return;
    }

    if (!tokenOk(req, url)) {
      json(res, 401, { error: 'token chahiye (?k=...)' });
      return;
    }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      serveFile(res, app === 'ak' ? AK_FILE : CHAT_FILE);
      return;
    }

    if (req.method === 'GET' && (p === '/health' || p === '/api/health')) {
      json(res, 200, await getHealth());
      return;
    }

    // 25 Dec: computer-use loop (screenshot -> vision model -> action -> verify)
    if (req.method === 'POST' && p === '/api/pc/agent') {
      let body = {};
      try { body = await readBody(req); } catch { body = {}; }
      try {
        // 26 Dec: /api/pc/agent now drives the v2 live brain (same loop the thinking panel reads)
        const instr = String(body.instruction || body.text || '').trim();
        if (!instr) { json(res, 400, { ok: false, error: 'instruction khaali hai' }); return; }
        try {
          await brainPost('/task', { instruction: instr }, 180000);
          json(res, 200, { ok: true, started: true, summary: 'PC task shuru', instruction: instr });
        } catch (e) {
          json(res, 500, { ok: false, error: String((e && e.message) || e) });
        }
      } catch (e) {
        json(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return;
    }

    if (req.method === 'GET' && p.indexOf('/shots/') === 0) {
      const f = path.join(HERE, 'public', 'shots', path.basename(p));
      try {
        const buf = fs.readFileSync(f);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
        res.end(buf);
      } catch { json(res, 404, { error: 'shot nahi mila' }); }
      return;
    }

    if (req.method === 'GET' && p === '/api/minds') {
      const dir = await mindDirectory(loadMinds());
      json(res, 200, {
        routing: 'original-v1',
        minds: dir.map((m) => Object.assign({}, m, {
          source_missing: m.status === 'unavailable' || m.status === 'offline' || m.status === 'incomplete',
          source_gated: m.status === 'credit',
        })),
      });
      return;
    }

    if (app === 'ak' && (p === '/meeting' || p === '/meeting.html')) { serveFile(res, MEETING_FILE); return; }
    if (req.method === 'GET' && p === '/api/models') {
      try {
        json(res, 200, await getModels());
      } catch (e) {
        json(res, 502, { error: 'models nahi mile', detail: String((e && e.message) || e) });
      }
      return;
    }

    if (req.method === 'POST' && p === '/api/chat') {
      if (limited(clientIp(req))) {
        json(res, 429, { error: 'bahut zyada requests, thoda ruko' });
        return;
      }
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        json(res, 400, { error: String(e.message) });
        return;
      }
      let messages;
      try {
        messages = cleanMessages(body.messages);
      } catch (e) {
        json(res, 400, { error: String(e.message) });
        return;
      }
      if (!key()) {
        json(res, 500, { error: 'server par API key nahi mili (' + KEY_FILE + ')' });
        return;
      }

      // mind:<slug> -> uska system prompt + base model
      const requestedMindModel = typeof body.model === 'string' && /^mind:/i.test(body.model.trim());
      const mind = mindFor(body);
      const explicit = requestedMindModel ? body.model.trim().slice(5).toLowerCase() : '';
      if ((requestedMindModel || body.mind) && (!mind || (requestedMindModel && explicit !== mind.slug))) {
        return json(res, 404, { error: 'mind_not_found' });
      }
      let picked;
      if (mind) {
        const [route] = await mindDirectory([mind]);
        let creditFallback = '';
        if (route.status === 'credit') {
          // original model credit maangta hai: chupchap substitute nahi — fallback par chalao aur UI note se batao
          const list = (modelsCache.data && modelsCache.data.models) || [];
          creditFallback = list.includes('venice-uncensored-1-2') ? 'venice-uncensored-1-2' : (list[0] || '');
          if (!creditFallback) return json(res, 402, { error: 'mind_credit', source_model: route.source_model });
          route.model = creditFallback;
          route.credit = true;
        } else if (route.status !== 'ready') {
          return json(res, 503, { error: 'mind_' + route.status, source_model: route.source_model });
        }
        if (body.expected_source_model && body.expected_source_model !== route.source_model) {
          return json(res, 409, { error: 'mind_changed' });
        }
        // A catalogue Mind owns its system instructions. Drop the generic chat personality.
        messages = [{ role: 'system', content: mind.system, mind: mind.slug }].concat(messages.filter(m => m.role !== 'system'));
        picked = { model: route.model, original: creditFallback ? '' : route.source_model, replaced: !!creditFallback, requested: route.source_model, credit: !!creditFallback };
        res.setHeader('X-Venice-Mind', encodeURIComponent(mind.slug));
        res.setHeader('X-Venice-Original-Model', encodeURIComponent(route.source_model));
      } else {
        picked = resolveModel(body.model);
      }
      const payload = { model: picked.model, messages };
      if (Number.isFinite(body.temperature)) payload.temperature = Math.min(2, Math.max(0, body.temperature));
      if (Number.isFinite(body.max_tokens)) payload.max_tokens = Math.min(8192, Math.max(16, body.max_tokens));

      // /ak page OpenAI-style stream maangta hai, /chat page custom events
      const wantsStream = body.stream !== false;
      const mode = !wantsStream ? 'json' : app === 'ak' ? 'raw' : 'events';

      // agentic tools (25 Dec): model tool maange to chalao, phir final answer
      // Selected Minds are chat-only. Never dispatch system or PC tools for these requests.
      // Use the server-resolved mind, and fail closed for invalid/unknown selections.
      const mindSelected = Boolean(mind || requestedMindModel || body.mind || (Array.isArray(body.messages) && body.messages.some((entry) =>
        entry && typeof entry.mind === 'string' && entry.mind)));
      // 25 Dec: PC ka command hai to Gemini Live brain (live screen dekhta hai) chalaye
      const lastUserMsg = [...messages].reverse().find((m) => m && m.role === 'user');
      const userText = lastUserMsg ? String(lastUserMsg.content || '') : '';
      if (body.agent !== false && body.live !== false && (isPcIntent(userText) || body.pcForce === true)) {
        // PC_TASK_ASYNC: task background me chalti hai, jawab turant — request ko 60s tak latka kar
        // rakhnе se Traefik/phone timeout ho kar jhootha "dono gateway fail" aata tha.
        const ack = 'ठीक भाई, PC पर कर रहा हूँ.';
        const openTarget = pcOpenTarget(userText);
        if (openTarget) {
          try {
            const o = await pcOpenApp(openTarget.word, openTarget.cmd);
            const openedRaw = (o.out.match(/OPENED: [^\r\n]+/) || [])[0];
            const opened = openedRaw ? String(openedRaw.replace('OPENED:', '')).replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' ').replace(/\\+$/, '').trim().slice(0, 70) : '';
            if (opened) {
              const okText = 'हाँ भाई, हो गया — ' + openTarget.word + ' खुल गया';
              liveReply(res, mode, okText, 'open: ' + openTarget.cmd);
              pcNotice(okText);
            } else if (/STARTED/.test(o.out)) {
              liveReply(res, mode, 'भाई, ' + openTarget.word + ' chalu kar diya, window का title अभी नहीं दिखा — panel में screen देख ले.', 'open: ' + openTarget.cmd + ' (title nahi mila)');
            } else {
              liveReply(res, mode, 'भाई, ' + openTarget.word + ' खोलने की koshish हुई पर पक्का नहीं — panel में steps देख ले.', 'open fail: ' + String(o.out || '').slice(0, 70));
            }
            return;
          } catch (e) {
            /* bridge na maane to Venice wala rasta */
          }
        }
        let busy = false;
        try { const st = await brainGet('/status', 3000); busy = !!(st && st.control && st.control.on); } catch (e) { busy = false; }
        const kick = () => { brainPost('/task', { instruction: userText }, 180000).catch((e) => { try { console.log('[live] task fail', String(e && e.message || e)); } catch (x) {} }); };
        if (busy) {
          const waitMsg = 'भाई, अभी एक PC काम चल रहा है — उसके खत्म होते ही दोबारा बोलो.';
          liveReply(res, mode, waitMsg, 'ek PC task pehle se chal rahi hai');
          return;
        }
        kick();
        liveReply(res, mode, ack, 'task shuru: ' + userText.slice(0, 80));
        return;
      }

      if (!mindSelected && body.agent !== false) {
        try {
          const handled = await agentTurn({ res, payload, mode, meta: picked, callJson, endpoints, sse });
          if (handled) return;
        } catch (e) {
          if (res.headersSent) { try { res.end(); } catch (x) {} return; }
        }
      }

      await proxyChat(req, res, payload, mode, picked);
      return;
    }

    json(res, 404, { error: 'not found', path: url.pathname });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String((e && e.message) || e) });
    else res.end();
  }
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 65000;

server.listen(PORT, HOST, () => {
  refreshModelsSoon(); // pehla chat request model-list ke intezaar me na ruke
  // key ki value kabhi print nahi hoti
  console.log(
    `venice-chat listening on http://${HOST}:${PORT} | /chat + /ak | primary=${PRIMARY} | fallback=${FALLBACK} | key=${key() ? 'loaded' : 'MISSING'}`
  );
});
