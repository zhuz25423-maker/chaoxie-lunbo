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

      // Fish Audio (s3-pro-free) is primary; Google is the fallback.
      // (Edge TTS removed 2026-12-17: it cannot complete its WebSocket
      // handshake from a Worker, so it only burned up to 25s before failing.)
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

function concatBufs(chunks) {
  let len = 0;
  for (const c of chunks) len += c.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) { out.set(new Uint8Array(c), off); off += c.byteLength; }
  return out.buffer;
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
