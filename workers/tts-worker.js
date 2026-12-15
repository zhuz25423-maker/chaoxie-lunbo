export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, {status: 200, headers: cors});
    const j = (obj, status=200) => Response.json(obj, {status, headers: cors});

    if (request.method === 'GET' && url.pathname === '/voices') {
      return j({voices: FISH_VOICES});
    }

    if (request.method === 'POST' && url.pathname === '/tts') {
      let b;
      try { b = await request.json(); } catch { return j({error: 'invalid json'}, 400); }
      const text = b && b.text;
      if (typeof text !== 'string' || !text.trim()) return j({error: 'text required'}, 400);
      if (text.length > 800) return j({error: 'text too long (max 800 chars)'}, 400);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (rateLimited(ip)) return j({error: 'too many requests, slow down'}, 429);
      const voice = FISH_VOICES.some(v => v.id === (b.voice || '').trim()) ? b.voice.trim() : FISH_DEFAULT_VOICE;

      // Sentence cache: same voice+text never regenerates (saves Fish credits).
      // CACHE_VERSION v2 (2026-12-14): invalidates all pre-Fish cache entries,
      // so sentences cached under Google voice before the Fish switch regenerate
      // via Fish instead of playing mixed voices (one real, one robotic).
      const CACHE_VERSION = 'v2';
      const hash = await sha256Hex(CACHE_VERSION + '|' + FISH_MODEL + '|' + voice + '|' + text);
      const fishKey = 'https://chaoxie-tts.internal/cache/fish/' + hash;
      const googleKey = 'https://chaoxie-tts.internal/cache/google/' + hash;
      const cache = caches.default;
      const serveHit = async (key) => {
        try {
          const hit = await cache.match(key);
          if (!hit) return null;
          const h = new Headers(hit.headers);
          h.set('X-Cache', 'HIT');
          return new Response(hit.body, {headers: h});
        } catch (e) { return null; }
      };
      const cachedFish = await serveHit(fishKey);
      if (cachedFish) return cachedFish;

      // Fish Audio (s3-pro-free) is primary; Google then Edge are fallbacks.
      // Edge TTS cannot complete its WebSocket handshake from a Worker
      // (no custom Origin/Cookie headers possible), so it is last resort.
      // Fish gets one retry (1s pause) before falling back: a single transient
      // Fish failure must not downgrade the sentence to robotic Google voice.
      let audio = null, channel = null, cacheKey = null;
      if (env.FISH_API_KEY) {
        for (let attempt = 0; attempt < 2 && !audio; attempt++) {
          try {
            const a = await fishTTS(text, voice, env.FISH_API_KEY);
            if (a && a.byteLength >= 100) { audio = a; channel = 'fish'; cacheKey = fishKey; }
          } catch (e) { audio = null; }
          if (!audio && attempt === 0) await new Promise(r => setTimeout(r, 1000));
        }
      }
      if (!audio || audio.byteLength < 100) {
        const cachedGoogle = await serveHit(googleKey);
        if (cachedGoogle) return cachedGoogle;
        try { audio = await googleTTS(text); if (audio && audio.byteLength >= 100) { channel = 'google'; cacheKey = googleKey; } } catch (e) { audio = null; }
      }
      if (!audio || audio.byteLength < 100) {
        try { audio = await edgeTTS(text, 'zh-CN-XiaoxiaoNeural'); if (audio && audio.byteLength >= 100) channel = 'edge'; } catch (e) { audio = null; }
      }
      if (!audio || audio.byteLength < 100) return j({error: 'tts failed'}, 502);
      const resp = new Response(audio, {headers: {...cors, 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=86400', 'X-TTS-Channel': channel, 'X-Cache': 'MISS'}});
      if (cacheKey) { try { await cache.put(cacheKey, resp.clone()); } catch (e) {} }
      return resp;
    }
    return j({error: 'not found'}, 404);
  }
};

// ---- Fish Audio (primary channel) ----
const FISH_VOICES = [
  {id: 'faccba1a8ac54016bcfc02761285e67f', label: '温柔动听', gender: 'female', desc: '女声（默认）· 温柔动听，抑扬顿挫'},
  {id: 'fbe02f8306fc4d3d915e9871722a39d5', label: '嘉岚', gender: 'female', desc: '女声2 · 轻柔讲故事'},
  {id: '59cb5986671546eaa6ca8ae6f29f6d22', label: '央视配音', gender: 'male', desc: '男声 · 播音腔，正式朗读'},
];
const FISH_DEFAULT_VOICE = FISH_VOICES[0].id;
// $0/M bytes launch offer (docs print no end date; one source says until 2026-12-31).
// If it ends, Fish calls fail and the worker falls back to Google.
const FISH_MODEL = 's3-pro-free';

async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Light in-memory per-IP rate limit (no KV yet): 120 req/min/IP.
// 120 (was 60, 2026-12-14): a full paper is ~93 sentences generated at 2
// concurrency, which tripped 60/min and left sentences silent; Fish s3-pro-free
// is $0 so the limit is abuse protection, not cost control.
const RATE = new Map();
function rateLimited(ip) {
  const now = Date.now();
  if (RATE.size > 5000) RATE.clear();
  const rec = RATE.get(ip);
  if (!rec || now - rec.t > 60000) { RATE.set(ip, {n: 1, t: now}); return false; }
  rec.n += 1;
  return rec.n > 120;
}

async function fishTTS(text, voiceId, apiKey) {
  // Free-plan generation cap is 500 chars; stay at 400 per call.
  const parts = splitText(text, 400);
  const bufs = [];
  for (const p of parts) {
    const r = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'model': FISH_MODEL},
      body: JSON.stringify({text: p, reference_id: voiceId, format: 'mp3', language: 'zh'}),
    });
    if (!r.ok) throw new Error('fish tts ' + r.status);
    bufs.push(await r.arrayBuffer());
  }
  return concatBufs(bufs);
}

function esc(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
}

function concatBufs(chunks) {
  let len = 0;
  for (const c of chunks) len += c.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) { out.set(new Uint8Array(c), off); off += c.byteLength; }
  return out.buffer;
}

async function edgeTTS(text, voice) {
  const connId = crypto.randomUUID();
  const reqId = crypto.randomUUID();
  const gec = generateSecMsGec(Date.now() / 1000);
  const wsUrl = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4&ConnectionId=' + connId + '&Sec-MS-GEC=' + gec + '&Sec-MS-GEC-Version=2-143.0.3650.75';
  const ws = new WebSocket(wsUrl);
  const chunks = [];
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); try { ws.close(); } catch (e) {} fn(v); };
    const timer = setTimeout(() => finish(reject, new Error('edge timeout')), 25000);
    ws.addEventListener('open', () => {
      const ts = new Date().toUTCString();
      const config = 'X-Timestamp:' + ts + '\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}';
      ws.send(config);
      const clean = text.replace(/[\r\n]+/g, ' ');
      const ssml = 'X-RequestId:' + reqId + '\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><voice name="' + voice + '"><prosody rate="+0%">' + esc(clean) + '</prosody></voice></speak>';
      ws.send(ssml);
    });
    ws.addEventListener('message', (ev) => {
      const d = ev.data;
      if (typeof d === 'string') {
        if (d.includes('Path:turn.end')) finish(resolve, concatBufs(chunks));
        return;
      }
      if (!(d instanceof ArrayBuffer)) return;
      const view = new DataView(d);
      if (d.byteLength < 2) return;
      const hlen = view.getUint16(0, false);
      if (d.byteLength < 2 + hlen) return;
      const header = new TextDecoder().decode(d.slice(2, 2 + hlen));
      if (header.includes('Path:turn.end')) { finish(resolve, concatBufs(chunks)); return; }
      if (header.includes('audio')) chunks.push(d.slice(2 + hlen));
    });
    ws.addEventListener('error', () => finish(reject, new Error('edge ws error')));
    ws.addEventListener('close', () => finish(reject, new Error('edge ws closed')));
  });
}

function splitText(text, max) {
  const pieces = text.split(/(?<=[，。！？；、])/);
  const out = [];
  let cur = '';
  for (const p of pieces) {
    if ((cur + p).length > max) { if (cur) out.push(cur); cur = p; }
    else cur += p;
  }
  if (cur) out.push(cur);
  const final = [];
  for (const s of out) {
    if (s.length <= max) final.push(s);
    else for (let i = 0; i < s.length; i += max) final.push(s.slice(i, i + max));
  }
  return final.filter(s => s.trim());
}

async function googleTTS(text) {
  const parts = splitText(text, 180);
  const bufs = [];
  for (const p of parts) {
    const u = 'https://translate.google.com/translate_tts?ie=UTF-8&tl=zh-CN&client=tw-ob&q=' + encodeURIComponent(p);
    const r = await fetch(u, {headers: {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'}});
    if (!r.ok) throw new Error('google tts ' + r.status);
    bufs.push(await r.arrayBuffer());
  }
  return concatBufs(bufs);
}

// ---- Sec-MS-GEC v2 (port of edge-tts 7.4.2 drm.py) ----
const EDGE_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const U32 = 0xFFFFFFFFn;
const WIN_EPOCH = 11644473600n;
const SHA256_INITIAL = [0x6A09E667n,0xBB67AE85n,0x3C6EF372n,0xA54FF53An,0x510E527Fn,0x9B05688Cn,0x1F83D9ABn,0x5BE0CD19n];
const SHA256_STATE = [0xFD9FBEA2n,0x91243CE7n,0xBE499094n,0xCD2E1E0An,0x6C006F49n,0x04BD35ABn,0xFEB0A7E4n,0x03EFFBD2n];
const SHA256_SCHEDULE = [0xEB24BF9En,0x1558691Fn,0xA0C09EE2n,0x0CFA32BAn,0xA622EE8Cn,0xD1DD9491n,0xC0DD25A0n,0xF9E70AB6n,0xF0C31573n,0x7058CE4En,0x7188E606n,0x00E5AB33n,0xD258B060n,0x72766564n];
const ROUND_CONSTANTS = [0x428A2F98n,0x71374491n,0xB5C0FBCFn,0xE9B5DBA5n,0x3956C25Bn,0x59F111F1n,0x923F82A4n,0xAB1C5ED5n,0xD807AA98n,0x12835B01n,0x243185BEn,0x550C7DC3n,0x72BE5D74n,0x80DEB1FEn,0x9BDC06A7n,0xC19BF174n,0xE49B69C1n,0xEFBE4786n,0x0FC19DC6n,0x240CA1CCn,0x2DE92C6Fn,0x4A7484AAn,0x5CB0A9DCn,0x76F988DAn,0x983E5152n,0xA831C66Dn,0xB00327C8n,0xBF597FC7n,0xC6E00BF3n,0xD5A79147n,0x06CA6351n,0x14292967n,0x27B70A85n,0x2E1B2138n,0x4D2C6DFCn,0x53380D13n,0x650A7354n,0x766A0ABBn,0x81C2C92En,0x92722C85n,0xA2BFE8A1n,0xA81A664Bn,0xC24B8B70n,0xC76C51A3n,0xD192E819n,0xD6990624n,0xF40E3585n,0x106AA070n,0x19A4C116n,0x1E376C08n,0x2748774Cn,0x34B0BCB5n,0x391C0CB3n,0x4ED8AA4An,0x5B9CCA4Fn,0x682E6FF3n,0x748F82EEn,0x78A5636Fn,0x84C87814n,0x8CC70208n,0x90BEFFFAn,0xA4506CEBn,0xBEF9A3F7n,0xC67178F2n];
const SHA256_ADJUSTMENT = 0xC9DC06A7n;
const BLOCK_CONSTANTS = [...ROUND_CONSTANTS.slice(0,14), SHA256_ADJUSTMENT, ...ROUND_CONSTANTS.slice(15)];
const SIGMA0_ADJ = 0x059C0B80n, SIGMA1_ADJ = 0x000B92C0n;
const CS64_COEFFS = [[0xE82E91B1n,0xB32700D0n],[0x44DE24C6n,0x88DFF51Dn],[0x3BEB65BCn,0x29514038n],[0xC89C5933n,0xB328CBDFn],[0x8D1EC211n,0xD405B4D5n],[0x314EF5D5n,0x26E55F3Cn],[0xE92491B1n,0x607801C6n],[0xF0A5B9D5n,0x82B2C1FBn],[0x06064CF3n,0xFA51A3DAn],[0xDA79FA60n,0x207CC464n],[0xBED20560n,0x3C3C74F3n],[0x89F9C9F8n,0xD2D14B61n],[0x35FA38C6n,0xBB04A2C1n],[0xCB49E3C6n,0xC5626167n]];
const CS64_FACTOR = 0x82893933n, CS64_ADJ0 = 0xF2F90B1An, CS64_ADJ1 = 0x0B1A0000n;

const drmRol16 = v => ((v << 16n) | (v >> 16n)) & U32;
const drmSigma0 = v => (((v >> 7n) ^ (v << 25n) ^ (v >> 18n) ^ (v << 14n) ^ (v >> 3n)) & U32);
const drmSigma1 = v => (((v >> 17n) ^ (v << 15n) ^ (v >> 19n) ^ (v << 13n) ^ (v >> 10n)) & U32);

function drmSha256Rounds(state, words, firstRound = 0) {
  let [a,b,c,d,e,f,g,h] = state;
  const constants = firstRound === 14 ? BLOCK_CONSTANTS : ROUND_CONSTANTS;
  const aligned = Math.min(64, Math.floor((firstRound + 7) / 8) * 8);
  for (let index = firstRound; index < aligned; index++) {
    const rotE = e * 0x100000001n, rotA = a * 0x100000001n;
    const t1 = h + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (g ^ (e & (f ^ g))) + constants[index] + words[index];
    const t2 = ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((a & b) | (c & (a | b)));
    [a,b,c,d,e,f,g,h] = [(t1 + t2) & U32, a, b, c, (d + t1) & U32, e, f, g];
  }
  for (let index = aligned; index < 64; index += 8) {
    let rotE = e * 0x100000001n, rotA = a * 0x100000001n;
    let t1 = h + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (g ^ (e & (f ^ g))) + constants[index] + words[index];
    d = (d + t1) & U32;
    h = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((a & b) | (c & (a | b)))) & U32;
    rotE = d * 0x100000001n; rotA = h * 0x100000001n;
    t1 = g + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (f ^ (d & (e ^ f))) + constants[index+1] + words[index+1];
    c = (c + t1) & U32;
    g = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((h & a) | (b & (h | a)))) & U32;
    rotE = c * 0x100000001n; rotA = g * 0x100000001n;
    t1 = f + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (e ^ (c & (d ^ e))) + constants[index+2] + words[index+2];
    b = (b + t1) & U32;
    f = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((g & h) | (a & (g | h)))) & U32;
    rotE = b * 0x100000001n; rotA = f * 0x100000001n;
    t1 = e + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (d ^ (b & (c ^ d))) + constants[index+3] + words[index+3];
    a = (a + t1) & U32;
    e = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((f & g) | (h & (f | g)))) & U32;
    rotE = a * 0x100000001n; rotA = e * 0x100000001n;
    t1 = d + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (c ^ (a & (b ^ c))) + constants[index+4] + words[index+4];
    h = (h + t1) & U32;
    d = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((e & f) | (g & (e | f)))) & U32;
    rotE = h * 0x100000001n; rotA = d * 0x100000001n;
    t1 = c + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (b ^ (h & (a ^ b))) + constants[index+5] + words[index+5];
    g = (g + t1) & U32;
    c = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((d & e) | (f & (d | e)))) & U32;
    rotE = g * 0x100000001n; rotA = c * 0x100000001n;
    t1 = b + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (a ^ (g & (h ^ a))) + constants[index+6] + words[index+6];
    f = (f + t1) & U32;
    b = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((c & d) | (e & (c | d)))) & U32;
    rotE = f * 0x100000001n; rotA = b * 0x100000001n;
    t1 = a + ((rotE >> 6n) ^ (rotE >> 11n) ^ (rotE >> 25n)) + (h ^ (f & (g ^ h))) + constants[index+7] + words[index+7];
    e = (e + t1) & U32;
    a = (t1 + ((rotA >> 2n) ^ (rotA >> 13n) ^ (rotA >> 22n)) + ((b & c) | (d & (b | c)))) & U32;
  }
  return [a,b,c,d,e,f,g,h];
}

function drmExpandSchedule(words, firstWord = 16) {
  for (let index = firstWord; index < 64; index++) {
    const x = words[index-2], y = words[index-15];
    const s1 = (x >> 17n) ^ (x << 15n) ^ (x >> 19n) ^ (x << 13n) ^ (x >> 10n);
    const s0 = (y >> 7n) ^ (y << 25n) ^ (y >> 18n) ^ (y << 14n) ^ (y >> 3n);
    words.push((s1 + words[index-7] + s0 + words[index-16]) & U32);
  }
}

function drmBeInt(bytes) { let v = 0n; for (const byte of bytes) v = (v << 8n) | BigInt(byte); return v; }

function drmSha256Init(data) {
  const words = new Array(14).fill(0n);
  words.push(drmBeInt(data.slice(0,3)));
  words.push(drmBeInt(data.slice(3,7)));
  for (let index = 16; index < 30; index++) {
    let value = SHA256_SCHEDULE[index-16];
    if (index - 2 >= 14) value += (index === 16 ? (drmSigma1(words[index-2]) ^ SIGMA1_ADJ) : drmSigma1(words[index-2]));
    if (index - 7 >= 14) value += words[index-7];
    if (index - 15 >= 14) value += (index === 29 ? (drmSigma0(words[index-15]) ^ SIGMA0_ADJ) : drmSigma0(words[index-15]));
    words.push(value & U32);
  }
  words.push((drmSigma1(words[28]) + words[23] + drmSigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - ROUND_CONSTANTS[14]) & U32);
  drmExpandSchedule(words, 31);
  const working = drmSha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, i) => (x + working[i]) & U32);
}

function drmSha256Digest(data) {
  if (data.length < 7) throw new Error('Token salt must contain at least seven bytes');
  const length = 57 + data.length;
  const padLen = ((55 - length) % 64 + 64) % 64;
  const padded = new Uint8Array(data.length - 7 + 1 + padLen + 8);
  padded.set(data.slice(7), 0);
  padded[data.length - 7] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, 0, false);
  dv.setUint32(padded.length - 4, length * 8, false);
  let state = drmSha256Init(data.slice(0,7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = [];
    for (let i = 0; i < 16; i++) words.push(BigInt(dv.getUint32(off + i*4, false)));
    drmExpandSchedule(words);
    const working = drmSha256Rounds(state, words);
    state = state.map((x, i) => (x + working[i]) & U32);
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  state.forEach((x, i) => odv.setUint32(i*4, Number(x), false));
  return out;
}

function drmWordsLe4Even(data) {
  const padded = new Uint8Array(data.length + ((-data.length) % 4 + 4) % 4);
  padded.set(data, 0);
  const dv = new DataView(padded.buffer);
  const words = [];
  for (let i = 0; i < padded.length; i += 4) words.push(dv.getUint32(i, true));
  if (words.length % 2) words.push(0);
  return words.map(BigInt);
}

function drmCs64Digest(data, digest) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  let keyA = BigInt(dv.getUint32(0, true)) | 1n;
  let keyB = BigInt(dv.getUint32(4, true)) | 1n;
  const factors = [(keyA * CS64_FACTOR) & U32, (keyB * CS64_FACTOR) & U32];
  const terms = CS64_COEFFS.map(([coeff], i) => (coeff * factors[i % 2]) & U32);
  const offsets = CS64_COEFFS.map(([, off]) => off);
  const prefixed = new Uint8Array(data.length + 1);
  prefixed[0] = 0; prefixed.set(data, 1);
  drmWordsLe4Even(prefixed).forEach((word, index) => {
    let term = word * (index % 2 === 0 ? keyA : keyB);
    let offset = drmRol16(word) * (index % 2 === 0 ? 0xEF0569FBn : 0xC31713DBn);
    if (index === 0) { term += CS64_ADJ0 * factors[0]; offset += CS64_ADJ1; }
    terms.push(term & U32);
    offsets.push(offset & U32);
  });
  let swapAcc = 0n, swapLast = 0n, state = 0n, acc = 0n;
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index], y = terms[index+1];
    let t = drmRol16((offsets[index] + x) & U32);
    let q = (t * 0x76F50F34n) & U32;
    swapAcc += ((drmRol16(q) * 0xC3EFEA97n + q) & U32);
    t = drmRol16((offsets[index+1] + y) & U32);
    q = (t * 0x1881CE3Cn) & U32;
    swapLast = ((drmRol16(q) * 0x35BD1EC9n + q) & U32);
    swapAcc = (swapAcc + swapLast) & U32;
    state = (state * keyA + x) & U32;
    state = (drmRol16(state) * 0xCF98B111n) & U32;
    state = (drmRol16(state) * 0x87085B9Fn) & U32;
    state = (drmRol16(state) * 0x12CEB96Dn) & U32;
    state = (drmRol16(state) * 0x257E1D83n) & U32;
    acc += state;
    t = (state * keyB + y) & U32;
    t = (drmRol16(t) * 0xA27416F5n) & U32;
    t = (drmRol16(t) * 0xD38396FFn) & U32;
    state = (drmRol16((drmRol16(t) * 0x7C932B89n) & U32) * 0xBFA49F69n) & U32;
    acc = (acc + state) & U32;
  }
  const out = new Uint8Array(8);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, Number((swapLast ^ state) & U32), true);
  odv.setUint32(4, Number((swapAcc ^ acc) & U32), true);
  return out;
}

function drmHexUpper(u8) { let s = ''; for (const b of u8) s += b.toString(16).padStart(2, '0'); return s.toUpperCase(); }

function generateSecMsGec(unixTs) {
  let ticks = BigInt(Math.floor(unixTs)) + WIN_EPOCH;
  ticks -= ticks % 300n;
  ticks *= 10000000n;
  const strToHash = new TextEncoder().encode(ticks.toString() + EDGE_TOKEN);
  const digest = drmSha256Digest(strToHash);
  const cs64 = drmCs64Digest(strToHash, digest);
  return drmHexUpper(cs64) + '-' + drmHexUpper(digest);
}
