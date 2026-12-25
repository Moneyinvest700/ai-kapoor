/* Ai Kapoor agentic tools — v2 (25 Dec 2026)
   Drop-in replacement for /opt/venice-chat/agent-tools.mjs

   server.mjs ke liye same exports: WORKSPACE, safePath, runShell, runTool, TOOL_SPEC, agentTurn
   Isliye server.mjs me koi badlav zaroori nahi (optional 1-line patch niche comment me).

   Naya is version me:
   - REAL streaming: jawab ke pehle token par hi client ko bhejna shuru (pehle poora jawab ban ke
     phir 40-40 char ke fake chunks me jaata tha).
   - Prefill guard: agar model JSON tool-block se shuru karta hai to kuch bhi stream nahi hota,
     tool chalta hai, phir final jawab live stream hota hai.
   - Parallel tool calls (ek round me kai tools, Promise.all).
   - Naye tools: web_search, open_url, browser, run_python, run_node, list_dir, grep_files, http_request
   - PC tools (gated): pc_tools, pc_look, pc_shot, pc_click, pc_type, pc_key, pc_open, pc_run, pc_call
   - Har tool ka timeout + output cap; har error model ko saaf text me (crash nahi).
   - Safety: workspace ke bahar file nahi, root nahi, delete/shutdown/format blocked, PC sirf permission se.
*/

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { Agent, OpenAICompatibleProvider, ToolRegistry, fallbackPrompt, DEFAULTS } from './agent-runtime.mjs';
import { fastIntent } from './agent-fast.mjs';
import { rpc as pcSockRpc } from './pc-tunnel.mjs';

const FAST_DEDUPE = new Map(); // fast command key -> last run (ms); 10s loop guard

/* ------------------------------------------------------------------ env -- */

function loadEnvFile(file) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    for (const line of txt.split('\n')) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i < 1) continue;
      const k = s.slice(0, i).trim();
      let v = s.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch { /* file optional hai */ }
}
loadEnvFile(process.env.AGENT_ENV_FILE || '/opt/venice-chat/agent-tools.env');

function numEnv(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

export const WORKSPACE = process.env.AGENT_WORKSPACE || '/opt/venice-chat/workspace';
const TMPDIR = path.join(WORKSPACE, '.tmp');
const AGENT_USER = process.env.AGENT_USER || 'agent';

const SHELL_MS = numEnv('AGENT_SHELL_MS', 60000);
const CODE_MS = numEnv('AGENT_CODE_MS', 30000);
const FETCH_MS = numEnv('AGENT_FETCH_MS', 25000);
const PC_MS = numEnv('AGENT_PC_MS', 30000);
const MAX_ROUNDS = numEnv('AGENT_MAX_ROUNDS', 8);
const MAX_OUT = numEnv('AGENT_MAX_OUT', 6000);        // ek tool result me model ko kitne chars
const MAX_FILE = numEnv('AGENT_MAX_FILE', 20000);     // read_file / open_url cap
const FIRST_BYTE_MS = numEnv('FIRST_BYTE_MS', 8000);  // upstream pehla byte (server.mjs wala hi)
const ROUND_MS = numEnv('AGENT_ROUND_MS', 90000);     // ek round ka poora budget
const TOTAL_MS = numEnv('AGENT_TOTAL_MS', 180000);    // poore agent turn ka budget
const MAX_BYTES = 1024 * 1024;

const PC_URL = (process.env.PC_BRIDGE_URL || '').trim();
const PC_TOKEN = (process.env.PC_BRIDGE_TOKEN || '').trim();
const PC_MODE = (process.env.PC_ALLOW || 'keyword').toLowerCase(); // keyword | always | off
const BRAVE_KEY = (process.env.BRAVE_API_KEY || '').trim();
const KEY_FILE = process.env.VENICE_KEY_FILE || '/opt/venice-chat/api_key.txt';
const SEND_TOOLS = String(process.env.AGENT_SEND_TOOLS || '0') === '1';
/* Model routing: pehla round (aur final jawab) Elvis ke chune model se, beech ke tool rounds
   fast model se — jawab ki quality wahi rehti hai, loop tez hota hai.
   Bench (25 Dec, VPS gateway): qwen3-6-27b 1.29-1.62s, gemma-4-26b 1.41s, venice-uncensored-1-2 1.55s,
   glm-5-3-flash 1.61-1.94s, deepseek-v4-1-flash-free 2.26-4.03s. */
const ROUTE = String(process.env.AGENT_ROUTE || '0') === '1';
const FAST_MODEL = (process.env.AGENT_FAST_MODEL || 'qwen3-6-27b').trim();

/* API key: pehle env, phir key file (wahi jo server.mjs padhta hai). Value kabhi log nahi hoti. */
const KEY_CANDIDATES = [KEY_FILE, '/opt/venice-chat/api_key.txt', '/opt/venice-chat/key.txt', '/opt/venice-gateway/api_key.txt'];
let keyCache = { value: '', mtime: 0, from: '' };
function apiKey() {
  const env = (process.env.VENICE_KEY || '').trim();
  if (env) return env;
  for (const f of KEY_CANDIDATES) {
    try {
      const st = fs.statSync(f);
      if (keyCache.from === f && st.mtimeMs === keyCache.mtime) return keyCache.value;
      const v = fs.readFileSync(f, 'utf8').trim();
      if (v) { keyCache = { value: v, mtime: st.mtimeMs, from: f }; return v; }
    } catch { /* agla path */ }
  }
  return keyCache.value || '';
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

/* ---------------------------------------------------------------- utils -- */

function cap(s, n = MAX_OUT) {
  const t = String(s ?? '');
  if (t.length <= n) return t;
  return t.slice(0, n) + `\n…[${t.length - n} chars cut]`;
}

function tailCap(s, n = MAX_OUT) {
  const t = String(s ?? '');
  return t.length <= n ? t : '…[pehle ' + (t.length - n) + ' chars cut]\n' + t.slice(-n);
}

function ok(o) { return Object.assign({ ok: true }, o || {}); }
function bad(msg) { return { ok: false, error: String(msg && msg.message ? msg.message : msg) }; }

function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, {
      timeout: opts.timeout || SHELL_MS,
      maxBuffer: opts.maxBuffer || MAX_BYTES,
      killSignal: 'SIGKILL',
      cwd: opts.cwd,
      env: Object.assign({}, process.env, opts.env || {}),
    }, (err, stdout, stderr) => {
      resolve({
        err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
        killed: !!(err && err.killed),
      });
    });
  });
}

function isRoot() { return typeof process.getuid === 'function' && process.getuid() === 0; }

/* -------------------------------------------------------------- paths ---- */

export function safePath(p) {
  const abs = path.resolve(WORKSPACE, p || '.');
  if (abs !== WORKSPACE && !abs.startsWith(WORKSPACE + path.sep)) {
    throw new Error('path workspace ke bahar hai: ' + p);
  }
  return abs;
}

function insideWorkspace(abs) {
  try {
    const real = fs.realpathSync(path.dirname(abs));
    return real === WORKSPACE || real.startsWith(WORKSPACE + path.sep);
  } catch {
    return true; // dir abhi bana nahi - safePath ne already check kiya
  }
}

function ensureTmp() {
  try { fs.mkdirSync(TMPDIR, { recursive: true }); } catch { /* ignore */ }
  return TMPDIR;
}

function chownAgent(p) {
  if (!isRoot()) return;
  try { fs.chownSync(p, Number(process.env.AGENT_UID || 992), Number(process.env.AGENT_GID || 991)); } catch { /* ignore */ }
}

/* ------------------------------------------------------------- shell ----- */

const BLOCKED = [
  /\brm\s+-rf\s+\/(?!opt\/venice-chat\/workspace)/i, /\bmkfs\b/i, /\bdd\s+if=/i,
  /:\(\)\s*\{/, /\bshutdown\b/i, /\breboot\b/i, /\bpoweroff\b/i, /\bhalt\b/i, /\binit\s+0\b/i,
  /\/etc\/shadow/, /authorized_keys/i, /\buseradd\b/i, /\buserdel\b/i, /\bpasswd\b/i,
  /\bvisudo\b/i, /\bsudo\b/i, /\bsu\s+root\b/i, /\/root\//, /\bchown\s+root/i,
  /\bcurl\b[^|]*\|\s*(ba)?sh/i, /\bwget\b[^|]*\|\s*(ba)?sh/i, /\bnsenter\b/i, /\bdocker\b/i,
  /\bsystemctl\b/i, /\bwipefs\b/i, /\bparted\b/i, /\bfdisk\b/i, /\bcrontab\b/i, /\/etc\/sudoers/,
];

function blockedCmd(cmd) {
  for (const re of BLOCKED) if (re.test(cmd)) return String(re);
  return null;
}

export function runShell(cmd) {
  const text = String(cmd || '');
  const hit = blockedCmd(text);
  if (hit) return Promise.resolve(bad('BLOCKED by policy (' + hit + '): ye command allowed nahi. Elvis ki haan chahiye.'));
  const full = 'cd ' + WORKSPACE + ' && ' + text;
  const file = isRoot() ? 'su' : '/bin/bash';
  const args = isRoot() ? [AGENT_USER, '-s', '/bin/bash', '-c', full] : ['-lc', full];
  return run(file, args, { timeout: SHELL_MS }).then((r) => {
    const body = {
      exit: r.code,
      stdout: tailCap(r.stdout),
      stderr: tailCap(r.stderr, Math.floor(MAX_OUT / 2)),
    };
    if (r.killed) body.note = 'timeout: ' + Math.round(SHELL_MS / 1000) + 's me khatam nahi hui, process band kar diya';
    if (r.err && r.err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') body.note = 'output 1MB se zyada tha, kat gaya — command chhota karo (head/tail/grep)';
    return r.code === 0 && !r.killed ? ok(body) : Object.assign({ ok: false, error: r.killed ? 'TIMEOUT' : 'exit ' + r.code }, body);
  }).catch((e) => bad(e));
}

/* --------------------------------------------------------------- http ---- */

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|169\.254\.|metadata\.google\.internal|\[?::1\]?)/i;

function assertPublic(rawUrl) {
  const u = new URL(String(rawUrl || ''));
  if (!/^https?:$/.test(u.protocol)) throw new Error('sirf http/https chalega');
  if (PRIVATE_HOST.test(u.hostname)) throw new Error('private/local host blocked: ' + u.hostname);
  return u;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#x27;/g, "'").replace(/&hellip;/g, '…')
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(Number(d)); } catch { return m; } });
}

function htmlToText(html) {
  let h = String(html || '');
  h = h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  h = h.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, ''])[1];
  const main = (h.match(/<article[^>]*>([\s\S]*?)<\/article>/i) || h.match(/<main[^>]*>([\s\S]*?)<\/main>/i) || [, h])[1];
  const body = main
    .replace(/<\/(p|div|section|li|tr|h[1-6]|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(body).replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  return { title: decodeEntities(String(title)).trim(), text };
}

async function fetchText(url, opts = {}) {
  const u = assertPublic(url);
  const r = await fetch(u.toString(), {
    method: opts.method || 'GET',
    headers: Object.assign({ 'user-agent': UA, accept: '*/*' }, opts.headers || {}),
    body: opts.body,
    redirect: 'follow',
    signal: AbortSignal.timeout(opts.timeout || FETCH_MS),
  });
  const raw = await r.text();
  return { status: r.status, ok: r.ok, url: r.url || u.toString(), contentType: r.headers.get('content-type') || '', raw };
}

async function openUrl(url) {
  assertPublic(url);
  const r = await fetchText(url);
  const ct = r.contentType.toLowerCase();
  if (/json|text\/plain|xml|csv/.test(ct) && !/html/.test(ct)) {
    return ok({ url: r.url, status: r.status, text: cap(r.raw, MAX_FILE) });
  }
  const t = htmlToText(r.raw);
  return ok({ url: r.url, status: r.status, title: t.title, text: cap(t.text, MAX_FILE) });
}

/* ------------------------------------------------------------ search ----- */

function ddgLinks(html) {
  const out = [];
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    let href = decodeEntities(m[1]);
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) { try { href = decodeURIComponent(uddg[1]); } catch { /* keep */ } }
    if (href.startsWith('//')) href = 'https:' + href;
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
    if (title && href.startsWith('http')) out.push({ title, url: href });
  }
  // snippet optional
  const snip = [...html.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((x) => decodeEntities(x[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim());
  out.forEach((r, i) => { if (snip[i]) r.snippet = snip[i].slice(0, 240); });
  return out;
}

function bingLinks(html) {
  const out = [];
  for (const block of String(html).split('class="b_algo"').slice(1)) {
    const h = block.match(/<h2[^>]*>([\s\S]{0,600}?)<\/h2>/i);
    if (!h) continue;
    const a = h[1].match(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    let url = decodeEntities(a[1]);
    const enc = url.match(/[?&]u=a1([A-Za-z0-9_\-]+)/);
    if (enc) { try { url = Buffer.from(enc[1], 'base64url').toString('utf8'); } catch { /* keep */ } }
    const title = decodeEntities(a[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const sn = block.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i) || block.match(/<p[^>]*>([\s\S]{20,400}?)<\/p>/i);
    const snippet = sn ? decodeEntities(sn[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 240) : '';
    if (title && /^https?:/i.test(url) && !/bing\.com\/ck\//.test(url)) out.push({ title, url, snippet });
  }
  return out;
}

async function webSearch(q, limit = 6) {
  const query = String(q || '').trim();
  if (!query) throw new Error('query khaali hai');

  if (BRAVE_KEY) {
    try {
      const r = await fetch('https://api.search.brave.com/res/v1/web/search?count=' + limit + '&q=' + encodeURIComponent(query), {
        headers: { 'x-subscription-token': BRAVE_KEY, accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_MS),
      });
      if (r.ok) {
        const j = await r.json();
        const rows = (j.web && j.web.results ? j.web.results : []).slice(0, limit).map((x) => ({
          title: x.title, url: x.url, snippet: String(x.description || '').replace(/<[^>]+>/g, '').slice(0, 240),
        }));
        if (rows.length) return ok({ engine: 'brave', query, count: rows.length, results: rows });
      }
    } catch { /* ddg par girao */ }
  }

  // 1) Bing RSS: sabse saaf aur reliable (HTML layout badalta rehta hai)
  try {
    const r = await fetch('https://www.bing.com/search?format=rss&count=' + limit + '&q=' + encodeURIComponent(query), {
      headers: { 'user-agent': UA, accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    const xml = await r.text();
    const rows = [];
    const re = /<item>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = re.exec(xml)) && rows.length < limit) {
      const blk = m[1];
      const g = (tag) => {
        const x = blk.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>', 'i'));
        return x ? decodeEntities(x[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/, '$1')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
      };
      const title = g('title');
      const url = g('link');
      const snippet = g('description');
      if (title && /^https?:/i.test(url)) rows.push({ title, url, snippet: snippet.slice(0, 240) });
    }
    if (rows.length) return ok({ engine: 'bing-rss', query, count: rows.length, results: rows });
  } catch { /* agla engine */ }

  // 2) Bing HTML
  try {
    const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent(query) + '&setlang=en&count=' + limit, {
      headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    const html = await r.text();
    const rows = bingLinks(html).slice(0, limit);
    if (rows.length) return ok({ engine: 'bing-html', query, count: rows.length, results: rows });
  } catch { /* ddg par girao */ }

  const attempts = [
    { name: 'duckduckgo-html', url: 'https://html.duckduckgo.com/html/', body: new URLSearchParams({ q: query }) },
    { name: 'duckduckgo-lite', url: 'https://lite.duckduckgo.com/lite/', body: new URLSearchParams({ q: query }) },
  ];
  const errs = [];
  for (const a of attempts) {
    try {
      const r = await fetch(a.url, {
        method: 'POST',
        headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
        body: a.body,
        signal: AbortSignal.timeout(FETCH_MS),
      });
      const html = await r.text();
      let rows = ddgLinks(html);
      if (!rows.length && a.name.endsWith('lite')) {
        const re = /<a[^>]+class="result-link"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = re.exec(html))) {
          const title = decodeEntities(m[2].replace(/<[^>]+>/g, '')).trim();
          let href = decodeEntities(m[1]);
          const uddg = href.match(/[?&]uddg=([^&]+)/);
          if (uddg) { try { href = decodeURIComponent(uddg[1]); } catch { /* keep */ } }
          if (title && href.startsWith('http')) rows.push({ title, url: href });
        }
      }
      if (rows.length) return ok({ engine: a.name, query, count: Math.min(rows.length, limit), results: rows.slice(0, limit) });
      errs.push(a.name + ': 0 results');
    } catch (e) { errs.push(a.name + ': ' + String(e.message || e)); }
  }
  return bad('search fail: ' + errs.join(' | '));
}

/* ------------------------------------------------------------ browser ---- */

let chromiumBin;

async function findChromium() {
  if (chromiumBin !== undefined) return chromiumBin;
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'headless_shell']) {
    const r = await run('/bin/bash', ['-lc', 'command -v ' + bin], { timeout: 5000 });
    if (r.code === 0 && r.stdout.trim()) { chromiumBin = r.stdout.trim().split('\n')[0]; return chromiumBin; }
  }
  chromiumBin = null;
  return null;
}

async function browserOpen(url) {
  assertPublic(url); // file:// ya localhost se PC/VPS ki file padhi ja sakti thi
  const bin = await findChromium();
  if (!bin) {
    const fallback = await openUrl(url);
    return Object.assign(fallback, { method: 'fetch (chromium install nahi hai)' });
  }
  const r = await run(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--virtual-time-budget=9000', '--dump-dom', String(url)], { timeout: FETCH_MS + 15000, maxBuffer: 8 * 1024 * 1024 });
  if (r.code !== 0 || !r.stdout.trim()) {
    const fallback = await openUrl(url);
    return Object.assign(fallback, { method: 'fetch (chromium fail: ' + cap((r.stderr || 'exit ' + r.code).trim(), 200) + ')' });
  }
  const t = htmlToText(r.stdout);
  return ok({ method: 'chromium', url: String(url), title: t.title, text: cap(t.text, MAX_FILE) });
}

/* --------------------------------------------------------------- code ---- */

async function runCode(kind, code, stdin) {
  const src = String(code || '');
  if (!src.trim()) throw new Error('code khaali hai');
  const dir = ensureTmp();
  const ext = kind === 'python' ? '.py' : '.mjs';
  const file = path.join(dir, 'run-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext);
  fs.writeFileSync(file, src, 'utf8');
  chownAgent(file);
  const bins = kind === 'python' ? ['python3', 'python'] : ['node'];
  let lastErr = '';
  try {
    for (const bin of bins) {
      const probe = await run('/bin/bash', ['-lc', 'command -v ' + bin], { timeout: 5000 });
      if (probe.code !== 0 || !probe.stdout.trim()) { lastErr = bin + ' install nahi hai'; continue; }
      const r = await run(bin, [file], { timeout: CODE_MS, cwd: WORKSPACE });
      const body = {
        exit: r.code,
        stdout: cap(r.stdout),
        stderr: cap(r.stderr.slice(0, Math.floor(MAX_OUT / 2))),
        file: path.relative(WORKSPACE, file),
      };
      if (r.killed) body.note = 'timeout: ' + Math.round(CODE_MS / 1000) + 's';
      return r.code === 0 && !r.killed ? ok(body) : Object.assign({ ok: false, error: r.killed ? 'TIMEOUT' : 'exit ' + r.code }, body);
    }
    return bad(lastErr || 'runner nahi mila');
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}

/* ----------------------------------------------------------------- PC ---- */

let pcSession = null;
let pcSeq = 0;
let pcToolsCache = null;

function pcConfigured() { return !!(PC_URL && PC_TOKEN); }

function parseMcpBody(text, contentType) {
  const raw = String(text || '');
  const frames = [];
  if (/event-stream/.test(contentType || '') || raw.includes('data:')) {
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const d = s.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try { frames.push(JSON.parse(d)); } catch { /* skip */ }
    }
  } else {
    try { frames.push(JSON.parse(raw)); } catch { /* skip */ }
  }
  return frames;
}

/* 25 Dec SPEED: ek hi TLS connection dobara use karo (warna har command ~1.4s handshake me jata hai) */
const PC_AGENT = String(PC_URL).startsWith('http:')
  ? new http.Agent({ keepAlive: true, keepAliveMsecs: 120000, maxSockets: 8 })
  : new https.Agent({ keepAlive: true, keepAliveMsecs: 120000, maxSockets: 8 });

function pcHttp(urlStr, headers, bodyStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: Object.assign({ 'content-length': Buffer.byteLength(bodyStr) }, headers),
      agent: PC_AGENT,
      timeout: timeoutMs || PC_MS,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(bodyStr);
  });
}

async function pcRpc(method, params, notify) {
  if (!pcConfigured()) throw new Error('PC bridge set nahi hai (PC_BRIDGE_URL / PC_BRIDGE_TOKEN)');
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: 'Bearer ' + PC_TOKEN,
  };
  if (pcSession) headers['mcp-session-id'] = pcSession;
  const body = notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: ++pcSeq, method, params };
  const t0 = Date.now();
  // 25 Dec: PC socket fast path — tunnel zinda hai to usi par, warna HTTP fallback
  if (!notify) {
    try {
      const s2 = await pcSockRpc(PC_URL, headers, JSON.stringify(body), PC_MS);
      if (s2 && typeof s2.text === 'string' && s2.text) {
        const sid2 = s2.headers && s2.headers['mcp-session-id'];
        if (sid2) pcSession = sid2;
        if (s2.status >= 400) throw new Error('PC bridge HTTP ' + s2.status + ' ' + cap(s2.text, 200));
        const frames2 = parseMcpBody(s2.text, (s2.headers || {})['content-type']);
        const reply2 = frames2.find((f) => f && (f.result || f.error));
        if (reply2) {
          if (reply2.error) throw new Error('PC bridge error: ' + JSON.stringify(reply2.error).slice(0, 300));
          console.log('[pc-sock]', method, (Date.now() - t0) + 'ms');
          return reply2.result;
        }
      }
    } catch (e) {
      const m = String((e && e.message) || e);
      if (/^PC bridge (error|HTTP)/.test(m)) throw e;
      console.log('[pc-sock] fallback:', m.slice(0, 80));
    }
  }
  let r;
  try {
    r = await pcHttp(PC_URL, headers, JSON.stringify(body), PC_MS);
  } catch (e) {
    throw new Error('PC abhi reachable nahi hai (PC off hai ya Tailscale/PC bridge band). Elvis ko bolo PC aur Tailscale on kare, phir dobara bolo — tab main asli kaam kar dunga.');
  }
  const sid = r.headers['mcp-session-id'];
  if (sid) pcSession = sid;
  const text = r.text;
  if (notify) return null;
  if (r.status === 401) { pcSession = null; pcToolsCache = null; throw new Error('PC bridge session purana ho gaya (401) — dobara bolo, main naya session bana lunga.'); }
  if (r.status >= 400) throw new Error('PC bridge HTTP ' + r.status + ' ' + cap(text, 200));
  if (method === 'tools/call' || method === 'initialize' || method === 'tools/list') console.log('[pc]', method, (Date.now() - t0) + 'ms');
  const frames = parseMcpBody(text, r.headers['content-type']);
  const reply = frames.find((f) => f && (f.result || f.error));
  if (!reply) throw new Error('PC bridge se samajh nahi aaya jawab: ' + cap(text, 200));
  if (reply.error) throw new Error('PC bridge error: ' + JSON.stringify(reply.error).slice(0, 300));
  return reply.result;
}

async function pcInit() {
  if (!pcConfigured()) throw new Error('PC bridge set nahi hai');
  if (pcToolsCache) return;
  await pcRpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ak-agent', version: '2' } });
  try { await pcRpc('notifications/initialized', {}, true); } catch { /* optional */ }
}

function mcpText(result) {
  if (!result) return '';
  if (result.structuredContent) return JSON.stringify(result.structuredContent);
  const parts = Array.isArray(result.content) ? result.content : [];
  const texts = parts.map((p) => (p && p.type === 'text' ? p.text : p && p.type === 'image' ? '[image ' + (p.mimeType || '') + ']' : '')).filter(Boolean);
  return texts.join('\n') || JSON.stringify(result).slice(0, MAX_OUT);
}

async function pcList() {
  await pcInit();
  const res = await pcRpc('tools/list', {});
  pcToolsCache = (res && res.tools) || [];
  return ok({
    bridge: PC_URL,
    count: pcToolsCache.length,
    tools: pcToolsCache.map((t) => ({ name: t.name, description: cap(t.description || '', 160) })),
  });
}

// 25 Dec safety: model kabhi arbitrary PID kill nahi karega (user: "Close all youtube windows" -> Stop-Process -Id 13880)
const DANGER_SCRIPT = /(stop-process[^\n]*(-id|\bid\b)|taskkill[^\n]*\/pid|kill\s+-9|\bkill\s+\d+|wmic[^\n]*terminate|remove-item[^\n]*(-recurse|-force)|rd\s+\/s|del\s+\/[sf])/i;
const OPEN_TITLES = [
  ['youtube', 'YouTube'], ['mail.google', 'Gmail'], ['drive.google', 'Drive'], ['maps.google', 'Maps'],
  ['google', 'Google'], ['whatsapp', 'WhatsApp'], ['instagram', 'Instagram'], ['facebook', 'Facebook'],
  ['x.com', 'X'], ['twitter', 'X'], ['github', 'GitHub'], ['chat.openai', 'ChatGPT'], ['chatgpt', 'ChatGPT'],
  ['venice.ai', 'Venice'], ['netflix', 'Netflix'], ['spotify', 'Spotify'], ['linkedin', 'LinkedIn'],
  ['web.telegram', 'Telegram'], ['amazon', 'Amazon'], ['flipkart', 'Flipkart'], ['hotstar', 'Hotstar'],
  ['stackoverflow', 'Stack Overflow'], ['notepad', 'Notepad'], ['calc', 'Calculator'], ['mspaint', 'Paint'],
  ['explorer', 'File Explorer'], ['msedge', 'Edge'], ['chrome', 'Chrome'], ['brave', 'Brave'], ['firefox', 'Firefox'],
  ['vlc', 'VLC'], ['winword', 'Word'], ['excel', 'Excel'], ['powerpnt', 'PowerPoint'], ['code', 'Visual Studio Code'],
];
function openKey(target) {
  const t = String(target || '').toLowerCase();
  for (const [needle, title] of OPEN_TITLES) if (t.indexOf(needle) >= 0) return title;
  return '';
}

function dangerScript(script) {
  const s = String(script || '');
  return DANGER_SCRIPT.test(s) ? 'PID/force kill ya file delete wala command allowed nahi hai. App ka naam bolo (jaise "youtube window band karo") — main window ka naam se band kar dunga, PID se nahi.' : '';
}

async function pcCallRaw(name, args) {
  await pcInit();
  if (name === 'pc_exec' && args && args.cmd && !args.script && !args.script_b64) {
    args = { lang: 'ps1', script: String(args.cmd) };   // purana schema aaya to normalise
  }
  if (name === 'pc_exec' && args && (args.script || args.script_b64)) {
    const d = dangerScript(args.script || '');
    if (d) return bad(d);
  }
  const res = await pcRpc('tools/call', { name, arguments: args || {} });
  const text = mcpText(res);
  const isError = !!(res && res.isError);
  return isError ? Object.assign({ ok: false, error: cap(text, 1200) }, { tool: name }) : ok({ tool: name, result: cap(text) });
}


/* 25 Dec: typing that actually lands — UIA value set -> clipboard paste -> keystrokes,
   har method ke baad verify. Sab fail ho to naam le kar batao kya try kiya. */
async function pcFieldValue() {
  try {
    const r = await pcCallRaw('pc_uia', { op: 'tree', depth: 4 });
    return r && r.ok ? JSON.stringify(r) : '';
  } catch (e) { return ''; }
}

async function pcScreenText() {
  try {
    const r = await pcCallRaw('pc_screen', { mode: 'text' });
    if (r && r.ok) return String(JSON.stringify(r)).toLowerCase();
  } catch (e) { /* ignore */ }
  return '';
}

async function pcVerifyText(text, beforeHash) {
  const raw = String(text || '');
  const needle = raw.slice(0, Math.min(24, raw.length));
  if (!needle) return { ok: false, how: 'no-text' };
  const blob = await pcFieldValue();
  if (blob && blob.toLowerCase().indexOf(needle.toLowerCase()) >= 0) return { ok: true, how: 'uia-text' };
  const scr = await pcScreenText();
  if (scr && scr.indexOf(needle.toLowerCase()) >= 0) return { ok: true, how: 'screen-text' };
  if (beforeHash && scr && scr !== beforeHash) return { ok: true, how: 'screen-changed' };
  return { ok: false, how: 'no-change' };
}

async function pcEditableAid() {
  try {
    const r = await pcCallRaw('pc_elements', { limit: 30 });
    if (!r || !r.ok) return null;
    const blob = JSON.stringify(r);
    const m = blob.match(/\{"aid":"([^"]+)","role":"([^"]+)"[^}]*?"name":"([^"]*)"/g) || [];
    for (const raw of m) {
      let e = null;
      try { e = JSON.parse(raw); } catch (x) { continue; }
      const role = String(e.role || '').toLowerCase();
      if (role.indexOf('edit') >= 0 || role.indexOf('document') >= 0 || role.indexOf('text') >= 0) return e.aid;
    }
  } catch (e) { /* ignore */ }
  return null;
}

async function pcTypeSmart(text) {
  const t = String(text || '');
  if (!t) return bad('text khaali hai');
  const tried = [];
  await pcInit();
  const beforeHash = await pcScreenText();
  // FAST_KEYS_FIRST: keystrokes sabse tez — pehle wahi, phir clipboard, phir UIA
  try {
    const r1 = await pcCallRaw('pc_input', { op: 'type', text: t });
    tried.push('keys=' + (r1 && r1.ok ? 'ok' : 'fail'));
    await new Promise((s2) => setTimeout(s2, 450));
    const v1 = await pcVerifyText(t, beforeHash);
    if (v1.ok) return ok({ tool: 'pc_input', method: 'keystrokes', verified: v1.how, tried });
  } catch (e) { tried.push('keys=' + String(e.message || e).slice(0, 60)); }

  try {
    const b64 = Buffer.from(t, 'utf8').toString('base64');
    const set = await pcCallRaw('pc_exec', { lang: 'ps1', script: 'Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + b64 + '")))', timeout_ms: 6000 });
    tried.push('clip-set=' + (set && set.ok ? 'ok' : 'fail'));
    if (set && set.ok) {
      await pcCallRaw('pc_input', { op: 'key', keys: '^v' });
      await new Promise((s3) => setTimeout(s3, 700));
      const v2 = await pcVerifyText(t, beforeHash);
      if (v2.ok) return ok({ tool: 'pc_input', method: 'clipboard-paste', verified: v2.how, tried });
      tried.push('clip-verify=fail');
    }
  } catch (e) { tried.push('clip=' + String(e.message || e).slice(0, 60)); }

  try {
    const aid = await pcEditableAid();
    if (aid) {
      const r3 = await pcCallRaw('pc_field_set', { aid: aid, text: t });
      tried.push('uia(' + aid + ')=' + (r3 && r3.ok ? 'ok' : 'fail'));
      await new Promise((s4) => setTimeout(s4, 450));
      const v3 = await pcVerifyText(t, beforeHash);
      if (v3.ok) return ok({ tool: 'pc_field_set', method: 'uia-value-set', verified: v3.how, tried });
    } else {
      tried.push('uia=no-editable-found');
    }
  } catch (e) { tried.push('uia=' + String(e.message || e).slice(0, 60)); }

  return bad('type nahi landa. Try kiya: ' + tried.join(' ; ') + '. Screen par focus wala field shayad editable nahi hai — pehle us field par click karke dobara bolo.');
}

async function pcSmart(candidates, args) {
  await pcInit();
  if (!pcToolsCache) { try { await pcList(); } catch { /* ignore */ } }
  const names = (pcToolsCache || []).map((t) => t.name);
  const order = candidates.filter((c) => !names.length || names.includes(c));
  const list = order.length ? order : candidates;
  const errs = [];
  for (const name of list) {
    try {
      const r = await pcCallRaw(name, args);
      if (r.ok) return r;
      errs.push(name + ': ' + cap(r.error, 200));
    } catch (e) { errs.push(name + ': ' + String(e.message || e)); }
  }
  return bad('PC tool fail — ' + errs.join(' | ') + '. Tip: pehle pc_tools se asli tool list dekho, phir pc_call se sahi args do.');
}


/* -------------------------------------------------------- calculator ---- */

function calcEval(input) {
  const s = String(input || '').replace(/,/g, '').trim();
  if (!s) throw new Error('expression khaali hai');
  if (s.length > 300) throw new Error('expression bahut lamba (300 chars max)');
  let i = 0;
  const FUNCS = { sqrt: Math.sqrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, log: Math.log10, ln: Math.log, exp: Math.exp, min: Math.min, max: Math.max };
  const CONST = { pi: Math.PI, e: Math.E };
  const skip = () => { while (s[i] === ' ') i++; };
  function num() {
    skip();
    const m = /^\d*\.?\d+(?:[eE][+-]?\d+)?/.exec(s.slice(i));
    if (!m) throw new Error('number chahiye tha, mila: "' + s.slice(i, i + 12) + '"');
    i += m[0].length;
    return parseFloat(m[0]);
  }
  function ident() {
    skip();
    const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0].toLowerCase();
  }
  function primary() {
    skip();
    if (s[i] === '(') { i++; const v = expr(); skip(); if (s[i] !== ')') throw new Error(') chahiye'); i++; return v; }
    if (s[i] === '-') { i++; return -primary(); }
    if (s[i] === '+') { i++; return primary(); }
    const id = ident();
    if (id) {
      if (id in CONST) return CONST[id];
      if (id in FUNCS) {
        skip();
        if (s[i] !== '(') throw new Error(id + ' ke baad ( chahiye');
        i++;
        const args = [expr()];
        skip();
        while (s[i] === ',') { i++; args.push(expr()); skip(); }
        if (s[i] !== ')') throw new Error(') chahiye');
        i++;
        return FUNCS[id].apply(null, args);
      }
      throw new Error('unknown naam: ' + id);
    }
    return num();
  }
  function power() { const base = primary(); skip(); if (s[i] === '^') { i++; return Math.pow(base, power()); } return base; }
  function term() {
    let v = power();
    for (;;) {
      skip();
      const c = s[i];
      if (c === '*') { i++; v *= power(); }
      else if (c === '/') { i++; const d = power(); if (d === 0) throw new Error('zero se divide'); v /= d; }
      else if (c === '%') { i++; v %= power(); }
      else break;
    }
    return v;
  }
  function expr() {
    let v = term();
    for (;;) {
      skip();
      const c = s[i];
      if (c === '+') { i++; v += term(); }
      else if (c === '-') { i++; v -= term(); }
      else break;
    }
    return v;
  }
  const v = expr();
  skip();
  if (i < s.length) throw new Error('expression samajh nahi aayi: "' + s.slice(i, i + 20) + '"');
  if (!Number.isFinite(v)) throw new Error('result finite nahi');
  return v;
}

/* ------------------------------------------------------ unit convert ---- */

const UNIT_TABLE = {
  length: { m: 1, mm: 0.001, cm: 0.01, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344, nmi: 1852 },
  mass: { kg: 1, mg: 1e-6, g: 0.001, t: 1000, oz: 0.028349523125, lb: 0.45359237, stone: 6.35029318 },
  volume: { l: 1, ml: 0.001, m3: 1000, tsp: 0.00492892, tbsp: 0.0147868, cup: 0.236588, pt: 0.473176, qt: 0.946353, gal: 3.78541 },
  speed: { 'm/s': 1, 'km/h': 0.2777778, mph: 0.44704, knot: 0.5144444 },
  data: { b: 1, kb: 1024, mb: 1048576, gb: 1073741824, tb: 1099511627776 },
  time: { s: 1, ms: 0.001, min: 60, h: 3600, day: 86400, week: 604800 },
  area: { m2: 1, km2: 1e6, ft2: 0.092903, acre: 4046.8564224, hectare: 10000 },
};

const UNIT_ALIAS = {
  m: 'm', meter: 'm', metre: 'm', meters: 'm', metres: 'm',
  mm: 'mm', cm: 'cm', km: 'km', kms: 'km', kilometer: 'km', kilometres: 'km', kilometers: 'km',
  in: 'in', inch: 'in', inches: 'in', ft: 'ft', feet: 'ft', foot: 'ft', yd: 'yd', yard: 'yd', yards: 'yd',
  mi: 'mi', mile: 'mi', miles: 'mi', nmi: 'nmi',
  kg: 'kg', kgs: 'kg', kilogram: 'kg', kilograms: 'kg', mg: 'mg', g: 'g', gram: 'g', grams: 'g',
  t: 't', ton: 't', tonne: 't', tonnes: 't', oz: 'oz', ounce: 'oz', ounces: 'oz',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', stone: 'stone',
  l: 'l', litre: 'l', liter: 'l', litres: 'l', liters: 'l', ml: 'ml', m3: 'm3',
  tsp: 'tsp', tbsp: 'tbsp', cup: 'cup', cups: 'cup', pt: 'pt', qt: 'qt', gal: 'gal', gallon: 'gal', gallons: 'gal',
  'm/s': 'm/s', 'km/h': 'km/h', kmph: 'km/h', mph: 'mph', knot: 'knot', knots: 'knot',
  b: 'b', byte: 'b', bytes: 'b', kb: 'kb', mb: 'mb', gb: 'gb', tb: 'tb',
  s: 's', sec: 's', secs: 's', second: 's', seconds: 's', ms: 'ms', min: 'min', mins: 'min', minute: 'min', minutes: 'min',
  h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', day: 'day', days: 'day', week: 'week', weeks: 'week',
  m2: 'm2', km2: 'km2', ft2: 'ft2', acre: 'acre', acres: 'acre', hectare: 'hectare', hectares: 'hectare',
  c: 'c', celsius: 'c', '°c': 'c', f: 'f', fahrenheit: 'f', '°f': 'f', k: 'k', kelvin: 'k',
};

function convertUnit(value, from, to) {
  const v = Number(value);
  if (!Number.isFinite(v)) throw new Error('value number hona chahiye');
  const f = UNIT_ALIAS[String(from || '').toLowerCase().trim()] || String(from || '').toLowerCase().trim();
  const t = UNIT_ALIAS[String(to || '').toLowerCase().trim()] || String(to || '').toLowerCase().trim();
  if (!f || !t) throw new Error('from/to dono chahiye (jaise kg -> lb)');
  const temp = { c: 1, f: 1, k: 1 };
  if (f in temp && t in temp) {
    const c = f === 'c' ? v : f === 'f' ? (v - 32) * 5 / 9 : v - 273.15;
    const out = t === 'c' ? c : t === 'f' ? c * 9 / 5 + 32 : c + 273.15;
    return { value: v, from: f, to: t, result: Math.round(out * 1e6) / 1e6, category: 'temperature' };
  }
  for (const [cat, table] of Object.entries(UNIT_TABLE)) {
    if (f in table && t in table) {
      const out = (v * table[f]) / table[t];
      return { value: v, from: f, to: t, result: Math.round(out * 1e6) / 1e6, category: cat };
    }
  }
  throw new Error('units match nahi hue: ' + f + ' -> ' + t);
}

/* --------------------------------------------------------- currency ----- */

let fxCache = { at: 0, base: '', rates: null, source: '', updated: '' };

async function fxRates(base) {
  const b = String(base || 'USD').toUpperCase();
  if (fxCache.rates && fxCache.base === b && Date.now() - fxCache.at < 10 * 60 * 1000) return fxCache;
  let lastErr = '';
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/' + b, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_MS) });
    const j = await r.json();
    if (j && j.result === 'success' && j.rates) {
      fxCache = { at: Date.now(), base: b, rates: j.rates, source: 'open.er-api.com', updated: j.time_last_update_utc || '' };
      return fxCache;
    }
    lastErr = 'er-api: ' + JSON.stringify(j).slice(0, 120);
  } catch (e) { lastErr = 'er-api: ' + String(e.message || e); }
  try {
    const r = await fetch('https://api.frankfurter.dev/v1/latest?base=' + b, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_MS) });
    const j = await r.json();
    if (j && j.rates) {
      fxCache = { at: Date.now(), base: b, rates: j.rates, source: 'frankfurter.dev', updated: j.date || '' };
      return fxCache;
    }
    lastErr += ' | frankfurter: ' + JSON.stringify(j).slice(0, 120);
  } catch (e) { lastErr += ' | frankfurter: ' + String(e.message || e); }
  throw new Error('rate nahi mila - ' + lastErr);
}

/* ------------------------------------------------------------ clock ----- */

function clockInfo(tz) {
  const zone = String(tz || 'Asia/Kolkata').trim();
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { throw new Error('timezone galat: ' + zone + ' (jaise Asia/Kolkata, America/New_York, UTC)'); }
  const now = new Date();
  const fmt = (opts) => new Intl.DateTimeFormat('en-GB', Object.assign({ timeZone: zone }, opts)).format(now);
  const offsetMin = (() => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(now).find((x) => x.type === 'timeZoneName');
    const m = p && p.value.match(/GMT([+-])(\d{2}):(\d{2})/);
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  })();
  return {
    timezone: zone,
    local: fmt({ dateStyle: 'full', timeStyle: 'medium' }),
    iso: now.toISOString(),
    date: fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }).split('/').reverse().join('-'),
    time: fmt({ hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
    weekday: fmt({ weekday: 'long' }),
    utc_offset_minutes: offsetMin,
    unix: Math.floor(now.getTime() / 1000),
  };
}

/* ------------------------------------------------- html -> markdown ----- */

function htmlToMarkdown(html) {
  let h = String(html || '');
  h = h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, ''])[1];
  h = h.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (m, c) => '\n```\n' + decodeEntities(c.replace(/<[^>]+>/g, '')) + '\n```\n');
  h = h.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, c) => '\n' + '#'.repeat(Number(n)) + ' ' + decodeEntities(c.replace(/<[^>]+>/g, '')).trim() + '\n');
  h = h.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, c) => '\n- ' + decodeEntities(c.replace(/<[^>]+>/g, '')).trim());
  h = h.replace(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, u, t) => '[' + decodeEntities(t.replace(/<[^>]+>/g, '')).trim() + '](' + u + ')');
  h = h.replace(/<(strong|b)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (m, t, c) => '**' + decodeEntities(c.replace(/<[^>]+>/g, '')).trim() + '**');
  h = h.replace(/<(em|i)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (m, t, c) => '*' + decodeEntities(c.replace(/<[^>]+>/g, '')).trim() + '*');
  h = h.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|section|tr)>/gi, '\n\n');
  h = h.replace(/<[^>]+>/g, ' ');
  return ('# ' + decodeEntities(String(title)).trim() + '\n\n' + decodeEntities(h))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/* --------------------------------------------------------- artifacts ---- */

function slugName(base, ext) {
  const clean = String(base || 'file').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'file';
  return clean.endsWith(ext) ? clean : clean + ext;
}

async function mermaidDiagram(code, name) {
  const src = String(code || '').trim();
  if (!src) throw new Error('mermaid code khaali hai');
  const dir = path.join(WORKSPACE, 'diagrams');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, slugName(name || 'diagram', '.mmd'));
  fs.writeFileSync(file, src + '\n', 'utf8');
  chownAgent(file);
  const out = { code_file: path.relative(WORKSPACE, file), bytes: Buffer.byteLength(src), preview: src.slice(0, 200) };
  try {
    const b64 = Buffer.from(src, 'utf8').toString('base64url');
    const r = await fetch('https://mermaid.ink/svg/' + b64, { signal: AbortSignal.timeout(FETCH_MS) });
    if (r.ok) {
      const svg = await r.text();
      if (/<svg/i.test(svg)) {
        const svgFile = file.replace(/\.mmd$/, '.svg');
        fs.writeFileSync(svgFile, svg, 'utf8');
        chownAgent(svgFile);
        out.svg_file = path.relative(WORKSPACE, svgFile);
        out.render = 'mermaid.ink';
      }
    }
  } catch { out.render = 'offline (sirf .mmd file bani)'; }
  return ok(out);
}

async function htmlRender(html, name) {
  const src = String(html || '');
  if (!src.trim()) throw new Error('html khaali hai');
  const dir = path.join(WORKSPACE, 'html');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, slugName(name || 'page', '.html'));
  fs.writeFileSync(file, src, 'utf8');
  chownAgent(file);
  const bin = await findChromium();
  if (!bin) return ok({ html_file: path.relative(WORKSPACE, file), note: 'chromium install nahi hai - screenshot nahi bana, HTML file workspace me hai' });
  const png = file.replace(/\.html$/, '.png');
  const r = await run(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--window-size=1280,900', '--virtual-time-budget=4000',
    '--screenshot=' + png, 'file://' + file], { timeout: FETCH_MS + 15000 });
  const exists = fs.existsSync(png);
  if (exists) chownAgent(png);
  return ok({
    html_file: path.relative(WORKSPACE, file),
    screenshot: exists ? path.relative(WORKSPACE, png) : null,
    bytes: exists ? fs.statSync(png).size : 0,
    note: exists ? 'screenshot ban gaya (1280x900)' : 'screenshot fail: ' + cap((r.stderr || 'exit ' + r.code).trim(), 200),
  });
}

/* --------------------------------------------------------- tool registry -- */

const SPECS = [
  ['shell', 'VPS par bash command chalao (user "agent", cwd workspace, 60s, delete/root blocked).', { cmd: { type: 'string', description: 'bash command' } }, ['cmd']],
  ['write_file', 'Workspace ke andar text file banao ya overwrite karo.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']],
  ['read_file', 'Workspace ke andar file padho (max 20k chars).', { path: { type: 'string' } }, ['path']],
  ['list_dir', 'Workspace ke andar folder list karo.', { path: { type: 'string', description: 'default "."' } }, []],
  ['grep_files', 'Workspace ki files me pattern dhundo (regex).', { pattern: { type: 'string' }, path: { type: 'string', description: 'default "."' }, max: { type: 'number', description: 'default 40' } }, ['pattern']],
  ['web_search', 'Internet par search karo (DuckDuckGo). Title + URL + snippet milega.', { query: { type: 'string' }, limit: { type: 'number' } }, ['query']],
  ['open_url', 'Public http/https page ka text lao.', { url: { type: 'string' } }, ['url']],
  ['browser', 'Asli headless browser se page kholo (JS wale page ke liye). Chromium na ho to fetch fallback.', { url: { type: 'string' } }, ['url']],
  ['run_python', 'Python code likhkar chalao, output milega (30s).', { code: { type: 'string' } }, ['code']],
  ['run_node', 'JavaScript (Node) code likhkar chalao, output milega (30s).', { code: { type: 'string' } }, ['code']],
  ['http_request', 'Kisi API par HTTP request bhejo (method, headers, body) aur status+body lao.', { url: { type: 'string' }, method: { type: 'string' }, headers: { type: 'object' }, body: { type: 'string' } }, ['url']],
  ['pc_tools', 'PC bridge ke asli tools ki list (naam + description).', {}, []],
  ['pc_call', 'PC bridge ka koi bhi tool seedha naam+args se chalao (advanced).', { tool: { type: 'string' }, args: { type: 'object' } }, ['tool']],
  ['pc_look', 'PC ki screen dekho (screenshot + text).', {}, []],
  ['pc_shot', 'PC ka screenshot lo aur workspace me save karo.', { name: { type: 'string' } }, []],
  ['pc_click', 'PC par mouse click karo.', { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string' } }, ['x', 'y']],
  ['pc_type', 'PC par keyboard se text type karo.', { text: { type: 'string' } }, ['text']],
  ['pc_key', 'PC par ek key dabao (enter, ctrl+s, win, etc).', { key: { type: 'string' } }, ['key']],
  ['pc_open', 'PC par app ya URL kholo.', { target: { type: 'string' } }, ['target']],
  ['pc_run', 'PC par PowerShell/CMD command chalao.', { cmd: { type: 'string' } }, ['cmd']],
  ['calculator', 'Math expression ka exact jawab (eval nahi, apna parser): 2+3*4, sqrt(16), 15% of 2400 -> 0.15*2400.', { expression: { type: 'string' } }, ['expression']],
  ['unit_conversion', 'Unit convert karo: length/mass/volume/speed/data/time/area/temperature.', { value: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' } }, ['value', 'from', 'to']],
  ['currency_conversion', 'Live currency rate se convert karo (rate internet se).', { amount: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' } }, ['amount', 'from', 'to']],
  ['clock', 'Kisi bhi timezone ka abhi ka time/date/weekday.', { timezone: { type: 'string', description: 'default Asia/Kolkata' } }, []],
  ['questionnaire', 'User se 1-3 sawaal poocho (jawab aane par kaam aage badhao).', { questions: { type: 'array', items: { type: 'string' } } }, ['questions']],
  ['mermaid_diagram', 'Text se mermaid diagram: .mmd file workspace me, SVG bhi try karega.', { code: { type: 'string' }, name: { type: 'string' } }, ['code']],
  ['html_sandbox_render', 'HTML ko workspace me file bana kar headless chromium se screenshot lo.', { html: { type: 'string' }, name: { type: 'string' } }, ['html']],
  ['html_sandbox_readme', 'HTML se saaf text/markdown banao (headings, links, lists).', { html: { type: 'string' } }, ['html']],
];

export const TOOL_SPEC = SPECS.map(([name, description, properties, required]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required: required || [] } },
}));

const SIG_ARGS = {
  shell: 'cmd', write_file: 'path,content', read_file: 'path', list_dir: 'path?', grep_files: 'pattern,path?,max?',
  web_search: 'query,limit?', open_url: 'url', browser: 'url', run_python: 'code', run_node: 'code',
  http_request: 'url,method?,headers?,body?',
  calculator: 'expression', unit_conversion: 'value,from,to', currency_conversion: 'amount,from,to',
  clock: 'timezone?', questionnaire: 'questions', mermaid_diagram: 'code,name?',
  html_sandbox_render: 'html,name?', html_sandbox_readme: 'html', pc_tools: '', pc_call: 'tool,args',
  pc_look: '', pc_shot: 'name?', pc_click: 'x,y', pc_type: 'text', pc_key: 'key', pc_open: 'target', pc_run: 'cmd',
};
const TOOL_SIGNATURES = SPECS.map(([n]) => n + '(' + (SIG_ARGS[n] || '') + ')').join(', ');

const PC_TOOLS = new Set(['pc_tools', 'pc_call', 'pc_look', 'pc_shot', 'pc_click', 'pc_type', 'pc_key', 'pc_open', 'pc_run']);

export function toolsFor(pcOn) {
  return TOOL_SPEC.filter((t) => pcOn || !PC_TOOLS.has(t.function.name));
}

/* ------------------------------------------------------------- executor -- */

export async function runTool(name, args, ctx = {}) {
  const a = args && typeof args === 'object' ? args : {};
  if (PC_TOOLS.has(name) && !ctx.pcOn) {
    return bad('PC tools band hain — Elvis ke message me "PC"/"computer"/"screen" likhne par hi ON hoti hain (ya PC_ALLOW=always).');
  }
  try {
    switch (name) {
      case 'shell': {
        // 25 Dec: PC ki request par VPS shell nahi — wahi command user ke PC par chalao
        if (ctx && ctx.pcHint) return await pcSmart(['pc_exec'], { lang: 'ps1', script: String(a.cmd || a.command || '') });
        return await runShell(a.cmd || a.command || '');
      }

      case 'write_file': {
        const f = safePath(a.path);
        if (!insideWorkspace(f)) throw new Error('symlink workspace ke bahar jaata hai');
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, String(a.content ?? ''));
        chownAgent(f);
        return ok({ path: path.relative(WORKSPACE, f), bytes: Buffer.byteLength(String(a.content ?? '')) });
      }

      case 'read_file': {
        const f = safePath(a.path);
        const st = fs.statSync(f);
        if (st.isDirectory()) return bad('ye folder hai, list_dir use karo');
        return ok({ path: path.relative(WORKSPACE, f), bytes: st.size, content: cap(fs.readFileSync(f, 'utf8'), MAX_FILE) });
      }

      case 'list_dir': {
        const f = safePath(a.path || '.');
        const items = fs.readdirSync(f, { withFileTypes: true }).slice(0, 300).map((d) => {
          const full = path.join(f, d.name);
          let size = 0;
          try { size = d.isDirectory() ? 0 : fs.statSync(full).size; } catch { /* ignore */ }
          return { name: d.name, type: d.isDirectory() ? 'dir' : 'file', size };
        });
        return ok({ path: path.relative(WORKSPACE, f) || '.', count: items.length, items });
      }

      case 'grep_files': {
        const pattern = String(a.pattern || '');
        if (!pattern) throw new Error('pattern chahiye');
        const f = safePath(a.path || '.');
        const max = Math.min(200, Number(a.max) || 40);
        const r = await run('grep', ['-rIn', '--binary-files=without-match', '-m', '5', '-E', pattern, f], { timeout: 20000 });
        const lines = r.stdout.split('\n').filter(Boolean).slice(0, max).map((l) => l.replace(WORKSPACE + '/', ''));
        return ok({ pattern, matches: lines.length, lines: lines.map((l) => cap(l, 300)) });
      }

      case 'web_search': return await webSearch(a.query, Math.min(10, Number(a.limit) || 6));
      case 'open_url': return await openUrl(a.url);
      case 'browser': return await browserOpen(a.url);
      case 'run_python': return await runCode('python', a.code);
      case 'run_node': return await runCode('node', a.code);

      case 'http_request': {
        const method = String(a.method || 'GET').toUpperCase();
        const headers = a.headers && typeof a.headers === 'object' ? a.headers : {};
        const r = await fetchText(a.url, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : a.body });
        let bodyText = r.raw;
        if (/html/.test(r.contentType)) bodyText = htmlToText(r.raw).text;
        return ok({ status: r.status, url: r.url, contentType: r.contentType, body: cap(bodyText, MAX_FILE) });
      }

      case 'calculator': {
        const expression = String(a.expression || a.expr || '');
        const value = calcEval(expression);
        return ok({ expression, result: Math.round(value * 1e10) / 1e10 });
      }

      case 'unit_conversion': return ok(convertUnit(a.value, a.from, a.to));

      case 'currency_conversion': {
        const amount = Number(a.amount);
        if (!Number.isFinite(amount)) throw new Error('amount number hona chahiye');
        const from = String(a.from || 'USD').toUpperCase();
        const to = String(a.to || 'INR').toUpperCase();
        if (from === to) return ok({ amount, from, to, result: amount, rate: 1 });
        const fx = await fxRates(from);
        const rate = fx.rates[to];
        if (!rate) throw new Error('currency code galat: ' + to + ' (' + from + ' ke rates me nahi)');
        return ok({ amount, from, to, rate, result: Math.round(amount * rate * 100) / 100, source: fx.source, updated: fx.updated });
      }

      case 'clock': return ok(clockInfo(a.timezone || a.tz));

      case 'questionnaire': {
        const raw = Array.isArray(a.questions) ? a.questions : a.questions ? [a.questions] : [];
        const qs = raw.slice(0, 3).map((q) => (typeof q === 'string' ? { question: q } : { question: String((q && (q.question || q.q)) || ''), options: Array.isArray(q && q.options) ? q.options.slice(0, 6) : undefined })).filter((q) => q.question);
        if (!qs.length) throw new Error('1-3 sawaal chahiye');
        return { ok: true, ask_user: qs, note: 'ye sawaal user ko dikhane hain, jawab ka intezaar karo' };
      }

      case 'mermaid_diagram': return await mermaidDiagram(a.code || a.mermaid, a.name);
      case 'html_sandbox_render': return await htmlRender(a.html || a.code, a.name);
      case 'html_sandbox_readme': {
        const src = String(a.html || a.code || '');
        if (!src.trim()) throw new Error('html khaali hai');
        return ok({ markdown: cap(htmlToMarkdown(src), MAX_FILE) });
      }

      case 'pc_tools': return await pcList();
      case 'pc_call': return await pcCallRaw(String(a.tool || ''), a.args || {});

      case 'pc_look': {
        const wantText = String(a.mode || '') === 'text';
        if (!wantText) {
          const r = await pcCallRaw('pc_window', { op: 'list', timeout_ms: 8000 });
          if (r && r.ok) {
            let titles = [];
            try {
              const j = JSON.parse(String(r.result || '{}'));
              const arr = (j && j.data && Array.isArray(j.data.windows)) ? j.data.windows : [];
              titles = arr.filter((w) => w && w.title && w.visible !== false && !w.minimized && w.title !== 'PopupHost' && w.title !== 'Program Manager')
                .map((w) => String(w.title).trim());
            } catch {
              titles = String(r.result || '').split('\n').map((l) => { const m = l.match(/'([^']*)'/); return m ? m[1].trim() : ''; }).filter(Boolean);
            }
            return ok({ tool: 'pc_window', windows: [...new Set(titles)] });
          }
          return r;
        }
        return await pcSmart(['pc_screen'], { mode: 'text' });
      }
      case 'pc_shot': {
        const name = String(a.name || 'shot-' + Date.now() + '.png').replace(/[^\w.\-]/g, '_');
        const out = path.join(ensureTmp(), name);
        await pcInit();
        const res = await pcRpc('tools/call', { name: 'pc_screen', arguments: { mode: 'shot' } });
        const parts = Array.isArray(res && res.content) ? res.content : [];
        const img = parts.find((p) => p && p.type === 'image' && p.data);
        if (!img) return bad('pc_screen(shot) ne image nahi di: ' + cap(mcpText(res), 300));
        fs.writeFileSync(out, Buffer.from(img.data, 'base64'));
        return ok({ tool: 'pc_screen', mode: 'shot', saved_to: out, bytes: fs.statSync(out).size, mime: img.mimeType || 'image/png' });
      }
      case 'pc_click': return await pcSmart(['pc_input'], { op: 'click', x: Number(a.x), y: Number(a.y) });
      case 'pc_type': return await pcTypeSmart(String(a.text || ''));
      case 'pc_key': return await pcSmart(['pc_input'], { op: 'key', keys: String(a.key || '') });
      case 'pc_open': {
        const target = String(a.target || '').trim();
        if (!target) return bad('target khaali hai');
        const key = openKey(target);
        if (key) {
          const f = await pcCallRaw('pc_window', { op: 'focus', title: key, timeout_ms: 350 });
          if (f && f.ok) return ok({ tool: 'pc_window', action: 'focus', title: key, note: 'pehle se khula tha — naya tab nahi khola' });
        }
        return await pcSmart(['pc_exec'], { lang: 'ps1', script: 'Start-Process "' + target + '"' });
      }
      case 'pc_run': {
        // 25 Dec SPEED: simple commands cmd.exe par (PowerShell spawn ~1s bachta hai)
        const c0 = String(a.cmd || '');
        const simple = /^[A-Za-z0-9 _\-.:\\\/&=%]+$/.test(c0) && !/(^|\s)(get-|set-|start-process|invoke-|stop-|remove-|new-|write-|\$)/i.test(c0);
        return await pcSmart(['pc_exec'], { lang: simple ? 'cmd' : 'ps1', script: c0 });
      }

      default: return bad('unknown tool: ' + name);
    }
  } catch (e) {
    return bad(e);
  }
}

/* ------------------------------------------------------------- protocol -- */


/* 25 Dec: kya ye text raw tool-call JSON hai? (user ko kabhi nahi dikhana) */
function looksLikeToolJson(t) {
  const s = String(t || '');
  if (!/^\s*[\{\[]/.test(s)) return false;
  if (/"(tool|tool_calls|calls|function|name)"\s*:/.test(s)) return true;
  if (/\\"(tool|tool_calls|calls|function|name)\\"\s*:/.test(s)) return true;
  return /\b(tool_calls|calls)\b/.test(s) && s.length < 4000;
}

function parseCalls(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const cands = [];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const before = raw.slice(0, raw.indexOf(fence[0])).trim();
    if (before.length <= 240) cands.push(fence[1]);
  }
  if (/^[[{]/.test(raw)) cands.push(raw);
  // aakhir me chipka JSON (prose + JSON) — 25 Dec: model "Check karta hoon. {"tool":"pc_tools","args":{}}" likh deta tha
  // aur wahi raw JSON user ko dikh jaata tha. Sirf chhoti prose (<=240 chars) ke baad wala tail JSON call maana jaata hai.
  const tail = raw.match(/(\{[\s\S]*\}|\[[\s\S]*\])\s*$/);
  if (tail) {
    const before = raw.slice(0, raw.indexOf(tail[1])).trim();
    if (before.length <= 240 && /"(tool|name|function|tool_calls|calls)"\s*:/.test(tail[1])) cands.push(tail[1]);
  }
  // beech me pada JSON tool call nahi maana jaata (tool result ka echo dobara call ban ke loop chala deta tha)

  for (const c of cands) {
    let j;
    try { j = JSON.parse(c); } catch { continue; }
    const list = [];
    const pushOne = (o, depth) => {
      if (!o || typeof o !== 'object' || (depth || 0) > 5) return;
      // 25 Dec: {"content":"{\"calls\":[{...}]}"} — content ke andar chhupa JSON, jisme calls/tool_calls ho sakte hain
      if (!o.tool && !o.name && !o.function && typeof o.content === 'string' && /tool|name|calls/.test(o.content)) {
        let inner = null;
        try { inner = JSON.parse(o.content); } catch { inner = null; }
        if (inner && typeof inner === 'object') {
          if (Array.isArray(inner)) { inner.forEach((x) => pushOne(x, (depth || 0) + 1)); return; }
          if (Array.isArray(inner.calls)) { inner.calls.forEach((x) => pushOne(x, (depth || 0) + 1)); return; }
          if (Array.isArray(inner.tool_calls)) { inner.tool_calls.forEach((x) => pushOne(x, (depth || 0) + 1)); return; }
          pushOne(inner, (depth || 0) + 1);
          return;
        }
      }
      const fn = o.function && typeof o.function === 'object' ? o.function : null;
      const name = o.tool || o.name || (fn && fn.name);
      let args = o.args || o.arguments || o.parameters || (fn && (fn.arguments || fn.parameters)) || {};
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      if (typeof name === 'string' && name.trim()) list.push({ name: name.trim(), args: args && typeof args === 'object' ? args : {} });
    };
    if (Array.isArray(j)) j.forEach((x) => pushOne(x, 0));
    else if (Array.isArray(j.calls)) j.calls.forEach((x) => pushOne(x, 0));
    else if (Array.isArray(j.tool_calls)) j.tool_calls.forEach((x) => pushOne(x, 0));
    else pushOne(j, 0);
    if (list.length) return list;
  }
  return null;
}

/* ---------------------------------------------------------- streaming ---- */

function jsonHeaders(extra) {
  return Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extra || {});
}

function eventHeaders(extra) {
  return Object.assign({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  }, extra || {});
}

function makeSink(res, mode, payload, sse) {
  const id = 'chatcmpl-agent';
  let started = false;
  let source = '';
  let chars = 0;
  return {
    get started() { return started; },
    get chars() { return chars; },
    start(epName) {
      if (started) return;
      started = true;
      source = epName;
      const hdr = { 'X-Venice-Source': epName, 'X-Venice-Model': payload.model, 'X-Venice-Agent': 'stream' };
      if (mode === 'raw') {
        res.writeHead(200, eventHeaders(hdr));
        res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: payload.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }) + '\n\n');
      } else {
        res.writeHead(200, eventHeaders(hdr));
        if (typeof sse === 'function') sse(res, { type: 'start', source: epName, model: payload.model, replaced: false, agent: true });
      }
    },
    delta(text, epName) {
      if (!text) return;
      this.start(epName || source);
      chars += text.length;
      if (mode === 'raw') {
        res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: payload.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n');
      } else if (typeof sse === 'function') {
        sse(res, { type: 'delta', text });
      }
    },
    finish(trace) {
      this.start(source);
      if (mode === 'raw') {
        res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: payload.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        if (typeof sse === 'function') sse(res, { type: 'done', source, chars, tool_calls: trace || [] });
        res.end();
      }
    },
    fail(msg) {
      if (!started) return false;
      if (mode === 'raw') {
        res.write('data: ' + JSON.stringify({ error: { message: String(msg) } }) + '\n\n');
        res.write('data: [DONE]\n\n');
      } else if (typeof sse === 'function') {
        sse(res, { type: 'error', message: String(msg) });
      }
      res.end();
      return true;
    },
  };
}

/* Ek round: upstream se stream padho, guard ke saath client ko live bhejo.
   Return: {kind:'text'|'calls'|'error', text, calls, ep} */
async function streamRound({ eps, payload, msgs, tools, sink, deadline, toolModel, key }) {
  const errs = [];
  for (const ep of eps) {
    const ctrl = new AbortController();
    const budget = Math.min(ROUND_MS, Math.max(2000, deadline - Date.now()));
    const timer = setTimeout(() => ctrl.abort(new Error('round timeout')), budget);
    let firstByte = setTimeout(() => ctrl.abort(new Error('first-token timeout')), FIRST_BYTE_MS);
    let guard = '';
    let live = false;
    let full = '';
    const nativeCalls = [];
    try {
      const body = { model: toolModel || payload.model, messages: msgs, stream: true };
      if (SEND_TOOLS && tools && tools.length) body.tools = tools;
      if (Number.isFinite(payload.temperature)) body.temperature = payload.temperature;
      if (Number.isFinite(payload.max_tokens)) body.max_tokens = payload.max_tokens;

      const upstream = await fetch(ep.url + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: 'Bearer ' + (key || '') },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!upstream.ok) {
        const t = await upstream.text().catch(() => '');
        const e = new Error(ep.name + ' HTTP ' + upstream.status + ' ' + t.replace(/\s+/g, ' ').slice(0, 160));
        e.status = upstream.status;
        throw e;
      }
      if (!upstream.body) throw new Error(ep.name + ' ne body nahi bheji');

      const reader = upstream.body.getReader();
      const dec = new TextDecoder();
      let buf = '';

      const onDelta = (text) => {
        if (!text) return;
        full += text;
        if (live) { sink.delta(text, ep.name); return; }
        guard += text;
        const firstChar = guard.trimStart()[0];
        if (!firstChar) return;
        if (firstChar === '{' || firstChar === '`') return; // tool JSON ho sakta hai - chup raho
        live = true;
        if (firstByte) { clearTimeout(firstByte); firstByte = null; }
        sink.start(ep.name);
        sink.delta(guard, ep.name);
        guard = '';
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstByte) { clearTimeout(firstByte); firstByte = null; }
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw || raw === '[DONE]') continue;
          let j;
          try { j = JSON.parse(raw); } catch { continue; }
          if (j.error) throw new Error(ep.name + ' error: ' + String(j.error.message || j.error).slice(0, 160));
          const ch = j.choices && j.choices[0];
          if (!ch) continue;
          const delta = ch.delta || {};
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = Number.isFinite(tc.index) ? tc.index : nativeCalls.length;
              nativeCalls[idx] = nativeCalls[idx] || { name: '', args: '' };
              if (tc.function && tc.function.name) nativeCalls[idx].name += tc.function.name;
              if (tc.function && tc.function.arguments) nativeCalls[idx].args += tc.function.arguments;
            }
          }
          const text = delta.content || (ch.message && ch.message.content) || '';
          if (text) onDelta(text);
        }
      }
      if (firstByte) { clearTimeout(firstByte); firstByte = null; }

      const calls = nativeCalls.filter(Boolean).map((c) => {
        let args = {};
        try { args = JSON.parse(c.args || '{}'); } catch { args = { _raw: c.args }; }
        return { name: c.name, args };
      });
      if (calls.length) return { kind: 'calls', calls, ep: ep.name, text: full };
      if (live) return { kind: 'text', text: full, ep: ep.name, streamed: true };
      const parsed = parseCalls(full);
      if (parsed) return { kind: 'calls', calls: parsed, ep: ep.name, text: full };
      return { kind: 'text', text: full, ep: ep.name, streamed: false };
    } catch (e) {
      errs.push(String((e && e.message) || e));
      // sirf tab ruko jab is round me content already client ko ja chuka ho;
      // headers bhej diye hain par text nahi -> agla endpoint try karo (failover zinda rahe)
      if (live) return { kind: 'error', error: errs.join(' | ') };
      continue;
    } finally {
      clearTimeout(timer);
      if (firstByte) clearTimeout(firstByte);
    }
  }
  return { kind: 'error', error: errs.join(' | ') || 'upstream fail' };
}

/* --------------------------------------------------------------- turn ---- */

function pcAllowed(messages, meta) {
  // 25 Dec: PC tools hamesha ON (user: "mera PC poora dedicated to AI hai"). Sirf PC_ALLOW=off band karta hai.
  if (PC_MODE === 'off') return false;
  if (!pcConfigured()) return false;
  if (PC_MODE === 'gate') {
    if (meta && meta.pc === true) return true;
    const last = [...(messages || [])].reverse().find((m) => m && m.role === 'user');
    const text = last && typeof last.content === 'string' ? last.content : '';
    return /(^|[\s,.])(pc|p\.c\.|computer|desktop|screen|laptop)([\s,.]|$)/i.test(text);
  }
  return true;
}

function formatAsk(qs) {
  const lines = (qs || []).map((q, i) => (i + 1) + '. ' + q.question + (q.options && q.options.length ? ' (' + q.options.join(' / ') + ')' : ''));
  return 'Pehle ye bata:\n\n' + lines.join('\n');
}

/* tool metadata: risk + idempotent + timeout (registry isse retry/timeout decide karta hai) */
const TOOL_META = {
  shell: { risk: 'execute' },
  write_file: { risk: 'write' },
  read_file: { risk: 'read', idem: true },
  list_dir: { risk: 'read', idem: true },
  grep_files: { risk: 'read', idem: true },
  web_search: { risk: 'external', idem: true },
  open_url: { risk: 'external', idem: true },
  browser: { risk: 'external', idem: true, timeout: 45000 },
  run_python: { risk: 'execute' },
  run_node: { risk: 'execute' },
  http_request: { risk: 'external', idem: true },
  calculator: { risk: 'read', idem: true },
  unit_conversion: { risk: 'read', idem: true },
  currency_conversion: { risk: 'external', idem: true },
  clock: { risk: 'read', idem: true },
  questionnaire: { risk: 'external' },
  mermaid_diagram: { risk: 'write' },
  html_sandbox_render: { risk: 'write', timeout: 45000 },
  html_sandbox_readme: { risk: 'read', idem: true },
  pc_tools: { risk: 'read', idem: true },
  pc_call: { risk: 'execute' },
  pc_look: { risk: 'read', idem: true },
  pc_shot: { risk: 'write' },
  pc_click: { risk: 'execute' },
  pc_type: { risk: 'execute' },
  pc_key: { risk: 'execute' },
  pc_open: { risk: 'execute' },
  pc_run: { risk: 'execute' },
};

let REGISTRY = null;

/** Poore 28 tools ek registry me — schema, risk, timeout, PC gate sab yahin. */
export function buildRegistry() {
  if (REGISTRY) return REGISTRY;
  const reg = new ToolRegistry();
  for (const [name, description, properties, required] of SPECS) {
    const meta = TOOL_META[name] || {};
    reg.register({
      name,
      description,
      parameters: { type: 'object', properties: properties || {}, required: required || [] },
      risk: meta.risk || 'read',
      idempotent: !!meta.idem,
      timeoutMs: meta.timeout,
      gated: PC_TOOLS.has(name) ? 'pc' : null,
      execute: (args, c) => runTool(name, args, { pcOn: !!(c && c.pcOn), pcHint: !!(c && c.pcHint) }),
    });
  }
  REGISTRY = reg;
  return reg;
}

function systemPrompt(pcOn, registry) {
  const lines = [
    'Tum Ai Kapoor ho — Elvis ke VPS par chalne wala agentic AI. Tools se asli kaam karta hai.',
    '',
    fallbackPrompt(registry.definitions({ pcOn })),
    '',
    'Niym:',
    '- Web ke liye SIRF web_search / open_url / browser use karo. Venice ka apna scraper ya "URL scraping" kabhi mat maango — wo yahan kaam nahi karta.',
    '- Time/date ke liye clock tool hi chalao; andaza mat lagao.',
    '- Calculator/unit/currency ke liye calculator, unit_conversion, currency_conversion — dimaag se hisaab mat karo.',
    '- Root nahi, /root aur /etc nahi, workspace ke bahar file nahi, delete/shutdown/format nahi.',
    '- Tool fail ho to error padho aur doosra rasta lo; user ko jhooth mat bolo.',
    '- Jawab sirf Devanagari Hindi me do (Roman/Hinglish nahi), seedha aur kaam ka. Code maanga ho to pura chalne wala code do.',
  ];
  if (pcOn) {
    lines.push('- PC tools ON hain aur user ke apne PC par asli kaam karte hain (pc_open se app/site khulti hai, pc_look se screen padho, pc_run se PowerShell/CMD). "PC bolo" ya "mode switch karo" jaisi koi shart nahi hai — seedha tool chalao.');
    lines.push('- User ke PC/laptop/desktop/terminal ki koi bhi baat = pc_* tools. `shell`, `run_python`, `run_node` VPS par chalte hain — PC ka kaam unse KABHI mat karo. "command chalao", "terminal me ye chalao", "hostname/user batao" jaisi PC request par pc_run chalao aur jo asli output aaya wahi dikhao.');
    lines.push('- Jawab ka format sakht hai: kaam ho gaya to sirf ek line "हाँ भाई, हो गया।" (multi-step me "हाँ भाई, हो गया — <chhota>।"), aur fail par "भाई, ये नहीं हो पाया — <ek line ki wajah>।" Kabhi JSON, counts, step list, ya "main kya kar raha hoon" wali lines mat likho. Sirf command ka asli output dikhana ho to output hi alag line me do.');
  lines.push('- Sirf batana ya steps batana FAIL hai. Jo kaam bola gaya hai wo tool se ASLI me karo (app kholo = pc_open, type = pc_type, command = pc_run), phir asli output/result batao. User se "aap khud karo" kabhi mat kaho jab tool maujood hai.');
  } else lines.push('- PC tools abhi uplabdh nahi hain (PC bridge configure nahi hai). Isko chhupana nahi — saaf bolo ki PC bridge set nahi hai.');
  return lines.filter(Boolean).join('\n');
}

// Bridge session ko boot par warm rakho (pehli command par handshake ka 1.5-2s bache)
if (pcConfigured()) { setTimeout(() => { pcInit().catch(() => {}); }, 400); }

// 25 Dec SPEED: connection + session ko garam rakho — 20s me ek ping, taaki user bolte hi command turant chale
let pcWarmBusy = false;
if (pcConfigured()) {
  const t = setInterval(async () => {
    if (pcWarmBusy) return;
    pcWarmBusy = true;
    try {
      if (!pcToolsCache) { await pcInit(); try { await pcList(); } catch { /* ignore */ } }
      else await pcRpc('ping', {});
    } catch { /* PC off ho sakta hai — chup raho, agla cycle phir try karega */ }
    pcWarmBusy = false;
  }, 20000);
  if (t.unref) t.unref();
}

export async function agentTurn(ctx) {
  try {
    return await agentTurnInner(ctx);
  } catch (e) {
    console.error('[agent-tools] agentTurn fail:', (e && e.message) || e);
    return false;
  }
}

async function agentTurnInner(ctx) {
  const { res, payload, mode, meta, endpoints, sse } = ctx;
  const eps = typeof endpoints === 'function' ? endpoints() : [];
  if (!eps.length) return false;

  const KEY = typeof ctx.key === 'function' ? ctx.key() : apiKey();
  if (!KEY) {
    console.error('[agent-tools] API key nahi mili (' + KEY_CANDIDATES.join(', ') + ') — agent path OFF, proxy chalega');
    return false;
  }

  const pcOn = pcAllowed(payload.messages, meta);
  // 25 Dec: message PC/computer/terminal ka hai to `shell` bhi PC par jayega (VPS word ho to nahi)
  const uAll = (payload.messages || []).filter((m) => m && m.role === 'user').map((m) => String(m.content || '')).join('\n');
  const pcHint = !!(pcOn
    && /(^|[\s,.])(pc|p\.c\.|computer|desktop|laptop|screen|notepad|excel|word|terminal|powershell|cmd|कंप्यूटर|स्क्रीन|लैपटॉप)([\s,.]|$)/i.test(uAll)
    && !/(vps|server|linux|ubuntu|systemctl|\/opt\/|\/etc\/)/i.test(uAll));
  const registry = buildRegistry();
  const clientMsgs = (payload.messages || []).map((m) => Object.assign(
    {
      role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
      content: String(m.content || '').slice(0, 12000),
    },
    m.mind ? { mind: String(m.mind) } : {}
  ));
  const firstSystem = clientMsgs[0] && clientMsgs[0].role === 'system' ? clientMsgs.shift() : null;
  const isMind = !!(firstSystem && firstSystem.mind);   // server mind:<slug> ke liye yahi marker lagata hai
  const agentSys = { role: 'system', content: systemPrompt(pcOn, registry) };
  if (isMind && firstSystem) {
    firstSystem.content = String(firstSystem.content || '') + '\n\n---\nYahan ke pakke niyam (mind persona se upar):\n- Jawab Hindi (Devanagari) me do jab tak user kisi aur zaban me na kahe.\n- Tumhara naam Ai Kapoor hai.\n- PC tools tumhare paas ASLI me on hain (pc_open, pc_look, pc_exec, pc_input, pc_key...). "PC bolo" ya mode switch jaisi koi shart nahi hai — user jo bole wo tool se kar do, sirf batana kaafi nahi.\n- Tool ka result kabhi mat banao; jo output aaya wahi bolo.';
  }
  const msgs = (isMind ? [agentSys, firstSystem] : [firstSystem, agentSys]).concat(clientMsgs).filter(Boolean);

  // FAST PATH (25 Dec): roz ka PC command seedha bridge par — koi model round nahi
  try {
    const lastU = clientMsgs.slice().reverse().find((m) => m.role === 'user');
    const uTxt = lastU ? String(lastU.content || '') : '';
    const fi = (!/^https?:/i.test(uTxt.trim()) && uTxt.length < 200) ? fastIntent(uTxt) : null;
    if (fi) {
      // DEDUPE (25 Dec): wahi command 10s ke andar dobara = koi dobara launch nahi
      const dkey = String(fi.why || fi.name) + '|' + JSON.stringify(fi.args || {}).slice(0, 160);
      const dnow = Date.now();
      const dprev = FAST_DEDUPE.get(dkey) || 0;
      if (dnow - dprev < 10000) {
        const sinkD = makeSink(res, mode, payload, sse);
        sinkD.start('fast');
        sinkD.delta((fi.done || 'Ye kaam') + ' — ye command abhi ' + Math.round((dnow - dprev) / 100) / 10 + 's pehle hi chal chuka hai, dobara nahi chalaya.', 'fast');
        sinkD.finish([{ tool: fi.name, args: fi.args, ok: true, why: (fi.why || '') + ':dedupe', ms: 0 }]);
        return true;
      }
      FAST_DEDUPE.set(dkey, dnow);

      // 25 Dec: multi-step fast intent (app kholo + type karo)
      if (Array.isArray(fi.steps) && fi.steps.length) {
        const tr = [];
        let okAll = true;
        let lastWin = [];
        for (const st of fi.steps) {
          let rr = null;
          try { rr = await runTool(st.name, st.args, { pcOn: true }); }
          catch (e) { rr = { ok: false, error: String((e && e.message) || e) }; }
          const okS = !!(rr && rr.ok !== false);
          if (!okS) okAll = false;
          tr.push({ tool: st.name, args: st.args, ok: okS, why: fi.why, ms: 0 });
          if (st.name === 'pc_look' && rr && Array.isArray(rr.windows)) lastWin = rr.windows;
          if (st.wait) await new Promise((z) => setTimeout(z, st.wait));
          if (!okS) break;
        }
        let txtS = okAll ? 'हाँ भाई, हो गया।' : 'भाई, ये नहीं हो पाया — PC par action pura nahi chala।';
        const sinkS = makeSink(res, mode, payload, sse);
        sinkS.start('fast');
        sinkS.delta(txtS, 'fast');
        sinkS.finish(tr);
        return true;
      }

      // 25 Dec: "sab kuch band karke refresh karo" — list -> close each -> refresh -> verify
      if (fi.why === 'close-all') {
        const tr = [];
        const KEEP = /^(Program Manager|Windows Input Experience|Microsoft Text Input Application|PopupHost|Taskbar|Settings|Start)$/i;
        const l1 = await runTool('pc_look', { mode: 'windows' }, { pcOn: true });
        const before = Array.isArray(l1 && l1.windows) ? l1.windows : [];
        const targets = before.filter((t) => !KEEP.test(String(t || '').trim())).slice(0, 12);
        const closed = [];
        for (const title of targets) {
          const rr = await runTool('pc_call', { tool: 'pc_window', args: { op: 'close', title } }, { pcOn: true });
          const okc = !!(rr && rr.ok !== false);
          tr.push({ tool: 'pc_window(close)', args: { title }, ok: okc, why: 'close-all', ms: 0 });
          if (okc) closed.push(title);
        }
        await runTool('pc_key', { key: 'f5' }, { pcOn: true });
        tr.push({ tool: 'pc_key', args: { key: 'f5' }, ok: true, why: 'close-all', ms: 0 });
        const l2 = await runTool('pc_look', { mode: 'windows' }, { pcOn: true });
        const after = Array.isArray(l2 && l2.windows) ? l2.windows : [];
        const left = after.filter((t) => !KEEP.test(String(t || '').trim()));
        const txtC = closed.length
          ? 'हाँ भाई, हो गया — ' + closed.length + ' windows बंद, refresh भी हो गया।'
          : 'हाँ भाई, हो गया — बंद करने को कुछ खुला नहीं था, refresh भेज दिया।';
        const sinkC = makeSink(res, mode, payload, sse);
        sinkC.start('fast');
        sinkC.delta(txtC, 'fast');
        sinkC.finish(tr);
        return true;
      }

      const t0 = Date.now();
      let r0 = null;
      try { r0 = await runTool(fi.name, fi.args, { pcOn: true }); }
      catch (e) { r0 = { ok: false, error: String((e && e.message) || e) }; }
      const ms = Date.now() - t0;
      const ok0 = !!(r0 && r0.ok !== false);
      let out0;
      if (ok0) {
        const raw0 = JSON.stringify(r0 || {});
        if (fi.why === 'youtube-play') {
          const pl = /PLAYING\s+([\w-]{11})\s*\|\s*([^"\\]*)/.exec(raw0);
          const title = pl && pl[2] ? pl[2].trim().slice(0, 80) : '';
          if (title) out0 = fi.done + ' — video ' + pl[1] + ', window: ' + title;
          else if (/SEARCH_ONLY/.test(raw0)) out0 = 'YouTube search khul gaya, par video play confirm nahi hua (search page se videoId nahi mila).';
          else out0 = fi.done + ' (playback confirm nahi hua)';
        } else if (fi.why === 'screen-look' && Array.isArray(r0 && r0.windows)) {
          const w = r0.windows.slice(0, 12);
          out0 = 'हाँ भाई, हो गया।' + (w.length ? '\n\n' + w.join(' | ') : '\n\n(koi window khuli nahi)');
        } else if (fi.why === 'screen-look') {
          const scr = String((r0 && (r0.result || r0.text)) || '');
          let lines = [];
          try {
            const j = JSON.parse(scr);
            const arr = (j && j.data && Array.isArray(j.data.lines)) ? j.data.lines : [];
            lines = arr.map((l) => String((l && l.text) || '').trim()).filter(Boolean);
          } catch { lines = scr.split('\n').map((s) => s.trim()).filter(Boolean); }
          lines = lines.slice(0, 20);
          out0 = 'हाँ भाई, हो गया।' + (lines.length ? '\n\n' + lines.join('\n') : '\n\n(screen par koi text nahi mila)');
        } else if (fi.why === 'cmd-run') {
          let resTxt = String((r0 && (r0.result || r0.text || r0.output)) || '').trim();
          try {
            const jj = JSON.parse(resTxt);
            const dd = (jj && jj.data) || {};
            resTxt = String(dd.stdout || dd.output || dd.text || jj.stdout || '').trim();
          } catch { /* plain text hi hai */ }
          out0 = 'हाँ भाई, हो गया।' + (resTxt ? '\n\n' + resTxt.slice(0, 1200) : '');
        } else {
          out0 = 'हाँ भाई, हो गया।';
        }
      } else {
        const err0 = String((r0 && (r0.error || r0.message)) || 'error').slice(0, 160);
        out0 = 'भाई, ये नहीं हो पाया — ' + (/PC abhi reachable nahi|PC bridge set nahi/.test(err0)
          ? 'PC abhi reachable nahi hai (PC ya Tailscale band hai)।'
          : err0);
      }
      const sink0 = makeSink(res, mode, payload, sse);
      sink0.start('fast');
      sink0.delta(out0, 'fast');
      sink0.finish([{ tool: fi.name, args: fi.args, ok: ok0, why: fi.why, ms }]);
      return true;
    }
  } catch (e) { console.error('[fast] skip:', (e && e.message) || e); }

  const sink = makeSink(res, mode, payload, sse);
  const provider = new OpenAICompatibleProvider({
    endpoints: eps,
    key: KEY,
    firstByteMs: FIRST_BYTE_MS,
    roundMs: ROUND_MS,
    sendTools: SEND_TOOLS,
  });
  const agent = new Agent({
    registry,
    provider,
    limits: {
      maxRounds: MAX_ROUNDS,
      maxRuntimeMs: TOTAL_MS,
      maxOutputChars: MAX_OUT,
      toolTimeoutMs: SHELL_MS,
      maxRepeatedCalls: 2,
    },
    log: (m) => console.error('[agent]', m),
  });

  const onToolStart = (calls, ep) => {
    if (mode === 'raw' && !sink.started) {
      sink.start(ep || 'agent');
      try { res.write(': tool chal raha hai\n\n'); } catch { /* ignore */ }
    }
  };

  if (mode === 'json') {
    const r = await agent.run({ messages: msgs, model: payload.model, toolModel: ROUTE ? FAST_MODEL : '', pcOn, pcHint });
    if (!r.handled) return false;
    let text = r.ask ? formatAsk(r.ask) : r.text;
    if (!r.ask && looksLikeToolJson(text)) {
      console.error('[agent] raw tool-json reply suppressed:', String(text).slice(0, 300));
      text = 'Ye command theek se nahi chala. Ek baar dobara bhejo — main tool chala kar jawab dunga.';
    }
    res.writeHead(200, jsonHeaders({
      'X-Venice-Source': r.ep || 'agent',
      'X-Venice-Model': payload.model,
      'X-Venice-Agent': 'json',
      'X-Venice-Rounds': String((r.trace || []).length),
    }));
    res.end(JSON.stringify({
      id: 'chatcmpl-agent', object: 'chat.completion', model: payload.model, source: r.ep || 'agent',
      model_replaced: !!(meta && meta.replaced), agent: true, tool_calls: r.trace || [],
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    }));
    return true;
  }

  // 25 Dec: raw tool-call JSON user ko live stream me bhi nahi jana chahiye — pehle buffer, phir faisla
  let held = '';
  let suppressed = false;
  const pushText = (t, ep) => {
    if (suppressed) return;
    held += String(t || '');
    const s = held.trimStart();
    if (!s) return;
    if (s[0] === '{' || s[0] === '[') {
      if (looksLikeToolJson(s)) { suppressed = true; held = ''; return; }
      if (s.length < 200) return;
    }
    sink.delta(held, ep || 'agent');
    held = '';
  };

  const r = await agent.run({
    messages: msgs,
    model: payload.model,
    toolModel: ROUTE ? FAST_MODEL : '',
    pcOn,
    onToolStart,
    onText: pushText,
  });

  if (!r.handled) {
    if (!sink.started) return false;                 // proxy ko mauka do
    sink.fail('upstream fail: ' + cap(r.error || '', 300));
    return true;
  }

  let text = r.ask ? formatAsk(r.ask) : r.text;
  if (suppressed || (!r.ask && looksLikeToolJson(text))) {
    if (suppressed) console.error('[agent] raw tool-json stream suppressed');
    text = 'Ye command theek se nahi chala. Ek baar dobara bhejo — main tool chala kar jawab dunga.';
    if (!sink.started) sink.start(r.ep || 'agent');
    sink.delta(text, r.ep || 'agent');
    sink.finish(r.trace || []);
    return true;
  }
  if (r.ask || sink.chars === 0) {
    sink.start(r.ep || 'agent');
    sink.delta(text || 'Kaam ho gaya, par model ne final jawab nahi diya. Dobara poochho.', r.ep || 'agent');
  }
  sink.finish(r.trace || []);
  return true;
}

/* ------------------------------------------------- pc-agent bridge API -- */
/* 25 Dec: pc-agent.mjs (computer-use loop) ke liye bridge seedha kholta hai */
export async function pcTypeToolbar(text) { return await pcTypeSmart(String(text || '')); }
export async function pcKeyToolbar(keys) {
  const map = { Enter: '{ENTER}', Esc: '{ESC}', Escape: '{ESC}', Tab: '{TAB}', Backspace: '{BACKSPACE}', Up: '{UP}', Down: '{DOWN}', Left: '{LEFT}', Right: '{RIGHT}', 'Ctrl+Z': '^z', 'Ctrl+A': '^a', 'Ctrl+V': '^v', 'Ctrl+C': '^c', 'Ctrl+L': '^l', Space: ' ' };
  const k = map[String(keys || '')] || String(keys || '');
  return await pcCallRaw('pc_input', { op: 'key', keys: k });
}
export async function pcBridge(name, args) { return await pcCallRaw(String(name || ''), args || {}); }

export async function pcShotBase64() {
  try {
    await pcInit();
    const res = await pcRpc('tools/call', { name: 'pc_screen', arguments: { mode: 'shot' } });
    const parts = Array.isArray(res && res.content) ? res.content : [];
    const img = parts.find((p) => p && p.type === 'image' && p.data);
    return img ? { b64: img.data, mime: img.mimeType || 'image/png' } : null;
  } catch { return null; }
}
