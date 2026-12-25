import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
const KEY = fs.readFileSync('/opt/venice-gateway/api_key.txt','utf8').trim();
const UP = { host:'127.0.0.1', port:3456 };
const DEFAULT_MODEL = 'venice-uncensored-1-2';
// --- extra providers (25 Dec): Gemini + Astra, Venice route untouched ---
const PROVIDERS = [
  { name:'gemini', base:'https://generativelanguage.googleapis.com/v1beta/openai',
    keyFile:'/opt/venice-gateway/gemini_key.txt',
    models:['gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen','gemini-helium','gemini-4-helium','gemini-4-argon'] },
  { name:'astra', base:'http://127.0.0.1:8191/v1',
    keyFile:'/opt/venice-gateway/astra_key.txt',
    models:['astra-6.3','astra-6','astra-5.5','gpt-5.1','gpt-5'] }
];
// --- credit-gated models (25 Dec): listed always, answered with a friendly note until funded ---
const CREDIT_FILE = '/opt/venice-gateway/credit_models.json';
function creditCfg(){
  try {
    const j = JSON.parse(fs.readFileSync(CREDIT_FILE,'utf8'));
    return { enabled: !!j.enabled, models: Array.isArray(j.models)?j.models:[],
      provider: j.provider || { name:'trustedrouter', base:'https://api.trustedrouter.com/v1', keyFile:'/opt/venice-gateway/trustedrouter_key.txt' } };
  } catch(e){ return { enabled:false, models:[], provider:null }; }
}
const CREDIT_NOTE = 'ये model Venice/router credit वाला है — अभी balance 0 है इसलिए जवाब नहीं आएगा। Credit डालने के बाद यही button चालू हो जाएगा।';
function provKey(pr){ try { return fs.readFileSync(pr.keyFile,'utf8').trim(); } catch(e){ return ''; } }
function providerFor(model){
  for (const pr of PROVIDERS) if (pr.models.indexOf(model) >= 0) return pr;
  const c = creditCfg();
  if (c.enabled && c.provider && c.models.indexOf(model) >= 0) return c.provider;
  return null;
}
function providerModelIds(){ const out=[]; for (const pr of PROVIDERS) for (const m of pr.models) if (out.indexOf(m)<0) out.push(m); const c=creditCfg(); for (const m of c.models) if (out.indexOf(m)<0) out.push(m); return out; }
function withProviders(list){ const out=(list||[]).slice(); for (const m of providerModelIds()) if (out.indexOf(m)<0) out.push(m); return out; }
const CORS = {
  'access-control-allow-origin':'*',
  'access-control-allow-methods':'GET,POST,OPTIONS',
  'access-control-allow-headers':'authorization,content-type,x-api-key',
  'access-control-expose-headers':'content-type',
  'access-control-max-age':'86400'
};
const PAGE_MAP = { '/venicetest':'venicetest.html', '/s/venicetest':'venicetest.html', '/venicechat':'venicechat.html', '/s/venicechat':'venicechat.html' };
const RAW_MAP  = { '/venicetest.raw':'venicetest.html', '/s/venicetest.raw':'venicetest.html', '/venicechat.raw':'venicechat.html', '/s/venicechat.raw':'venicechat.html' };
const COOKIE_NAME = 'vw_session';
const COOKIE_PATH = '/veniceapi';
const COOKIE_MAX_AGE = 30*24*3600;
let cache = { at:0, list:[] };
function sign(host, exp){ return crypto.createHmac('sha256', KEY).update(host + '|' + exp).digest('hex'); }
function makeCookie(host){
  const exp = Date.now() + COOKIE_MAX_AGE*1000;
  return COOKIE_NAME + '=' + exp + '.' + sign(host, exp) + '; Path=' + COOKIE_PATH + '; Max-Age=' + COOKIE_MAX_AGE + '; HttpOnly; Secure; SameSite=Lax';
}
function cookieOk(req){
  const raw = String(req.headers['cookie']||'');
  const m = raw.match(new RegExp('(?:^|;\\s*)' + COOKIE_NAME + '=([^;]+)'));
  if (!m) return false;
  const parts = m[1].split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!exp || Date.now() > exp) return false;
  const want = sign(String(req.headers['host']||''), exp);
  const got = parts[1];
  if (got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch(e) { return false; }
}
async function modelList(){
  if (cache.list.length && Date.now()-cache.at < 300000) return withProviders(cache.list);
  try {
    const r = await fetch('http://127.0.0.1:3456/v1/models');
    const j = await r.json();
    cache = { at:Date.now(), list:(j.data||[]).map(m=>m.id) };
  } catch(e) {}
  return withProviders(cache.list);
}
function keyOk(req,url){
  const h = String(req.headers['authorization']||'');
  if (h.toLowerCase().startsWith('bearer ') && h.slice(7).trim() === KEY) return true;
  if (String(req.headers['x-api-key']||'').trim() === KEY) return true;
  if (url.searchParams.get('key') === KEY) return true;
  return false;
}
function sendJson(res,code,obj,extra){
  res.writeHead(code, { ...CORS, 'content-type':'application/json', ...(extra||{}) });
  res.end(JSON.stringify(obj));
}
function readBody(req){
  return new Promise((resolve)=>{ const c=[]; req.on('data',x=>c.push(x)); req.on('end',()=>resolve(Buffer.concat(c))); req.on('error',()=>resolve(Buffer.alloc(0))); });
}
function rateLimitsBody(models){
  return { data: {
    accessPermitted: true,
    apiTier: { id:'paid', isCharged:false },
    balances: { USD: 0, DIEM: 0, BUNDLED_CREDITS: 0 },
    keyExpiration: '2099-01-01T00:00:00.000Z',
    nextEpochBegins: '2099-01-01T00:00:00.000Z',
    rateLimits: models.slice(0,6).map(m=>({ rateLimits:[{ amount:100, type:'RPM' }], apiModelId:m }))
  } };
}
const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
  let pathname = url.pathname.replace(/\/+$/,'') || '/';

  if (req.method === 'GET' && (PAGE_MAP[pathname] || RAW_MAP[pathname])) {
    const isRaw = !!RAW_MAP[pathname];
    const file = 'C:/pcagent/' + (isRaw ? RAW_MAP[pathname] : PAGE_MAP[pathname]);
    if (fs.existsSync(file)) {
      res.writeHead(200, {
        ...CORS,
        'content-type': (isRaw?'text/plain':'text/html')+'; charset=utf-8',
        'cache-control':'no-store',
        'set-cookie': makeCookie(String(req.headers['host']||''))
      });
      res.end(fs.readFileSync(file));
      return;
    }
    sendJson(res, 404, {error:{message:'page not found',type:'not_found'}});
    return;
  }

  const explicit = keyOk(req,url);
  if (!explicit && !cookieOk(req)) {
    sendJson(res, 401, {error:{message:'invalid api key or expired page session',type:'auth_error'}});
    return;
  }
  url.searchParams.delete('key');

  if (req.method === 'GET' && pathname.endsWith('/api_keys/rate_limits')) {
    sendJson(res, 200, rateLimitsBody(await modelList()));
    return;
  }

  if (req.method === 'GET' && (pathname.endsWith('/v1/models') || pathname.endsWith('/models'))) {
    const list = await modelList();
    sendJson(res, 200, { object:'list', data: list.map(m => ({ id:m, object:'model', owned_by:(providerFor(m)||{}).name || 'venice' })) });
    return;
  }

  const headers = { ...req.headers };
  delete headers.host;
  delete headers['content-length'];
  let body = null;
  if (req.method === 'POST' && pathname.endsWith('/chat/completions')) {
    const raw = await readBody(req);
    let parsed = null;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch(e) { parsed = null; }
    if (parsed && typeof parsed === 'object') {
      const list = await modelList();
      if (parsed.stream === undefined) parsed.stream = false;
      if (parsed.model === undefined || parsed.model === null || parsed.model === '') {
        parsed.model = DEFAULT_MODEL;
      } else if (list.length && !list.includes(parsed.model)) {
        sendJson(res, 400, {error:{message:'unknown model: '+parsed.model, type:'invalid_request_error', available_models:list}});
        return;
      }
      const ccfg = creditCfg();
      if (!ccfg.enabled && ccfg.models.indexOf(parsed.model) >= 0) {
        const note = CREDIT_NOTE;
        if (parsed.stream) {
          res.writeHead(200, { ...CORS, 'content-type':'text/event-stream; charset=utf-8', 'cache-control':'no-store', 'x-venice-source':'credit-gate', 'x-venice-model':parsed.model });
          res.write('data: ' + JSON.stringify({ id:'chatcmpl-credit', object:'chat.completion.chunk', model:parsed.model, choices:[{index:0,delta:{role:'assistant',content:note},finish_reason:null}] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ id:'chatcmpl-credit', object:'chat.completion.chunk', model:parsed.model, choices:[{index:0,delta:{},finish_reason:'stop'}] }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          sendJson(res, 200, { id:'chatcmpl-credit', object:'chat.completion', model:parsed.model, source:'credit-gate', choices:[{index:0,message:{role:'assistant',content:note},finish_reason:'stop'}] });
        }
        return;
      }
      const prov = providerFor(parsed.model);
      if (prov) {
        const pk = provKey(prov);
        if (!pk) { sendJson(res, 503, {error:{message:'provider key missing: '+prov.name, type:'gateway_error'}}); return; }
        try {
          const r = await fetch(prov.base + '/chat/completions', { method:'POST', headers:{ 'content-type':'application/json', authorization:'Bearer '+pk }, body: JSON.stringify(parsed) });
          const ct = r.headers.get('content-type') || 'application/json';
          res.writeHead(r.status, { ...CORS, 'content-type': ct, 'x-provider': prov.name });
          if (r.body) { Readable.fromWeb(r.body).pipe(res); } else { res.end(await r.text()); }
        } catch (e) {
          sendJson(res, 502, { error:{ message:'provider '+prov.name+': '+e.message, type:'gateway_error' } });
        }
        return;
      }
      body = Buffer.from(JSON.stringify(parsed));
      headers['content-type'] = 'application/json';
    } else {
      body = raw;
    }
    headers['content-length'] = String(body.length);
  }
  const path = pathname + (url.search ? url.search : '');
  const p = http.request({ ...UP, method:req.method, path, headers }, (up)=>{
    const h = { ...up.headers };
    for (const [k,v] of Object.entries(CORS)) h[k] = v;
    res.writeHead(up.statusCode || 502, h);
    up.pipe(res);
  });
  p.on('error',(e)=> sendJson(res, 502, {error:{message:'upstream: '+e.message,type:'gateway_error'}}));
  if (body) { p.end(body); } else { req.pipe(p); }
});
server.listen(8797,'127.0.0.1',()=>console.log('venice api gateway v3 (cookie session) on 127.0.0.1:8797'));

// REQ_COUNTER: log every request so the model-call count per turn is measurable
server.on('request', async (req) => {
  try {
    const fsm = await import('fs');
    fsm.appendFileSync('/opt/venice-gateway/logs/requests.log', new Date().toISOString() + ' ' + req.method + ' ' + (req.url || '') + '\n');
  } catch (e) {}
});

// REQ_BODY: log what each request carries (model, message count, tools present) for turn analysis
server.on('request', (req, res) => {
  try {
    if (!req.url || !req.url.includes('/chat/completions')) return;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const fsm = await import('fs');
        const body = Buffer.concat(chunks).toString('utf8');
        let model = '', nmsg = 0, ntools = 0, lastUser = '';
        try {
          const j = JSON.parse(body || '{}');
          model = j.model || '';
          nmsg = Array.isArray(j.messages) ? j.messages.length : 0;
          ntools = Array.isArray(j.tools) ? j.tools.length : 0;
          const ms = Array.isArray(j.messages) ? j.messages : [];
          for (let i = ms.length - 1; i >= 0; i--) {
            if (ms[i] && ms[i].role === 'user') {
              const c = ms[i].content;
              lastUser = typeof c === 'string' ? c : JSON.stringify(c);
              break;
            }
          }
        } catch (e) {}
        const line = new Date().toISOString() + ' model=' + model + ' msgs=' + nmsg +
          ' tools=' + ntools + ' bytes=' + body.length + ' user=' +
          String(lastUser).replace(/\s+/g, ' ').slice(0, 90) + '\n';
        fsm.appendFileSync('/opt/venice-gateway/logs/bodies.log', line);
      } catch (e) {}
    });
  } catch (e) {}
});

// BREAKDOWN: where the prompt bytes go (system vs tools vs history)
server.on('request', (req, res) => {
  try {
    if (!req.url || !req.url.includes('/chat/completions')) return;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const fsm = await import('fs');
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const ms = Array.isArray(j.messages) ? j.messages : [];
        const sys = ms.length && ms[0] && ms[0].role === 'system' ? JSON.stringify(ms[0].content || '') : '';
        const rest = JSON.stringify(ms.slice(sys ? 1 : 0));
        const tools = JSON.stringify(j.tools || []);
        fsm.appendFileSync('/opt/venice-gateway/logs/breakdown.log',
          new Date().toISOString() + ' sys=' + sys.length + ' tools=' + tools.length +
          ' history=' + rest.length + ' msgs=' + ms.length + ' ntools=' + (j.tools || []).length + '\n');
      } catch (e) {}
    });
  } catch (e) {}
});

// TOOLSIZES: per-tool schema weight
server.on('request', (req, res) => {
  try {
    if (!req.url || !req.url.includes('/chat/completions')) return;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const fsm = await import('fs');
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const tools = Array.isArray(j.tools) ? j.tools : [];
        if (!tools.length) return;
        const rows = tools.map((t) => {
          const n = (t.function && t.function.name) || t.name || '?';
          return n + ':' + JSON.stringify(t).length;
        });
        fsm.appendFileSync('/opt/venice-gateway/logs/toolsizes.log', new Date().toISOString() + ' ' + rows.join(' ') + '\n');
      } catch (e) {}
    });
  } catch (e) {}
});
