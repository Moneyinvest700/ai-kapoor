/**
 * pc-agent.mjs — /ak ka computer-use loop (25 Dec 2026).
 *
 * Perception -> decision -> action -> verify:
 *   1. PC bridge se screenshot lo
 *   2. vision model (gateway ka koi bhi vision model) ek hi action chune, sirf JSON me
 *   3. wahi action bridge par chalao
 *   4. naya screenshot lo aur agla step
 *   5. model "done" bole ya step limit khatam ho to ruko
 *
 * Action schema aur loop ka idea OpenSkydive se hai (Apache-2.0,
 * https://github.com/wr-web/openskydive) — code yahan apna likha hua hai.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pcBridge, pcShotBase64 } from './agent-tools.mjs';

const GW = process.env.PC_AGENT_GW || 'http://127.0.0.1:8797/v1/chat/completions';
const KEY_FILE = process.env.PC_AGENT_KEY_FILE || '/opt/venice-gateway/api_key.txt';
const VISION = process.env.PC_AGENT_VISION || 'qwen3-vl-235b-a22b';
/* 25 Dec: Gemini Flash = 1.8-2.3s/step (qwen3-vl 14-33s tha). Key mile to Gemini, warna gateway. */
const GEMINI_KEY_FILE = process.env.PC_AGENT_GEMINI_KEY || '/opt/venice-gateway/gemini_key.txt';
const GEMINI_MODEL = process.env.PC_AGENT_GEMINI_MODEL || 'gemini-3.5-flash-lite';
const SHOT_DIR = process.env.PC_AGENT_SHOTS || '/opt/venice-chat/public/shots';

function gwKey() {
  try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; }
}

const SYSTEM = `Tum Ai Kapoor ke computer-use loop ho. User ka PC Windows hai. Har turn me tumhe screen ka screenshot milta hai aur tumhe EK action chunna hai jo user ke goal ke sabse kareeb le jaye.

Sirf JSON do, koi extra text nahi:
{"thought":"ek line me soch","action":{"type":"open","target":"https://www.youtube.com"}}

Action types (ek hi baar me ek):
- {"type":"open","target":"<app ya URL>"}   — app/site kholna (jaise notepad, https://www.youtube.com)
- {"type":"type","text":"<jo likhna hai>"}  — jo window focused hai usme type
- {"type":"key","keys":"<enter|tab|ctrl+l|esc|f5|win>"} — ek key ya combo
- {"type":"click","x":<num>,"y":<num>}      — screen par click
- {"type":"wait","ms":<num>}                — intezaar
- {"type":"done","summary":"<kya hua>"}     — kaam pura ho gaya (screen se confirm karke)
- {"type":"fail","reason":"<kyun nahi hua>"} — sach me nahi ho sakta

Niyam:
- Har action ke baad naya screenshot milega; pehle verify karo ki pichhla action hua, phir agla chuno.
- Seedha kaam karo: app/site kholne ke liye open, likhne ke liye type. Click sirf tab jab open/type se kaam na bane.
- Jab screen par goal pura dikh raha ho (app khula hai / text likha hai) to turant {"type":"done","summary":"..."} do, aur steps mat barbaad karo.
- Agar kaam pehle hi ho chuka dikh raha hai (jaise Notepad khula hai aur text likha hai) to seedha done bolo.
- Delete/format/payment/shutdown kabhi mat chuno.`;

function safeJson(text) {
  // 25 Dec: model "x":229,971 jaisa comma-number deta hai -> valid JSON banao
  let s = String(text || '').trim().replace(/(\d),(\d)/g, '$1.$2');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fence ? fence[1] : s;
  // 1) poora JSON
  try { const j = JSON.parse(raw); if (j && (j.action || j.thought)) return j; } catch { /* aage try */ }
  // 2) pehla { se aakhri } tak
  const i = raw.indexOf('{');
  const j2 = raw.lastIndexOf('}');
  if (i >= 0 && j2 > i) { try { const j = JSON.parse(raw.slice(i, j2 + 1)); if (j && j.action) return j; } catch { /* aage */ } }
  // 3) "action": { ... } ko alag nikaalo (model prose me lipat deta hai)
  const m = raw.match(/["']action["']\s*:\s*(\{[\s\S]*?\})\s*[,}]?/);
  if (m) {
    let frag = m[1];
    for (let k = frag.length; k > 2; k--) {
      if (frag[k - 1] !== '}') continue;
      try { const a = JSON.parse(frag.slice(0, k)); if (a && a.type) return { thought: '', action: a }; } catch { /* chhota karo */ }
    }
  }
  return null;
}

function geminiKey() {
  try { return fs.readFileSync(GEMINI_KEY_FILE, 'utf8').trim(); } catch { return ''; }
}

async function decideGemini(instruction, shot, trace) {
  const key = geminiKey();
  if (!key) throw new Error('gemini key nahi mili');
  const hist = trace.length
    ? '\n\nAb tak ke steps:\n' + trace.map((t, i) => (i + 1) + '. ' + t.action + ' -> ' + t.result).join('\n')
    : '';
  const body = {
    contents: [{
      parts: [
        { text: SYSTEM + '\n\nUser ka goal: ' + instruction + hist + '\n\nAb screen dekh kar agla EK action JSON me do.' },
        { inline_data: { mime_type: shot.mime, data: shot.b64 } },
      ],
    }],
    systemInstruction: { parts: [{ text: 'Tum computer-use agent ho. Sirf JSON.' }] },
    generationConfig: { maxOutputTokens: 500, temperature: 0.1 },
  };
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent?key=' + key, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(25000),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error('gemini HTTP ' + r.status + ': ' + txt.slice(0, 160));
  let data;
  try { data = JSON.parse(txt); } catch { throw new Error('gemini jawab JSON nahi'); }
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const content = parts.map((x) => x.text || '').join('');
  const parsed = safeJson(content);
  if (!parsed || !parsed.action) throw new Error('gemini se action samajh nahi aaya: ' + String(content).slice(0, 160));
  return parsed;
}

async function decide(instruction, shot, trace) {
  if (geminiKey()) return await decideGemini(instruction, shot, trace);
  const key = gwKey();
  if (!key) throw new Error('gateway key nahi mili (' + KEY_FILE + ')');
  const hist = trace.length
    ? '\n\nAb tak ke steps:\n' + trace.map((t, i) => (i + 1) + '. ' + t.action + ' -> ' + t.result).join('\n')
    : '';
  const body = {
    model: VISION,
    stream: false,
    max_tokens: 900,
    messages: [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'User ka goal: ' + instruction + hist + '\n\nAb screen dekh kar agla EK action JSON me do.' },
          { type: 'image_url', image_url: { url: 'data:' + shot.mime + ';base64,' + shot.b64 } },
        ],
      },
    ],
  };
  const r = await fetch(GW, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error('vision model HTTP ' + r.status + ': ' + txt.slice(0, 200));
  let data;
  try { data = JSON.parse(txt); } catch { throw new Error('vision model ka jawab JSON nahi: ' + txt.slice(0, 160)); }
  const content = (((data.choices || [])[0] || {}).message || {}).content || '';
  const parsed = safeJson(content);
  if (!parsed || !parsed.action) throw new Error('model se action samajh nahi aaya: ' + String(content).slice(0, 160));
  return parsed;
}

async function act(action) {
  const a = action || {};
  switch (String(a.type || '')) {
    case 'open': {
      const target = String(a.target || '').trim();
      if (!target) return 'target khaali';
      const r = await pcBridge('pc_exec', { lang: 'ps1', script: 'Start-Process "' + target.replace(/"/g, '') + '"' });
      return r && r.ok ? 'khul gaya' : 'fail: ' + String((r && r.error) || '').slice(0, 120);
    }
    case 'type': {
      const r = await pcBridge('pc_input', { op: 'type', text: String(a.text || '') });
      return r && r.ok ? 'type ho gaya' : 'fail: ' + String((r && r.error) || '').slice(0, 120);
    }
    case 'key': {
      const r = await pcBridge('pc_input', { op: 'key', keys: String(a.keys || '') });
      return r && r.ok ? 'key dabayi' : 'fail: ' + String((r && r.error) || '').slice(0, 120);
    }
    case 'click': {
      const r = await pcBridge('pc_input', { op: 'click', x: Number(a.x) || 0, y: Number(a.y) || 0 });
      return r && r.ok ? 'click hua' : 'fail: ' + String((r && r.error) || '').slice(0, 120);
    }
    case 'wait': {
      const ms = Math.min(5000, Math.max(200, Number(a.ms) || 800));
      await new Promise((z) => setTimeout(z, ms));
      return 'ruka ' + ms + 'ms';
    }
    default:
      return 'unknown action: ' + String(a.type || '');
  }
}

function saveShot(shot) {
  try {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const name = 'agent-' + Date.now() + '.png';
    fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(shot.b64, 'base64'));
    return '/ak/shots/' + name;
  } catch { return ''; }
}

export async function pcAgent({ instruction, maxSteps = 6 } = {}) {
  const t0 = Date.now();
  const trace = [];
  const goal = String(instruction || '').trim();
  if (!goal) return { ok: false, error: 'instruction khaali hai', trace };
  const steps = Math.min(10, Math.max(1, Number(maxSteps) || 6));
  let shot = null;
  const goalWantsOpen = /(kholo|khol\s*do|open|launch|chalao|चलाओ|खोलो)/i.test(goal);
  const goalWantsType = /(likho|likh\s*do|type|लिखो|likha)/i.test(goal);
  let didOpen = false;
  let didType = false;
  for (let i = 0; i < steps; i++) {
    shot = await pcShotBase64();
    if (!shot) return { ok: false, error: 'PC ka screenshot nahi mila (bridge band ya screen off)', trace, ms: Date.now() - t0 };
    let decision;
    try {
      decision = await decide(goal, shot, trace);
    } catch (e) {
      // ek baar sakht reminder ke saath retry (model prose likh deta hai)
      try {
        decision = await decide(goal + '\n\nSIRF JSON do: {"thought":"...","action":{"type":"..."}} — koi prose nahi.', shot, trace);
      } catch (e2) {
        return { ok: false, error: String((e2 && e2.message) || e2), trace, ms: Date.now() - t0 };
      }
    }
    const a = decision.action || {};
    if (a.type === 'done') {
      return { ok: true, summary: String(a.summary || 'kaam pura'), thought: decision.thought || '', trace, steps: trace.length, ms: Date.now() - t0, shot: saveShot(shot) };
    }
    if (a.type === 'fail') {
      return { ok: false, error: String(a.reason || 'model ne kaha nahi ho sakta'), thought: decision.thought || '', trace, ms: Date.now() - t0, shot: saveShot(shot) };
    }
    const t1 = Date.now();
    const result = await act(a);
    if (a.type === 'open' && result === 'khul gaya') didOpen = true;
    if (a.type === 'type' && result === 'type ho gaya') didType = true;
    trace.push({ n: i + 1, action: a.type + (a.target ? ' ' + a.target : a.text ? ' "' + String(a.text).slice(0, 40) + '"' : a.keys ? ' ' + a.keys : ''), result, ms: Date.now() - t1, thought: decision.thought || '' });
    // 25 Dec: goal ke saare kaam ho gaye to khud ruk jao (model ke "done" ka intezaar nahi)
    const openOk = !goalWantsOpen || didOpen;
    const typeOk = !goalWantsType || didType;
    if (result !== 'fail' && openOk && typeOk) {
      return { ok: true, summary: 'Kaam ho gaya (' + trace.length + ' step)', trace, steps: trace.length, ms: Date.now() - t0, shot: saveShot(shot), auto: true };
    }
  }
  return { ok: false, error: 'step limit (' + steps + ') khatam, kaam pura nahi hua', trace, ms: Date.now() - t0, shot: shot ? saveShot(shot) : '' };
}
