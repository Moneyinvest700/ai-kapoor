/* agent-runtime.mjs — Ai Kapoor ka agent engine (25 Dec 2026)
   ChatGPT wale runtime ka structure, par koi dependency nahi (ajv ki jagah apna validator).

   Isme hai: ToolRegistry (schema validation + risk + retry policy), withTimeout, retry,
   stableJSON, parseToolCalls (native -> <tool_calls> -> ```json -> bare JSON),
   fallbackPrompt, OpenAICompatibleProvider (vps -> pc failover, asli streaming, key assert),
   Agent (rounds, deadline, repeat guard, parallel tools, ask_user).
   Transport (SSE/page) isme nahi hai — wo agent-tools.mjs ke sink se aata hai. */

export const DEFAULTS = {
  maxRounds: 8,
  maxToolCalls: 40,
  maxRetries: 2,
  toolTimeoutMs: 30000,
  modelTimeoutMs: 90000,
  maxRuntimeMs: 180000,
  maxOutputChars: 6000,
  maxRepeatedCalls: 2,
  firstByteMs: 8000,
};

export class AgentError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withTimeout(fn, ms, parentSignal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new AgentError('TOOL_TIMEOUT', 'timeout ' + ms + 'ms', true)), ms);
  const onParent = () => ctrl.abort(new AgentError('ABORTED', 'client gone'));
  if (parentSignal) {
    if (parentSignal.aborted) onParent();
    else parentSignal.addEventListener('abort', onParent, { once: true });
  }
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(ctrl.signal)),
      new Promise((_, reject) => {
        ctrl.signal.addEventListener('abort', () => reject(ctrl.signal.reason || new AgentError('ABORTED', 'aborted')), { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParent);
  }
}

function transient(err) {
  const status = err && (err.status || err.statusCode);
  if (err && err.retryable === true) return true;
  return [429, 502, 503, 504].includes(status) || /ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed/i.test(String(err && err.message));
}

export async function retry(fn, opts = {}) {
  const maxRetries = Number.isFinite(opts.maxRetries) ? opts.maxRetries : DEFAULTS.maxRetries;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal && opts.signal.aborted) throw opts.signal.reason || new AgentError('ABORTED', 'aborted');
    try {
      return await fn();
    } catch (err) {
      if (!transient(err) || attempt >= maxRetries) throw err;
      await sleep(Math.min(1000 * 2 ** attempt, 8000) + Math.random() * 200);
    }
  }
}

export function stableJSON(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJSON).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableJSON(value[k])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

/* ------------------------------------------------------ schema (ajv-free) -- */

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** Chhota JSON-schema validator: sirf wahi keywords jo hamare tools use karte hain. */
export function validateSchema(schema, args) {
  const errors = [];
  const warnings = [];
  const val = args === undefined || args === null ? {} : args;

  function walk(node, value, at) {
    if (!node || typeof node !== 'object') return;
    const t = node.type;
    if (t) {
      const want = Array.isArray(t) ? t : [t];
      const got = typeOf(value);
      const okType = want.some((w) => w === got || (w === 'integer' && got === 'number' && Number.isInteger(value)) || (w === 'number' && got === 'number'));
      if (!okType) { errors.push(at + ': ' + want.join('|') + ' chahiye tha, mila ' + got); return; }
    }
    if (Array.isArray(node.enum) && !node.enum.includes(value)) errors.push(at + ': allowed values ' + JSON.stringify(node.enum));
    if (typeof value === 'string') {
      if (Number.isFinite(node.minLength) && value.length < node.minLength) errors.push(at + ': kam se kam ' + node.minLength + ' chars');
      if (Number.isFinite(node.maxLength) && value.length > node.maxLength) errors.push(at + ': zyada se zyada ' + node.maxLength + ' chars');
      if (node.pattern) { try { if (!new RegExp(node.pattern).test(value)) errors.push(at + ': pattern match nahi hua'); } catch { /* ignore bad pattern */ } }
    }
    if (typeof value === 'number') {
      if (Number.isFinite(node.minimum) && value < node.minimum) errors.push(at + ': ' + node.minimum + ' se kam nahi');
      if (Number.isFinite(node.maximum) && value > node.maximum) errors.push(at + ': ' + node.maximum + ' se zyada nahi');
    }
    if (typeOf(value) === 'object' && (node.properties || node.required)) {
      for (const req of node.required || []) {
        if (value[req] === undefined || value[req] === null) errors.push(at + '.' + req + ': zaroori hai');
      }
      const props = node.properties || {};
      for (const [k, v] of Object.entries(value)) {
        if (props[k]) walk(props[k], v, at + '.' + k);
        else warnings.push(at + '.' + k + ': schema me nahi hai (bhej diya)');
      }
    }
    if (typeOf(value) === 'array' && node.items) value.forEach((v, i) => walk(node.items, v, at + '[' + i + ']'));
  }

  walk(schema, val, 'args');
  return { ok: errors.length === 0, errors, warnings };
}

/* ---------------------------------------------------------- registry ------ */

const RISKS = ['read', 'write', 'execute', 'external'];

export class ToolRegistry {
  constructor() { this.tools = new Map(); }

  register(def) {
    const { name, description, parameters, execute, risk = 'read', idempotent = false, timeoutMs, maxOutputChars, gated } = def || {};
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(String(name || ''))) throw new Error('invalid tool name: ' + name);
    if (this.tools.has(name)) throw new Error('duplicate tool: ' + name);
    if (!RISKS.includes(risk)) throw new Error('invalid risk: ' + risk + ' (' + name + ')');
    if (typeof execute !== 'function') throw new Error('missing execute: ' + name);
    this.tools.set(name, {
      name, description: description || '', parameters: parameters || { type: 'object', properties: {} },
      execute, risk, idempotent: !!idempotent, timeoutMs, maxOutputChars, gated: gated || null,
    });
    return this;
  }

  get(name) { return this.tools.get(name); }
  has(name) { return this.tools.has(name); }
  all() { return [...this.tools.values()]; }

  /** gated tools (jaise PC) sirf permission milne par list hote hain */
  list({ pcOn = false } = {}) {
    return this.all().filter((t) => !t.gated || pcOn);
  }

  definitions(opts) {
    return this.list(opts).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  /** validate -> timeout -> cap. Retry sirf idempotent read/external par. */
  async execute(name, args, ctx = {}) {
    const tool = this.get(name);
    if (!tool) return { ok: false, error: 'unknown tool: ' + name + '. Available: ' + this.list(ctx).map((t) => t.name).join(', ') };
    if (tool.gated && !ctx.pcOn) return { ok: false, error: 'tool "' + name + '" abhi band hai — Elvis ke message me "PC"/"computer"/"screen" chahiye' };

    const v = validateSchema(tool.parameters, args);
    if (!v.ok) return { ok: false, error: 'args galat hain (' + name + '): ' + v.errors.slice(0, 4).join('; '), validation: v };

    const cap = tool.maxOutputChars || DEFAULTS.maxOutputChars;
    const trim = (res) => {
      if (!res || typeof res !== 'object') return res;
      const out = {};
      for (const [k, val] of Object.entries(res)) {
        out[k] = typeof val === 'string' && val.length > cap ? val.slice(0, cap) + '\n…[' + (val.length - cap) + ' chars cut]' : val;
      }
      return out;
    };

    const once = () => withTimeout((signal) => tool.execute(args || {}, Object.assign({}, ctx, { signal })), tool.timeoutMs || DEFAULTS.toolTimeoutMs, ctx.signal);
    try {
      const canRetry = tool.idempotent && (tool.risk === 'read' || tool.risk === 'external');
      const res = canRetry ? await retry(once, { maxRetries: DEFAULTS.maxRetries, signal: ctx.signal }) : await once();
      const out = trim(res);
      if (v.warnings.length && out && typeof out === 'object') out.warnings = v.warnings.slice(0, 3);
      return out;
    } catch (e) {
      const code = e && e.code;
      if (code === 'TOOL_TIMEOUT') return { ok: false, error: 'timeout: ' + name + ' ne ' + Math.round((tool.timeoutMs || DEFAULTS.toolTimeoutMs) / 1000) + 's me jawab nahi diya' };
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
}

/* ------------------------------------------------------ tool call parse --- */

function normalizeCall(c) {
  if (!c || typeof c !== 'object') return null;
  const fn = c.function && typeof c.function === 'object' ? c.function : null;
  const name = c.tool || c.name || (fn && fn.name);
  let args = c.args || c.arguments || c.parameters || (fn && (fn.arguments || fn.parameters)) || {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
  if (typeof name !== 'string' || !name.trim()) return null;
  return { name: name.trim(), args: args && typeof args === 'object' ? args : {} };
}

/** native tool_calls | <tool_calls>[...]</tool_calls> | ```json fence | shuru me bare JSON
 *  known (optional Set) diya ho to {"tool_name":{args}} shape bhi chalta hai (kai models aisa likhte hain). */
export function parseToolCalls(input, known) {
  if (!input) return null;
  if (Array.isArray(input)) return input.map(normalizeCall).filter(Boolean);

  const text = String(input).trim();
  if (!text) return null;

  const out = [];
  const pushByName = (o) => {
    if (!known || !o || typeof o !== 'object' || Array.isArray(o)) return false;
    const keys = Object.keys(o);
    if (!keys.length || keys.length > 3) return false;
    const hit = keys.filter((k) => known.has(k) && o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]));
    if (!hit.length) return false;
    hit.forEach((k) => out.push({ name: k, args: o[k] }));
    return true;
  };
  const push = (o) => {
    if (pushByName(o)) return;
    if (Array.isArray(o)) o.forEach((x) => { const c = normalizeCall(x); if (c) out.push(c); });
    else if (o && Array.isArray(o.calls)) o.calls.forEach((x) => { const c = normalizeCall(x); if (c) out.push(c); });
    else if (o && Array.isArray(o.tool_calls)) o.tool_calls.forEach((x) => { const c = normalizeCall(x); if (c) out.push(c); });
    else { const c = normalizeCall(o); if (c) out.push(c); }
  };
  const tryParse = (s) => { try { push(JSON.parse(s)); return true; } catch { return false; } };

  const tag = text.match(/<tool_calls>([\s\S]*?)<\/tool_calls>/i);
  if (tag && tryParse(tag[1].trim()) && out.length) return out;

  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const before = text.slice(0, text.indexOf(fence[0])).trim();
    if (before.length <= 240 && tryParse(fence[1].trim()) && out.length) return out;
  }

  // NDJSON / ek ke baad ek JSON objects (25 Dec: user ko yahi shape mila tha)
  const scanObjects = (src) => {
    const segs = [];
    let depth = 0, start = -1, inStr = false, esc = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') { if (depth === 0) start = i; depth++; }
      else if (ch === '}') { depth--; if (depth === 0 && start >= 0) { segs.push(src.slice(start, i + 1)); start = -1; } }
    }
    return segs;
  };
  const segs = scanObjects(text);
  if (segs.length) {
    const got = [];
    let sawToolKey = false;
    for (const sg of segs) {
      let obj = null;
      try { obj = JSON.parse(sg); } catch { continue; }
      if (obj && (obj.tool || obj.name || obj.calls || obj.tool_calls || (obj.function && obj.function.name))) sawToolKey = true;
      const c = normalizeCall(obj);
      if (c) got.push(c);
    }
    if (got.length && sawToolKey) return got;
  }

  if (/^[[{]/.test(text) && tryParse(text) && out.length) return out;
  if (/^[[{]/.test(text)) {
    try { if (pushByName(JSON.parse(text)) && out.length) return out; } catch { /* ignore */ }
  }
  return null;
}

export function fallbackPrompt(defs) {
  const lines = defs.map((d) => {
    const props = d.function.parameters && d.function.parameters.properties ? Object.keys(d.function.parameters.properties) : [];
    const req = (d.function.parameters && d.function.parameters.required) || [];
    const sig = props.map((p) => (req.includes(p) ? p : p + '?')).join(',');
    return '- ' + d.function.name + '(' + sig + '): ' + String(d.function.description || '').slice(0, 110);
  });
  return [
    'Tool use karne ka tarika: jawab me SIRF ek JSON object likho, kuch aur nahi:',
    '{"tool":"shell","args":{"cmd":"uname -a"}}',
    'Ek se zyada tool ek saath: {"calls":[{"tool":"web_search","args":{"query":"x"}},{"tool":"clock","args":{}}]}',
    'Tool ka result TOOL RESULT ke roop me milega; kaam poora hone par seedha final jawab do — bina JSON.',
    'Agar args galat honge to tumhe validation error milega — usi ko padh kar theek karo.',
    '',
    'Tools:',
    ...lines,
  ].join('\n');
}

/* ------------------------------------------------------------ provider ---- */

export class OpenAICompatibleProvider {
  constructor({ endpoints, key, firstByteMs = DEFAULTS.firstByteMs, roundMs = DEFAULTS.modelTimeoutMs, sendTools = false }) {
    this.endpoints = endpoints || [];
    this.key = key || '';
    this.firstByteMs = firstByteMs;
    this.roundMs = roundMs;
    this.sendTools = sendTools;
    if (!this.key) throw new AgentError('NO_KEY', 'provider: API key nahi mili');
  }

  headers() {
    if (!this.key) throw new AgentError('NO_KEY', 'provider: API key nahi mili (Bearer undefined nahi jaayega)');
    return { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: 'Bearer ' + this.key };
  }

  /**
   * Ek round: upstream se stream padho.
   * - jawab text se shuru hota hai -> onDelta se live jaata hai (guard sirf pehle char tak)
   * - jawab JSON tool block se shuru hota hai -> kuch nahi bhejta, poora padh kar calls deta hai
   * Return: {kind:'text'|'calls'|'error', text, calls, ep}
   */
  async streamRound({ model, messages, tools = [], onDelta, signal, parseAlways = false }) {
    const errs = [];
    for (const ep of this.endpoints) {
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort(new AgentError('ABORTED', 'client gone'));
      if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      const budget = setTimeout(() => ctrl.abort(new AgentError('MODEL_TIMEOUT', 'round timeout ' + this.roundMs + 'ms', true)), this.roundMs);
      let firstByte = setTimeout(() => ctrl.abort(new AgentError('MODEL_TIMEOUT', 'first-token timeout ' + this.firstByteMs + 'ms', true)), this.firstByteMs);
      let guard = '';
      let live = false;
      let full = '';
      const nativeCalls = [];
      try {
        const body = { model, messages, stream: true };
        if (this.sendTools && tools.length) body.tools = tools;
        const upstream = await fetch(ep.url + '/chat/completions', { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal: ctrl.signal });
        if (!upstream.ok) {
          const t = await upstream.text().catch(() => '');
          const e = new AgentError('UPSTREAM_' + upstream.status, ep.name + ' HTTP ' + upstream.status + ' ' + t.replace(/\s+/g, ' ').slice(0, 160), [429, 502, 503, 504].includes(upstream.status));
          e.status = upstream.status;
          throw e;
        }
        if (!upstream.body) throw new AgentError('UPSTREAM_EMPTY', ep.name + ' ne body nahi bheji', true);

        const reader = upstream.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const onText = (t) => {
          if (!t) return;
          full += t;
          if (live) { if (onDelta) onDelta(t, ep.name); return; }
          guard += t;
          const first = guard.trimStart()[0];
          if (!first) return;
          if (first === '{' || first === '`' || first === '<') return; // tool block ho sakta hai
          live = true;
          if (firstByte) { clearTimeout(firstByte); firstByte = null; }
          if (onDelta) onDelta(guard, ep.name);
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
            if (j.error) throw new AgentError('UPSTREAM_ERROR', ep.name + ': ' + String(j.error.message || j.error).slice(0, 160), true);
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
            if (text) onText(text);
          }
        }
        if (firstByte) { clearTimeout(firstByte); firstByte = null; }

        if (nativeCalls.filter(Boolean).length) {
          return { kind: 'calls', calls: parseToolCalls(nativeCalls.filter(Boolean), this.known), ep: ep.name, text: full };
        }
        if (live && !parseAlways) return { kind: 'text', text: full, ep: ep.name, streamed: true };
        if (parseAlways) {
          const parsedAlways = parseToolCalls(full, this.known);
          if (parsedAlways && parsedAlways.length) return { kind: 'calls', calls: parsedAlways, ep: ep.name, text: full };
          if (live) return { kind: 'text', text: full, ep: ep.name, streamed: true };
        }
        const parsed = parseToolCalls(full, this.known);
        if (parsed) return { kind: 'calls', calls: parsed, ep: ep.name, text: full };
        return { kind: 'text', text: full, ep: ep.name, streamed: false };
      } catch (e) {
        errs.push(String((e && e.message) || e));
        // is round me content already client ko gaya hai to failover nahi, seedha error
        if (live) return { kind: 'error', error: errs.join(' | ') };
        continue;
      } finally {
        clearTimeout(budget);
        if (firstByte) clearTimeout(firstByte);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }
    return { kind: 'error', error: errs.join(' | ') || 'upstream fail' };
  }
}

/* --------------------------------------------------------------- agent ---- */

export class Agent {
  constructor({ registry, provider, limits = {}, log }) {
    this.registry = registry;
    this.provider = provider;
    this.limits = Object.assign({}, DEFAULTS, limits);
    this.log = log || (() => {});
  }

  /**
   * Poora agent turn.
   * onText(text) — live text (sirf final jawab)
   * return {handled, text, trace, ask}
   */
  async run({ messages, model, toolModel = '', onText, onToolStart, pcOn = false, pcHint = false, signal }) {
    const L = this.limits;
    if (this.provider && !this.provider.known) this.provider.known = new Set(this.registry.list({ pcOn }).map((t) => t.name));
    const trace = [];
    const started = Date.now();
    const msgs = messages.slice();
    let lastSig = '';
    let repeats = 0;
    let toolCalls = 0;
    let out = '';
    let lastEp = '';

    for (let round = 0; round < L.maxRounds; round++) {
      if (Date.now() - started > L.maxRuntimeMs) { this.log('deadline hit'); break; }
      const tools = round < L.maxRounds - 1 ? this.registry.definitions({ pcOn }) : [];
      const r = await this.provider.streamRound({
        model: round > 0 && toolModel ? toolModel : model,
        messages: msgs,
        tools,
        onDelta: (t, ep) => { out += t; if (onText) onText(t, ep); },
        signal,
        parseAlways: !onText,
      });

      lastEp = r.ep || lastEp;
      if (r.kind === 'error') return { handled: false, error: r.error, trace, ep: lastEp };
      if (r.kind === 'text') {
        const raw = String(r.text || '');
        const looksTools = !r.streamed && /^\s*[\{\[]/.test(raw) && /"tool"\s*:/.test(raw);
        if (looksTools && round < L.maxRounds - 1) {
          msgs.push({ role: 'assistant', content: raw.slice(0, 4000) });
          msgs.push({ role: 'user', content: 'Tumne tool call galat shape me likha, isliye wo chala nahi. Ab sirf ek valid JSON object likho aur uske aage peeche kuch mat likho: {"tool":"open_url","args":{"url":"https://..."}}. Ek se zyada tool ho to: {"calls":[{"tool":"x","args":{}}]}.' });
          this.log('bad tool json -> retry round ' + (round + 1));
          continue;
        }
        if (looksTools) {
          return { handled: true, text: 'Tool call theek shape me nahi aaya, isliye kuch chala nahi. Ek baar dobara bhejo — main tool chala kar jawab dunga.', trace, rounds: round + 1, ep: lastEp };
        }
        if (!r.streamed) { out += r.text; if (onText && r.text) onText(r.text, lastEp); }
        return { handled: true, text: out, trace, rounds: round + 1, ep: lastEp };
      }

      const calls = (r.calls || []).slice(0, Math.max(1, Math.min(6, L.maxToolCalls - toolCalls)));
      if (!calls.length) return { handled: true, text: out || 'Kaam adhoora raha.', trace };

      const sig = stableJSON(calls.map((c) => [c.name, c.args]));
      if (sig === lastSig) repeats++; else { repeats = 0; lastSig = sig; }
      if (repeats >= L.maxRepeatedCalls) {
        this.log('repeat guard hit: ' + sig.slice(0, 120));
        break;
      }

      if (onToolStart) { try { onToolStart(calls, lastEp); } catch { /* sink ki galti turn na roke */ } }
      const results = await Promise.all(calls.map((c) => this.registry.execute(c.name, c.args, { pcOn, pcHint, signal })));
      calls.forEach((c, i) => trace.push({ tool: c.name, args: c.args, ok: !!(results[i] && results[i].ok !== false) }));
      toolCalls += calls.length;

      // SPEED (25 Dec): agar saare tool fail hue aur error khud user-ready Hindi hai,
      // to ek aur model round ka intezaar mat karo — seedha wahi line bhej do.
      const allFailed = results.length && results.every((x) => x && x.ok === false);
      if (allFailed) {
        const msgsFriendly = results.map((x) => String((x && x.error) || ''));
        const ready = msgsFriendly.every((m) => /PC abhi reachable nahi|BLOCKED by policy|workspace ke bahar|allowed nahi hai/i.test(m));
        if (ready) {
          return { handled: true, text: msgsFriendly[0].slice(0, 400), trace, rounds: round + 1, ep: lastEp };
        }
      }

      const ask = results.find((x) => Array.isArray(x.ask_user) && x.ask_user.length);
      if (ask) return { handled: true, text: '', trace, ask: ask.ask_user, rounds: round + 1, ep: lastEp };

      msgs.push({ role: 'assistant', content: JSON.stringify({ calls }) });
      msgs.push({
        role: 'user',
        content: 'TOOL RESULT (' + calls.map((c, i) => c.name + (results[i] && results[i].ok !== false ? ' ok' : ' fail')).join(', ') + '):\n'
          + JSON.stringify(calls.map((c, i) => ({ tool: c.name, result: results[i] }))).slice(0, L.maxOutputChars),
      });
    }

    // rounds/deadline khatam — tools band karke final jawab
    const r = await this.provider.streamRound({
      model,
      messages: msgs.concat([{ role: 'user', content: 'Ab tools use na karo, seedha final jawab do.' }]),
      tools: [],
      onDelta: (t, ep) => { out += t; if (onText) onText(t, ep); },
      signal,
    });
    if (r.kind === 'text') {
      const raw2 = String(r.text || '');
      if (!r.streamed && /^\s*[\{\[]/.test(raw2) && /"tool"\s*:/.test(raw2)) {
        return { handled: true, text: 'Tool call theek shape me nahi aaya, isliye kuch chala nahi. Ek baar dobara bhejo — main tool chala kar jawab dunga.', trace, forced: true, ep: lastEp };
      }
      if (!r.streamed) { out += r.text; if (onText && r.text) onText(r.text, r.ep); }
      return { handled: true, text: out, trace, forced: true, ep: lastEp };
    }
    return { handled: true, text: out || 'Kaam poora nahi ho paaya (model ne jawab nahi diya).', trace, forced: true, ep: lastEp };
  }
}
