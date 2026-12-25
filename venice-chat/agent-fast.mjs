/**
 * agent-fast.mjs — roz ke PC commands ka direct rasta (25 Dec).
 * Model round bilkul nahi: text match -> PC bridge call -> Hindi confirmation.
 * Jo match na ho wo null deta hai aur normal agent loop chalta hai.
 * Delete / pay / send / shutdown / format: yahan kabhi match nahi hote.
 */

const DANGER = /(delete|remove|rm\s|del\s|format|shutdown|restart|reboot|pay|payment|transfer|send\s|bhej|wipe|uninstall|registry|reg\s+add|reg\s+delete|password|otp)/i;

const SITES = {
  youtube: 'https://www.youtube.com', yt: 'https://www.youtube.com', 'यूट्यूब': 'https://www.youtube.com',
  google: 'https://www.google.com', 'गूगल': 'https://www.google.com',
  gmail: 'https://mail.google.com', 'जीमेल': 'https://mail.google.com',
  whatsapp: 'https://web.whatsapp.com', 'व्हाट्सएप': 'https://web.whatsapp.com',
  instagram: 'https://www.instagram.com', 'इंस्टाग्राम': 'https://www.instagram.com',
  facebook: 'https://www.facebook.com', 'फेसबुक': 'https://www.facebook.com',
  twitter: 'https://x.com', 'ट्विटर': 'https://x.com',
  github: 'https://github.com', 'गिटहब': 'https://github.com',
  chatgpt: 'https://chat.openai.com', 'चैटजीपीटी': 'https://chat.openai.com',
  venice: 'https://venice.ai', 'वेनिस': 'https://venice.ai',
  netflix: 'https://www.netflix.com', 'नेटफ्लिक्स': 'https://www.netflix.com',
  spotify: 'https://open.spotify.com', 'स्पॉटिफाई': 'https://open.spotify.com',
  linkedin: 'https://www.linkedin.com', 'लिंक्डइन': 'https://www.linkedin.com',
  telegram: 'https://web.telegram.org', 'टेलीग्राम': 'https://web.telegram.org',
  amazon: 'https://www.amazon.in', 'अमेज़न': 'https://www.amazon.in',
  flipkart: 'https://www.flipkart.com', 'फ्लिपकार्ट': 'https://www.flipkart.com',
  hotstar: 'https://www.hotstar.com', maps: 'https://maps.google.com',
  drive: 'https://drive.google.com', 'गूगल ड्राइव': 'https://drive.google.com',
  stackoverflow: 'https://stackoverflow.com',
};

const APPS = {
  notepad: 'notepad', 'note pad': 'notepad', 'notepad++': 'notepad++', 'नोटपैड': 'notepad', calculator: 'calc', calc: 'calc', 'कैलकुलेटर': 'calc',
  paint: 'mspaint', 'पेंट': 'mspaint', cmd: 'cmd', 'सीएमडी': 'cmd', terminal: 'wt',
  powershell: 'powershell', explorer: 'explorer', files: 'explorer', 'file explorer': 'explorer',
  settings: 'ms-settings:', 'सेटिंग्स': 'ms-settings:', taskmanager: 'taskmgr', 'task manager': 'taskmgr',
  'vs code': 'code', vscode: 'code', code: 'code', chrome: 'chrome', 'क्रोम': 'chrome',
  brave: 'brave', edge: 'msedge', firefox: 'firefox', word: 'winword', excel: 'excel',
  powerpoint: 'powerpnt', ppt: 'powerpnt', vlc: 'vlc', 'कैलकुलेटर ऐप': 'calc',
};

const NAMES = {
  youtube: 'YouTube', yt: 'YouTube', google: 'Google', gmail: 'Gmail', whatsapp: 'WhatsApp',
  instagram: 'Instagram', facebook: 'Facebook', twitter: 'Twitter', github: 'GitHub', chatgpt: 'ChatGPT',
  venice: 'Venice', netflix: 'Netflix', spotify: 'Spotify', linkedin: 'LinkedIn', telegram: 'Telegram',
  amazon: 'Amazon', flipkart: 'Flipkart', hotstar: 'Hotstar', maps: 'Google Maps', drive: 'Google Drive',
  stackoverflow: 'Stack Overflow', notepad: 'Notepad', calculator: 'Calculator', calc: 'Calculator',
  paint: 'Paint', cmd: 'Command Prompt', terminal: 'Terminal', powershell: 'PowerShell',
  explorer: 'File Explorer', files: 'File Explorer', settings: 'Settings', taskmanager: 'Task Manager',
  'task manager': 'Task Manager', 'vs code': 'VS Code', vscode: 'VS Code', code: 'VS Code',
  chrome: 'Chrome', brave: 'Brave', edge: 'Edge', firefox: 'Firefox', word: 'Word', excel: 'Excel',
  powerpoint: 'PowerPoint', ppt: 'PowerPoint', vlc: 'VLC',
};

function disp(k) {
  if (NAMES[k]) return NAMES[k];
  const s = String(k || '');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

const OPEN_WORDS = /(kholo|khol\s*do|khol|खोलो|खोल\s*दो|open|launch|start|chalao|चलाओ|chala\s*do)/i;
const PLAY_WORDS = /(play|chalao|चलाओ|bajao|बजाओ|baja\s*do|sunao|सुनाओ)/i;
const CLOSE_WORDS = /(close|band\s*karo|band\s*kar\s*do|बंद\s*करो|बंद\s*कर\s*दो)/i;
const SCREEN_WORDS = /(screen|स्क्रीन|screenshot|स्क्रीनशॉट)/i;
const LOOK_WORDS = /(dekho|dikhao|देखो|दिखाओ|kya\s+hai|क्या\s+है|what'?s?\s+on|batao|बताओ)/i;
const TYPE_WORDS = /(type\s+karo|likho|लिखो|type\s+kar\s+do)/i;
const KEY_WORDS = /(enter|tab|escape|esc|space|backspace|ctrl|alt|f5|f11)\s*(dabao|press|दबाओ|maar|मारो)/i;
const VOLUME_WORDS = /(volume|आवाज़|awaz|mute|unmute)/i;
const LOCK_WORDS = /(lock|लॉक)/i;

function clean(s) {
  return String(s || '').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, ' ');
}

function findKey(text, dict) {
  const t = text.toLowerCase();
  const tn = t.replace(/\s+/g, '');
  const keys = Object.keys(dict).sort((a, b) => b.length - a.length);
  for (const k of keys) if (t.indexOf(k) >= 0) return k;
  for (const k of keys) { const kn = k.replace(/\s+/g, ''); if (kn && tn.indexOf(kn) >= 0) return k; }
  return '';
}


/* 25 Dec: "command chalao" — terminal kholna kaafi nahi, command ASLI me chalna chahiye */
const CMDS = /(ipconfig|whoami|hostname|systeminfo|tasklist|netstat|ping|tracert|nslookup|echo|dir\b|where\b|ver\b|get-|git\s|node\s|npm\s|python\s|py\s|curl|wget|tree\b|copy\b|mkdir|cls\b|wmic|schtasks|sfc|chkdsk|wsl\b|powershell|cmd\s*\/c|get-process|get-service|get-childitem)/i;

function stripTail(x) {
  // command ke baad Hindi/English filler ("chalao", "aur output do", "batao"...) hatao
  const BOUND_EN = /\s+(?:aur|chalao|chala\s*do|chala\s*de|chala\s*ke|chala\s*kar|chalado|batao|do|output|command|karke|dikhao|run\s*karo|run\s*do|execute)\b/i;
  const BOUND_HI = /\s*(?:और|चलाओ|चला\s*दो|चला\s*दे|चलाकर|चला\s*के|बताओ|दो|आउटपुट|कमांड|दिखाओ)/;
  let out = String(x || '').trim();
  out = out.split(BOUND_EN)[0].split(BOUND_HI)[0];
  out = out.replace(/[\s,.:;]+$/, '').replace(/[.।!?]+$/, '').trim();
  return out;
}

function cmdExtract(text) {
  const tick = text.match(/`([^`]{1,300})`/) || text.match(/"([^"]{1,300})"/) || text.match(/'([^']{1,300})'/);
  if (tick) return clean(tick[1]);
  const m = CMDS.exec(text);
  if (!m) return '';
  const head = text.slice(0, m.index);
  // command se pehle "command chalao:" jaisa filler ho to bhi theek
  const rawTail = text.slice(m.index);
  let cmd = stripTail(rawTail);
  if (/^hostname$/i.test(cmd) && /\b(user|username|user\s*name|कौन)\b/i.test(rawTail)) cmd = 'hostname; whoami';
  return clean(cmd);
}

/** @returns {{name:string,args:object,label:string,why:string}|null} */
export function fastIntent(raw) {
  const text = clean(raw);
  if (!text || text.length > 200) return null;
  if (DANGER.test(text)) return null;          // khatarnak cheezein model ke paas jayengi (wahan bhi block hai)

  // 0) App kholo + usme type karo ("Notepad kholo aur likho: X")
  const tmC = text.match(/(?:type\s+karo|type\s*kar\s*do|likho|likh\s*do|लिखो|टाइप\s*करो)[:\s]+(.+)/i);
  if (tmC && (OPEN_WORDS.test(text) || findKey(text, APPS))) {
    const appC = findKey(text, APPS);
    if (appC) {
      const typed = clean(tmC[1]);
      if (typed && typed.length <= 400) {
        return {
          name: 'pc_steps',
          steps: [
            { name: 'pc_open', args: { target: APPS[appC] }, wait: 1500 },
            { name: 'pc_type', args: { text: typed }, wait: 500 },
            { name: 'pc_look', args: { mode: 'windows' } },
          ],
          label: disp(appC) + ' khol kar type kar raha hoon',
          done: disp(appC) + ' khul gaya aur "' + typed.slice(0, 60) + '" type ho gaya',
          why: 'open-type:' + appC,
        };
      }
    }
  }

  // 0b) Command chalao — PC par asli command (terminal sirf kholna nahi)
  const cmdTxt = cmdExtract(text);
  if (cmdTxt && cmdTxt.length >= 2 && cmdTxt.length <= 200) {
    return { name: 'pc_run', args: { cmd: cmdTxt }, label: 'PC par command chala raha hoon', done: 'Command chal gaya', why: 'cmd-run' };
  }


  // 1) YouTube par gaana (ya sirf "song chalao" — matlab music hi hai)
  const yt = /(youtube|यूट्यूब|yt)/i.test(text);
  const songWord = /(song|gaana|gana|गाना|गीत|music|संगीत)/i.test(text);
  if ((yt || songWord) && PLAY_WORDS.test(text)) {
    const song = clean(text
      .replace(/youtube|यूट्यूब|yt/ig, ' ')
      .replace(/play|chalao|चलाओ|bajao|बजाओ|baja\s*do|sunao|सुनाओ/ig, ' ')
      .replace(/\b(par|pe|on|open|and|the|my|pc|please|jaldi|fast|turant|तुरंत|जल्दी|karo|kar\s*do|for|me|to|song|gaana|गाना|music|संगीत)\b/ig, ' ')
      .replace(/[,.!?]/g, ' '));
    const q = song || 'trending songs';
    // pehla video nikaal kar seedha autoplay — search page par rukna nahi (Invoke-WebRequest is PC par timeout khaata hai, curl.exe chalta hai)
    const ps = [
      "$q='" + q.replace(/'/g, "''") + "'",
      "$u='https://www.youtube.com/results?search_query='+[uri]::EscapeDataString($q)+'&hl=en'",
      "$c = & curl.exe -sL --max-time 25 -A 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0' $u 2>&1 | Out-String",
      "$m=[regex]::Match($c,'\"videoRenderer\":\\{\"videoId\":\"([\\w-]{11})\".*?\"title\":\\{\"runs\":\\[\\{\"text\":\"(.*?)\"')",
      "if($m.Success){$id=$m.Groups[1].Value; $ti=$m.Groups[2].Value; Start-Process ('https://www.youtube.com/watch?v='+$id+'&autoplay=1'); Start-Sleep -Milliseconds 2500; $t=(Get-Process chrome,msedge,brave,firefox -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowTitle} | Select-Object -First 1).MainWindowTitle; 'PLAYING '+$id+' | '+$ti+' | '+$t} else {Start-Process $u; 'SEARCH_ONLY'}",
    ].join('; ');
    return {
      name: 'pc_call',
      args: { tool: 'pc_exec', args: { lang: 'ps1', script: ps } },
      label: 'YouTube par ' + q + ' chala raha hoon',
      done: 'YouTube par ' + q + ' chal gaya',
      why: 'youtube-play',
    };
  }

  // 1b) Window band karo — naam se, PID se kabhi nahi
  if (CLOSE_WORDS.test(text)) {
    const ck = findKey(text, SITES) || findKey(text, APPS);
    if (ck) {
      const title = disp(ck);
      return {
        name: 'pc_call',
        args: { tool: 'pc_window', args: { op: 'close', title } },
        label: title + ' ki window band kar raha hoon',
        done: title + ' ki window band kar di',
        why: 'close:' + ck,
      };
    }
  }

  // 1c) Sab windows band karo (+ refresh) — "sab kuch band karke refresh karo"
  const ALLW = /(sab|saari|saare|sari|सब|सारे|सारी)/i;
  const CLOSEW = /(band|close|बंद|बन्द|क्लोज|क्लोज़)/i;
  if ((ALLW.test(text) && CLOSEW.test(text)) || /\b(close|band)\s*(all|sab)\b/i.test(text)) {
    return { name: 'pc_steps', steps: [], label: 'Sab windows band kar raha hoon', done: 'Sab windows band kar diye', why: 'close-all' };
  }

  // 2) Screen dekho / screenshot
  if (SCREEN_WORDS.test(text) && (LOOK_WORDS.test(text) || /screenshot|likha|padho|text/i.test(text))) {
    // default: window list (1.4s). OCR (5-7s) sirf jab text padhna maanga ho.
    const wantText = /(text|likha|likha\s*hai|padho|padh\s*kar|kya\s*likha)/i.test(text);
    return { name: 'pc_look', args: { mode: wantText ? 'text' : 'windows' }, label: 'Screen dekh raha hoon', done: 'Screen dekh liya', why: 'screen-look' };
  }

  // 3) Volume
  if (VOLUME_WORDS.test(text)) {
    const up = /(badhao|badha|up|tez|तेज़|बढ़ा)/i.test(text);
    const down = /(kam|down|dheere|धीमे|घटा)/i.test(text);
    const mute = /(mute|band\s*karo|बंद)/i.test(text);
    const key = mute ? 173 : up ? 175 : down ? 174 : 175;
    return {
      name: 'pc_call',
      args: { tool: 'pc_exec', args: { lang: 'ps1', script: '(New-Object -ComObject WScript.Shell).SendKeys([char]' + key + ')' } },
      label: mute ? 'Volume mute kar raha hoon' : up ? 'Volume badha raha hoon' : 'Volume kam kar raha hoon',
      done: mute ? 'Volume mute kar diya' : up ? 'Volume badha diya' : 'Volume kam kar diya',
      why: 'volume',
    };
  }

  // 4) Lock
  if (LOCK_WORDS.test(text) && text.length < 40) {
    return {
      name: 'pc_call',
      args: { tool: 'pc_exec', args: { lang: 'ps1', script: 'rundll32.exe user32.dll,LockWorkStation' } },
      label: 'PC lock kar raha hoon',
      done: 'PC lock ho gaya',
      why: 'lock',
    };
  }

  // 5) Key dabao
  const km = text.match(/(enter|tab|escape|esc|space|backspace|f5|f11)\s*(?:dabao|press|दबाओ|maar|मारो)/i);
  if (km) {
    const k = km[1].toLowerCase() === 'esc' ? 'escape' : km[1].toLowerCase();
    return { name: 'pc_key', args: { key: k }, label: k + ' dabaya', done: k + ' dabaya', why: 'key' };
  }

  // 6) Type karo
  const tm = text.match(/(?:type\s+karo|likho|लिखो|type\s+kar\s+do)[:\s]+(.+)/i);
  if (tm) return { name: 'pc_type', args: { text: clean(tm[1]) }, label: 'Type kar raha hoon', done: 'Type kar diya', why: 'type' };

  // 7) Open kholo (site ya app)
  if (OPEN_WORDS.test(text)) {
    const siteKey = findKey(text, SITES);
    if (siteKey) {
      return { name: 'pc_open', args: { target: SITES[siteKey] }, label: disp(siteKey) + ' khol raha hoon', done: disp(siteKey) + ' khul gaya', why: 'site:' + siteKey };
    }
    const appKey = findKey(text, APPS);
    if (appKey) {
      return {
        name: 'pc_open',
        args: { target: APPS[appKey] },
        label: disp(appKey) + ' khol raha hoon',
        done: disp(appKey) + ' khul gaya',
        why: 'app:' + appKey,
      };
    }
    const urlm = text.match(/https?:\/\/[^\s]+/i);
    if (urlm) return { name: 'pc_open', args: { target: urlm[0] }, label: 'Link khol raha hoon', done: 'Link khul gaya', why: 'url' };
  }

  return null;
}

/** Router ka short description (system prompt ke liye) */
export const FAST_HINT = 'PC ke simple command (open/kholo, play/bajao, screen dekho, type, key, volume, lock) seedha fast path se chalte hain.';
