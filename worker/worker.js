// Cardex server: a Cloudflare Worker.
//  - AI:       POST /            {mode:"scan", image, hint} | {mode:"search", query}
//  - Accounts: POST /signup, POST /login, POST /logout, GET /me   (username + password, no email)
//  - Cars:     GET /cars, PUT /cars/:id, DELETE /cars/:id         (needs "Authorization: Bearer <token>")
//  - Players:  GET /users?q=prefix, GET /u/:username              (public collections, without personal photos or locations)
//
// Settings (Cloudflare dashboard > your Worker > Settings > Variables and Secrets):
//   GEMINI_API_KEY     (secret, optional)  free key from aistudio.google.com/apikey
//   MISTRAL_API_KEY    (secret, optional)  free key from console.mistral.ai/api-keys
//   GROQ_API_KEY       (secret, optional)  free key from console.groq.com/keys
//   OPENROUTER_API_KEY (secret, optional)  free key from openrouter.ai/keys
//   ANTHROPIC_API_KEY  (secret, optional)  a paid Claude key; if set it is used before everything else
// AI order (best first): Claude -> Gemini -> Mistral -> Groq -> Cloudflare Workers AI (always on) -> OpenRouter.
// Each one is used only if its key is set.
// When one is out of free uses for the day or fails, the next one answers automatically.
//   ALLOWED_ORIGIN     (text, recommended) e.g. https://duckkyinc.github.io  so only your site can use it
//   MODEL              (text, optional)    defaults to claude-sonnet-5-5
// Bindings: a KV namespace bound as CARDEX (stores accounts, sessions and collections).

import { checkUsername } from './names.js';

// Shape of a car, described as a schema (no example values, so models can't copy them).
const FIELDS = `{"make":string,"model":string,"year":string,"trim":string,"body":"sedan|coupe|hatchback|suv|truck|van|convertible|supercar|wagon","paint":"#rrggbb","color":string,"engine":string,"hp":number|null,"drivetrain":"FWD|RWD|AWD|4WD","topSpeed":number|null,"zeroTo60":number|null,"origin":string,"msrpNew":number,"value":number,"fact":string,"wiki":string}`;
const RULES = `Field rules: fill every field with real facts for THIS car, never placeholder text. paint is the car's colour as a hex code. msrpNew = original US base price in USD. value = typical current US market value in USD in average condition. hp, topSpeed (mph) and zeroTo60 (seconds) are numbers or null if unknown. fact = one short, true, interesting fact about this car. wiki = the exact title of the English Wikipedia article for this model or generation.`;
const SCAN = h => `You are the recognition engine of Cardex, a game where people collect cars by photographing real ones in person.
Step 1, anti-cheat. Look carefully: is this a PHOTO taken in person of a REAL, FULL-SIZE vehicle?
Reject it if: it is a drawing, cartoon, illustration, clip art, render, video-game image or AI image; or the car is a toy, die-cast, scale model, model kit, LEGO, RC car or keychain (judge scale against fingers, tables, carpet, shelves, packaging); or it is a photo of a screen, monitor, TV, phone, printed photo, poster or magazine (pixel grid, moire, bezels, glare, paper edges); or there is no vehicle. When in doubt, reject.
If rejected reply ONLY: {"is_car":false,"kind":"toy|screen|print|render|none","reason":"short friendly reason"}
Step 2. Otherwise identify the main car as precisely as you can from what you actually see (badge, grille, lights, body shape): make, model, generation, likely year, trim if visible.${h ? `\nThe player says this car is: "${h.slice(0, 120)}". Trust that unless the photo clearly contradicts it.` : ''}
Reply ONLY one JSON object in this shape: {"is_car":true,"confidence":"high|medium|low",${FIELDS.slice(1)}
${RULES}`;
// Search lists use a light shape (fast); full specs load when a car is opened (mode "car").
const LIST_FIELDS = `{"make":string,"model":string,"year":string,"trim":string,"body":"sedan|coupe|hatchback|suv|truck|van|convertible|supercar|wagon","paint":"#rrggbb","value":number,"msrpNew":number,"wiki":string}`;
const SEARCH = (q, exclude = []) => `You are the car encyclopedia of Cardex. The user searched: "${q.slice(0, 120)}". It may be partial, misspelled or vague (for example "lambo", "that old ford mustang", "blue 90s japanese sports car").
Return up to 30 real production cars that match, best matches first, one entry per distinct model or generation (no duplicates).
- If the search is a brand or a nickname for one (like "BMW", "lambo", "chevy", "beemer", "vw", "merc"), list EVERY model that brand has made: current models, older models, classics, limited editions and hypercars, one entry per model (use its most iconic year), newest first. Do not stop early: cover the brand's whole history.
- If it names one specific model (or asks for its versions), list EVERY generation, trim, special edition and performance version of that model (for example every Aventador: LP 700-4, Roadster, S, SV, SVJ, Ultimae, plus limited editions), oldest to newest. Only add rivals if asked or if the model has few versions.
- If it is a description, list the cars that best fit it.${exclude.length ? `\nDo NOT include any of these, they are already shown: ${exclude.slice(0, 80).join('; ')}.` : ''}
year = one model year (a single number as a string). paint = the car's most iconic colour. value = typical current US market value in USD in average condition. msrpNew = original US base price in USD.
Reply ONLY one JSON object: {"results":[${LIST_FIELDS}, ...]}`;
const ROW_FIELDS = `{"make":string,"model":string,"year":"YYYY","trim":string,"body":"sedan|coupe|hatchback|suv|truck|van|convertible|supercar|wagon","paint":"#rrggbb","value":number}`;
const SEARCH_LINES = (q, exclude = [], era = '') => SEARCH(q, exclude).replace(/Reply ONLY one JSON object:[\s\S]*$/, `${era ? era + '\n' : ''}Reply with one compact JSON object per line, one car per line, nothing else (no array, no list markers, no extra text, no spaces). Each line: ${ROW_FIELDS}`).replace('Return up to 30 real production cars', 'Return up to 18 real production cars');
const CAR = c => `You are the car encyclopedia of Cardex. Give full details for this car: ${[c.year, c.make, c.model, c.trim].filter(Boolean).join(' ').slice(0, 120)}.
Reply ONLY one JSON object in this shape: ${FIELDS}
${RULES}`;

const SESSION_TTL = 60 * 60 * 24 * 90; // 90 days
const PBKDF2_ITERATIONS = 50000;
const USER_RE = /^[a-z0-9_]{3,20}$/;
const ID_RE = /^[a-z0-9]{6,40}$/;

const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, key, 256));
}
function same(a, b) { // constant-time string compare
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, ctx); }
    catch (e) {
      const allowed = env.ALLOWED_ORIGIN || '*';
      return new Response(JSON.stringify({ error: 'Server error. Try again.', detail: String(e && e.message || e).slice(0, 200) }),
        { status: 500, headers: { 'Access-Control-Allow-Origin': allowed, 'content-type': 'application/json', 'Vary': 'Origin' } });
    }
  },
};

async function handle(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const origin = request.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allowed,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, authorization',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (allowed !== '*' && origin !== allowed) return reply({ error: 'origin not allowed' }, 403);

    const readJson = async () => { try { return await request.json(); } catch { return null; } };
    const KV = env.CARDEX;

    // ---------- accounts ----------
    async function startSession(username) {
      const token = randHex(32);
      await KV.put('s:' + await sha256(token), username, { expirationTtl: SESSION_TTL });
      return reply({ token, username });
    }
    async function whoami() {
      const m = (request.headers.get('Authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
      return m ? KV.get('s:' + await sha256(m[1])) : null;
    }

    if (path === '/signup' || path === '/login') {
      if (!KV) return reply({ error: 'Accounts are not set up on the server' }, 500);
      if (request.method !== 'POST') return reply({ error: 'POST only' }, 405);
      const b = await readJson();
      const username = String(b?.username || '').trim().toLowerCase();
      const password = String(b?.password || '');
      if (!USER_RE.test(username)) return reply({ error: 'Usernames are 3–20 letters, numbers or _' }, 400);
      if (password.length < 6 || password.length > 200) return reply({ error: 'Passwords need at least 6 characters' }, 400);

      if (path === '/signup') {
        const lim = await dailyLimit(request, 'signup', env);
        if (lim.over) return reply({ error: 'Too many new accounts from this network today. Try again tomorrow.' }, 429);
        const bad = checkUsername(username);
        if (bad) return reply({ error: bad }, 400);
        if (await KV.get('u:' + username)) return reply({ error: 'That username is taken' }, 409);
        const salt = randHex(16);
        await KV.put('u:' + username, JSON.stringify({ salt, hash: await hashPassword(password, salt), created: Date.now() }));
        ctx.waitUntil(lim.use());
        return startSession(username);
      }

      const failKey = 'f:' + username;
      const fails = Number(await KV.get(failKey)) || 0;
      if (fails >= 8) return reply({ error: 'Too many wrong passwords. Try again in 15 minutes.' }, 429);
      const user = JSON.parse(await KV.get('u:' + username) || 'null');
      if (!user || !same(await hashPassword(password, user.salt), user.hash)) {
        await KV.put(failKey, String(fails + 1), { expirationTtl: 900 });
        return reply({ error: 'Wrong username or password' }, 401);
      }
      if (fails) await KV.delete(failKey);
      return startSession(username);
    }

    if (path === '/logout' && request.method === 'POST') {
      const m = (request.headers.get('Authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
      if (m && KV) await KV.delete('s:' + await sha256(m[1]));
      return reply({ ok: true });
    }

    // ---------- public profiles ----------
    if (request.method === 'GET' && path === '/users') {
      if (!KV) return reply({ users: [] });
      const q = (url.searchParams.get('q') || '').trim().toLowerCase().replace(/^@/, '');
      if (!/^[a-z0-9_]{1,20}$/.test(q)) return reply({ users: [] });
      const page = await KV.list({ prefix: 'u:' + q, limit: 20 });
      return reply({ users: page.keys.map(k => k.name.slice(2)) });
    }
    if (request.method === 'GET' && path.startsWith('/u/')) {
      if (!KV) return reply({ error: 'not found' }, 404);
      const name = path.slice(3).toLowerCase();
      if (!USER_RE.test(name) || !(await KV.get('u:' + name))) return reply({ error: 'No player with that name' }, 404);
      const page = await KV.list({ prefix: `c:${name}:`, limit: 1000 });
      const cars = (await Promise.all(page.keys.map(k => KV.get(k.name, 'json')))).filter(Boolean)
        .map(({ photo, loc, ...car }) => car); // personal photos and catch locations stay private
      return reply({ username: name, cars });
    }

    if (path === '/me' || path.startsWith('/cars')) {
      if (!KV) return reply({ error: 'Accounts are not set up on the server' }, 500);
      const username = await whoami();
      if (!username) return reply({ error: 'Please log in again' }, 401);
      if (path === '/me') return reply({ username });

      const prefix = `c:${username}:`;
      if (path === '/cars' && request.method === 'GET') {
        const keys = [];
        let cursor;
        do {
          const page = await KV.list({ prefix, cursor, limit: 1000 });
          keys.push(...page.keys.map(k => k.name));
          cursor = page.list_complete ? null : page.cursor;
        } while (cursor && keys.length < 3000);
        const cars = (await Promise.all(keys.map(k => KV.get(k, 'json')))).filter(Boolean);
        return reply({ cars });
      }
      const id = path.slice('/cars/'.length);
      if (!ID_RE.test(id)) return reply({ error: 'bad id' }, 400);
      if (request.method === 'PUT' || request.method === 'DELETE') {
        const lim = await dailyLimit(request, 'write', env);
        if (lim.over) return reply({ error: 'Too many changes today. Your cars are safe on this phone and will sync tomorrow.', code: 'daily_limit' }, 429);
        ctx.waitUntil(lim.use());
      }
      if (request.method === 'PUT') {
        const text = await request.text();
        if (text.length > 300_000) return reply({ error: 'car too large' }, 413);
        let car; try { car = JSON.parse(text); } catch { return reply({ error: 'bad json' }, 400); }
        if (!car || typeof car !== 'object' || Array.isArray(car)) return reply({ error: 'bad car' }, 400);
        car.id = id;
        await KV.put(prefix + id, JSON.stringify(car));
        return reply({ ok: true });
      }
      if (request.method === 'DELETE') { await KV.delete(prefix + id); return reply({ ok: true }); }
      return reply({ error: 'method not allowed' }, 405);
    }

    // ---------- search the free government car database (NHTSA vPIC): no AI, no limits ----------
    if (path === '/db' && request.method === 'POST') {
      const b = await readJson();
      const q = String(b?.query || '').trim().slice(0, 80);
      if (!q) return reply({ matched: false });
      try { return reply(await dbSearch(q, ctx)); }
      catch (e) { return reply({ matched: false, error: String(e && e.message || e).slice(0, 200) }); }
    }

    // ---------- AI (scan / search) ----------
    if (path !== '/' || request.method !== 'POST') return reply({ error: 'not found' }, 404);
    const body = await readJson();
    if (!body) return reply({ error: 'bad json' }, 400);
    const isSearch = body.mode === 'search';
    const isCar = body.mode === 'car';
    let prompt, image = null, cacheId = '';
    if (isSearch) {
      const q = typeof body.query === 'string' ? body.query.trim() : '';
      if (!q) return reply({ error: 'empty query' }, 400);
      const exclude = Array.isArray(body.exclude) ? body.exclude.filter(x => typeof x === 'string').map(x => x.slice(0, 60)) : [];
      prompt = SEARCH(q, exclude);
      cacheId = 'search5?q=' + encodeURIComponent(q.toLowerCase().replace(/\s+/g, ' ')) + '&page=' + Math.ceil(exclude.length / 20);
    } else if (isCar) {
      const c = body.car && typeof body.car === 'object' ? body.car : {};
      const car = { make: String(c.make || '').slice(0, 40), model: String(c.model || '').slice(0, 60), year: String(c.year || '').slice(0, 10), trim: String(c.trim || '').slice(0, 40) };
      if (!car.make && !car.model) return reply({ error: 'no car' }, 400);
      prompt = CAR(car);
      cacheId = 'car?k=' + encodeURIComponent(Object.values(car).join(' ').toLowerCase());
    } else {
      if (typeof body.image !== 'string' || body.image.length < 100 || body.image.length > 4_000_000) return reply({ error: 'bad image' }, 400);
      image = body.image;
      prompt = SCAN(typeof body.hint === 'string' ? body.hint : '');
    }

    const cacheKey = cacheId ? new Request('https://cardex-cache.local/v2/' + cacheId) : null;
    if (cacheKey) {
      const hit = await caches.default.match(cacheKey);
      if (hit) return new Response(hit.body, { headers: { ...cors, 'content-type': 'application/json', 'x-cardex-cache': 'hit' } });
    }
    // Fair use: each player (by internet address) gets a daily allowance so one person can't use up everyone's free AI.
    // Saved answers above don't count; only real AI work does.
    const kind = isSearch ? 'search' : isCar ? 'car' : 'scan';
    const limit = await dailyLimit(request, kind, env);
    if (limit.over) {
      return reply({ error: kind === 'scan' ? "You've used today's scans. Come back tomorrow!" : "You've hit today's search limit. Come back tomorrow!", code: 'daily_limit' }, 429);
    }
    // Stream search results line by line with the free AI so cars appear as soon as each one is written.
    if (isSearch && body.stream && !env.ANTHROPIC_API_KEY && !env.GEMINI_API_KEY && env.AI && !resting('cf')) {
      const exclude = Array.isArray(body.exclude) ? body.exclude.filter(x => typeof x === 'string').map(x => x.slice(0, 60)) : [];
      const q = body.query.trim();
      try { ctx.waitUntil(limit.use()); return await streamSearch(env, ctx, [SEARCH_LINES(q, exclude, 'For this reply, only include cars with a model year of 2000 or newer.'), SEARCH_LINES(q, exclude, 'For this reply, only include cars with a model year before 2000. If there are none, reply with nothing.')], cacheKey, cors); }
      catch (e) { if (e && e.status === 429) return reply({ error: 'Cardex is busy right now. Try again later.' }, 429); /* fall through to the normal path */ }
    }
    let text;
    try {
      text = await askChain(env, prompt, image, isSearch || isCar);
    } catch (e) {
      if (e && e.status === 429) return reply({ error: 'Cardex is busy right now. Try again later.' }, 429);
      return reply({ error: 'AI request failed', detail: String(e && e.message || e).slice(0, 300) }, 502);
    }
    const m = String(text || '').match(/\{[\s\S]*\}/);
    let data;
    try { data = JSON.parse(m ? m[0] : text); }
    catch { data = isSearch ? salvageResults(text) : salvageObject(text); }
    if (!data) return reply({ error: 'could not parse model reply', detail: String(text || '').slice(0, 300) }, 502);
    ctx.waitUntil(limit.use());   // only answers that worked count toward the player's daily allowance
    if (cacheKey && ((Array.isArray(data.results) && data.results.length) || (isCar && (data.make || data.model)))) {
      ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800' } })));
    }
    return reply(data);
}


// ---------- AI providers ----------
async function askClaude(env, prompt, image, isSearch) {
  const content = image
    ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }, { type: 'text', text: prompt }]
    : [{ type: 'text', text: prompt }];
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-5', max_tokens: isSearch ? 3500 : 900, messages: [{ role: 'user', content }] }),
  });
  if (!res.ok) throw Object.assign(new Error('claude ' + res.status + ' ' + (await res.text()).slice(0, 200)), { status: res.status });
  const data = await res.json();
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

// Cloudflare Workers AI: free daily allowance on every account, no key needed.
const VISION_MODEL_PRIMARY = '@cf/meta/llama-4-scout-17b-16e-instruct';
const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const TEXT_MODEL = '@cf/openai/gpt-oss-20b';
function aiText(r) {
  if (!r) return '';
  if (typeof r === 'string') return r;
  if (typeof r.response === 'string') return r.response;
  if (r.response && typeof r.response === 'object') return JSON.stringify(r.response);
  const c = r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
  if (c) return c;
  if (typeof r.output_text === 'string') return r.output_text;
  if (Array.isArray(r.output)) {
    const parts = [];
    for (const o of r.output) for (const c of (o.content || [])) if (c && typeof c.text === 'string' && (o.type === 'message' || c.type === 'output_text')) parts.push(c.text);
    if (parts.length) return parts.join('');
  }
  return JSON.stringify(r);
}
async function askWorkersAI(env, prompt, image, isSearch) {
  if (!env.AI) throw new Error('Workers AI is not bound (add [ai] binding = "AI" to wrangler.toml)');
  const run = async (model, input) => {
    try { return await env.AI.run(model, input); }
    catch (e) {
      const msg = String(e && e.message || e);
      if (/neuron|daily|limit|quota|capacity|429/i.test(msg)) throw Object.assign(new Error(msg), { status: 429 });
      throw e;
    }
  };
  if (image) {
    // Stronger model first; fall back to Llama 3.2 Vision.
    try {
      return aiText(await run(VISION_MODEL_PRIMARY, {
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image } }] }],
        max_tokens: 700, temperature: 0.1,
      }));
    } catch (e) { if (e && e.status === 429) throw e; }
    const bytes = Uint8Array.from(atob(image), ch => ch.charCodeAt(0));
    const input = { prompt, image: [...bytes], max_tokens: 700, temperature: 0.1 };
    try { return aiText(await run(VISION_MODEL, input)); }
    catch (e) {
      // Meta's model needs its licence accepted once per account.
      if (/agree/i.test(String(e && e.message))) { try { await env.AI.run(VISION_MODEL, { prompt: 'agree' }); } catch {} return aiText(await run(VISION_MODEL, input)); }
      throw e;
    }
  }
  return aiText(await run(TEXT_MODEL, { input: prompt, reasoning: { effort: 'low' } }));
}


// ---------- tolerant JSON (free models sometimes cut off or slip) ----------
function cleanJson(t) {
  return t
    .replace(/,\s*([}\]])/g, '$1')                                  // trailing commas
    .replace(/:\s*(\d+)\s*[-–]\s*(\d+)(\s*[,}])/g, ':$1$3')          // "hp": 150-200  -> 150
    .replace(/:\s*(\d{1,3}(?:,\d{3})+)(\s*[,}])/g, (_, n, e) => ':' + n.replace(/,/g, '') + e) // 1,020 -> 1020
    .replace(/:\s*(NaN|undefined|N\/A)(\s*[,}])/gi, ':null$2');
}
function tryParse(t) { try { return JSON.parse(t); } catch { try { return JSON.parse(cleanJson(t)); } catch { return null; } } }
// Pull every complete {...} car object out of a results array, even if the reply was cut off.
function salvageResults(text) {
  const s = String(text || ''), start = s.indexOf('[');
  if (start < 0) return null;
  const cars = [];
  let depth = 0, from = -1, inStr = false, esc = false;
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') { if (depth === 0) from = i; depth++; }
    else if (ch === '}') { depth--; if (depth === 0 && from >= 0) { const o = tryParse(s.slice(from, i + 1)); if (o && (o.make || o.model)) cars.push(o); from = -1; } }
    else if (ch === ']' && depth === 0) break;
  }
  return cars.length ? { results: cars } : null;
}
function salvageObject(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  return m ? tryParse(m[0]) : null;
}


// ---------- streaming search ----------
const STREAM_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
async function streamSearch(env, ctx, prompts, cacheKey, cors) {
  const start = p => env.AI.run(STREAM_MODEL, { messages: [{ role: 'user', content: p }], max_tokens: 1600, temperature: 0.3, stream: true });
  let sources;
  try { sources = await Promise.all(prompts.map(start)); }
  catch (e) { const msg = String(e && e.message || e); if (/neuron|daily|limit|quota|capacity|429/i.test(msg)) throw Object.assign(new Error(msg), { status: 429 }); throw e; }
  const enc = new TextEncoder();
  const cars = [], seen = new Set();
  const out = new TransformStream();
  const writer = out.writable.getWriter();
  let writing = Promise.resolve();
  const emit = raw => {
    const t = raw.trim().replace(/^[-*\d.)\s]+(?=\{)/, '').replace(/,$/, '');
    if (!t.startsWith('{')) return;
    const o = tryParse(t);
    if (!o || !(o.make || o.model)) return;
    const k = `${o.year} ${o.make} ${o.model}`.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k); cars.push(o);
    writing = writing.then(() => writer.write(enc.encode(JSON.stringify(o) + '\n'))).catch(() => {});
  };
  const pump = async src => {
    const reader = src.getReader(), dec = new TextDecoder();
    let sse = '', line = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sse += dec.decode(value, { stream: true });
        const events = sse.split('\n'); sse = events.pop();
        for (const ev of events) {
          if (!ev.startsWith('data:')) continue;
          const d = ev.slice(5).trim();
          if (!d || d === '[DONE]') continue;
          let chunk = '';
          try { const j = JSON.parse(d); chunk = j.response ?? j.choices?.[0]?.delta?.content ?? ''; } catch { continue; }
          line += chunk;
          let nl;
          while ((nl = line.indexOf('\n')) >= 0) { emit(line.slice(0, nl)); line = line.slice(nl + 1); }
          // a model may put two objects on one line: split on "}{"
          if (line.includes('}{')) { const parts = line.split(/\}\s*\{/); line = '{' + parts.pop(); parts.forEach((p2, i) => emit((i ? '{' : '') + p2 + '}')); }
        }
      }
      if (line) emit(line);
    } catch {}
  };
  ctx.waitUntil((async () => {
    await Promise.all(sources.map(pump));
    await writing;
    try { await writer.close(); } catch {}
    if (cacheKey && cars.length >= 3) await caches.default.put(cacheKey, new Response(JSON.stringify({ results: cars }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800' } }));
  })());
  return new Response(out.readable, { headers: { ...cors, 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } });
}


// ---------- NHTSA vPIC (free US government vehicle database) ----------
const VPIC = 'https://vpic.nhtsa.dot.gov/api/vehicles/';
const NICK = { lambo: 'lamborghini', chevy: 'chevrolet', chev: 'chevrolet', vw: 'volkswagen', volks: 'volkswagen', beemer: 'bmw', bimmer: 'bmw', merc: 'mercedes-benz', benz: 'mercedes-benz', mercedes: 'mercedes-benz', caddy: 'cadillac', alfa: 'alfa romeo', aston: 'aston martin', rolls: 'rolls-royce', 'land rover': 'land rover', range: 'land rover', vette: 'chevrolet corvette', stang: 'ford mustang', ferarri: 'ferrari', porshe: 'porsche', lambourghini: 'lamborghini', toyta: 'toyota', mclaren: 'mclaren', gmc: 'gmc', mopar: 'dodge' };
const JUNK = /chassis|trailer|\bllc\b|\binc\b|tank|\bbus\b|motorhome|motor home|stripped|cutaway|commercial|tractor|incomplete|\bcab\b|ambulance|hearse|limo|fire|step van|\bglider\b|\bf-?[5-9]\d0\b|\b[ef]-?[4-9]50\b/i;
// Generic or kit-car entries like "'34", "Classic Sedan", "Roadster" are not real models of the brand.
const GENERIC = /^['"]|^(?:classic|cordova|malibu|custom|street|hot ?rod|vintage|replica|kit)?\s*(?:sedan|coupe|roadster|pickup|wagon|hatchback|truck|convertible|tudor|fordor)s?$/i;
const norm = t => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Fetch from the government API, letting Cloudflare's edge cache it (keeps sub-requests low).
async function cachedJson(url, ctx, maxAge = 2592000) {
  const r = await fetch(url, { cf: { cacheTtl: maxAge, cacheEverything: true } });
  if (!r.ok) throw new Error('vpic ' + r.status);
  return r.json();
}
async function allMakes(ctx) {
  const types = ['car', 'multipurpose passenger vehicle (mpv)', 'truck'];
  const lists = await Promise.all(types.map(t => cachedJson(VPIC + 'GetMakesForVehicleType/' + encodeURIComponent(t) + '?format=json', ctx)));
  const names = new Set();
  lists.forEach(l => (l.Results || []).forEach(m => { if (m.MakeName && !JUNK.test(m.MakeName)) names.add(m.MakeName.trim()); }));
  return [...names];
}
async function dbSearch(query, ctx) {
  let q = norm(query);
  for (const [k, v] of Object.entries(NICK)) if (q === k || q.startsWith(k + ' ')) { q = v + q.slice(k.length); break; }
  const makes = await allMakes(ctx);
  // longest make name that the query starts with ("land rover defender" -> Land Rover)
  let make = null;
  for (const m of makes) { const n = norm(m); if ((q === n || q.startsWith(n + ' ')) && (!make || n.length > norm(make).length)) make = m; }
  if (!make) return { matched: false };
  const rest = q.slice(norm(make).length).trim();

  const cacheKey = new Request('https://cardex-cache.local/vpic-make/v2/' + encodeURIComponent(norm(make)));
  let models;
  const hit = await caches.default.match(cacheKey);
  if (hit) models = await hit.json();
  else {
    const base = VPIC + 'GetModelsForMakeYear/make/' + encodeURIComponent(make);
    const [cars, mpvs, trucks] = await Promise.all(['passenger car', 'multipurpose passenger vehicle (mpv)', 'truck'].map(t =>
      cachedJson(base + '/vehicletype/' + encodeURIComponent(t) + '?format=json', ctx).catch(() => ({ Results: [] }))));
    const byName = new Map();
    const add = (list, body) => (list.Results || []).forEach(r => {
      const name = String(r.Model_Name || '').trim();
      if (!name || JUNK.test(name) || GENERIC.test(name)) return;
      if (!byName.has(name)) byName.set(name, { make: titleCase(make), model: name, body, years: [] });
    });
    add(cars, ''); add(mpvs, 'suv'); add(trucks, 'truck');
    // Which years each model was sold: sample every other year (stays within the free plan's request limit).
    const now = new Date().getFullYear() + 1, years = [];
    for (let y = now; y >= 1981; y -= 2) years.push(y);
    if (!years.includes(1981)) years.push(1981);
    const perYear = await Promise.all(years.map(y => cachedJson(base + '/modelyear/' + y + '?format=json', ctx).then(j => [y, j]).catch(() => [y, { Results: [] }])));
    for (const [y, j] of perYear) for (const r of (j.Results || [])) { const m = byName.get(String(r.Model_Name || '').trim()); if (m) m.years.push(y); }
    models = [...byName.values()].filter(m => m.years.length).map(m => {
      const from = Math.min(...m.years), to = Math.max(...m.years);
      return { make: m.make, model: m.model, body: m.body, yearFrom: from === 1981 ? 1981 : from - 1, yearTo: Math.min(to, now) };
    });
    models.sort((a, b) => b.yearTo - a.yearTo || (b.yearTo - b.yearFrom) - (a.yearTo - a.yearFrom) || a.model.localeCompare(b.model));
    ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(models), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=2592000' } })));
  }
  const words = rest ? rest.split(' ') : [];
  const results = words.length ? models.filter(m => { const n = norm(m.model); return words.every(w => n.includes(w)); }) : models;
  return { matched: true, make: titleCase(make), query: rest, results, source: 'NHTSA' };
}
function titleCase(s) { return String(s).toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/\bBmw\b/, 'BMW').replace(/\bGmc\b/, 'GMC').replace(/\bMini\b/, 'MINI').replace(/-Benz/, '-Benz'); }


// ---------- provider chain ----------
// Providers that just ran out are skipped for a while so players don't wait on them.
const restUntil = {};
const resting = id => (restUntil[id] || 0) > Date.now();
const rest = (id, ms) => { restUntil[id] = Date.now() + ms; };
async function askChain(env, prompt, image, long) {
  const chain = [];
  if (env.ANTHROPIC_API_KEY) chain.push(['claude', () => askClaude(env, prompt, image, long)]);
  if (env.GEMINI_API_KEY) chain.push(['gemini', () => askGemini(env, prompt, image, long)]);
  if (env.MISTRAL_API_KEY) chain.push(['mistral', () => askOpenAIStyle('mistral', 'https://api.mistral.ai/v1/chat/completions', env.MISTRAL_API_KEY,
    env.MISTRAL_MODEL || (image ? 'mistral-medium-latest' : 'mistral-small-latest'), prompt, image, long, true)]);
  if (env.GROQ_API_KEY) chain.push(['groq', () => askGroq(env, prompt, image, long)]);
  if (env.AI) chain.push(['cf', () => askWorkersAI(env, prompt, image, long)]);
  if (env.OPENROUTER_API_KEY) chain.push(['openrouter', () => askOpenAIStyle('openrouter', 'https://openrouter.ai/api/v1/chat/completions', env.OPENROUTER_API_KEY,
    env.OPENROUTER_MODEL || 'openrouter/free', prompt, image, long, false)]);
  let lastErr = null, busy = false;
  for (const [id, run] of chain) {
    if (resting(id)) continue;
    try {
      const t = await run();
      if (t && String(t).trim()) return t;
      throw new Error(id + ' returned nothing');
    } catch (e) {
      lastErr = e;
      if (e && e.status === 429) { busy = true; rest(id, 10 * 60 * 1000); }   // out of free uses: skip for 10 min
      else rest(id, 20 * 1000);                                               // other hiccup: skip briefly
    }
  }
  if (busy) throw Object.assign(new Error('all free AI is used up for now'), { status: 429 });
  throw lastErr || new Error('no AI available');
}
const httpErr = async (name, res) => Object.assign(new Error(name + ' ' + res.status + ' ' + (await res.text()).slice(0, 200)), { status: res.status });

// Google Gemini (free tier from aistudio.google.com). Uses Google's "latest Flash" names so it keeps working as models change.
async function askGemini(env, prompt, image, long) {
  const models = [env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemma-4-27b-it'].filter(Boolean);
  const parts = [{ text: prompt }];
  if (image) parts.push({ inline_data: { mime_type: 'image/jpeg', data: image } });
  let last;
  for (const model of models) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { temperature: 0.2, maxOutputTokens: long ? 4000 : 900, responseMimeType: 'application/json' } }),
    });
    if (res.status === 404 || res.status === 400) { last = await httpErr('gemini', res); continue; }   // model name not available: try the next one
    if (res.status === 429) { last = Object.assign(new Error('gemini quota'), { status: 429 }); continue; } // each model has its own free limit: try the next
    if (!res.ok) throw await httpErr('gemini', res);
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    if (text) return text;
    last = new Error('gemini empty ' + JSON.stringify(data.promptFeedback || data.candidates?.[0]?.finishReason || '').slice(0, 100));
  }
  throw last || new Error('gemini failed');
}

// Groq (free tier from console.groq.com). OpenAI-style API.
async function askGroq(env, prompt, image, long) {
  // Each Groq model has its own free daily limit, so try a second one when the first is used up.
  const models = image
    ? [env.GROQ_VISION_MODEL || 'qwen/qwen3.6-27b', 'meta-llama/llama-4-maverick-17b-128e-instruct']
    : [env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'openai/gpt-oss-20b'];
  let last;
  for (const model of models) {
    const content = image ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image } }] : prompt;
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.GROQ_API_KEY },
      body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: 0.2, max_tokens: long ? 4000 : 900 }),
    });
    if (res.status === 429) { last = Object.assign(new Error('groq quota'), { status: 429 }); continue; }
    if (res.status === 404 || res.status === 400) { last = await httpErr('groq', res); continue; }
    if (!res.ok) throw await httpErr('groq', res);
    const data = await res.json();
    const t = data.choices?.[0]?.message?.content || '';
    if (t) return t;
  }
  throw last || new Error('groq failed');
}


// Any OpenAI-style chat API (Mistral, OpenRouter). Mistral takes image_url as a plain string.
async function askOpenAIStyle(name, url, key, model, prompt, image, long, plainImageUrl) {
  const dataUrl = image ? 'data:image/jpeg;base64,' + image : null;
  const content = image ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: plainImageUrl ? dataUrl : { url: dataUrl } }] : prompt;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'HTTP-Referer': 'https://duckkyinc.github.io/cardex/', 'X-Title': 'Cardex' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: 0.2, max_tokens: long ? 4000 : 900 }),
  });
  if (res.status === 429 || res.status === 402) throw Object.assign(new Error(name + ' quota'), { status: 429 });
  if (!res.ok) throw await httpErr(name, res);
  const data = await res.json();
  const c = data.choices?.[0]?.message?.content;
  return Array.isArray(c) ? c.map(x => x.text || '').join('') : (c || '');
}


// ---------- fair-use daily limits (per internet address) ----------
// Counts live in Cloudflare's edge cache (free, no storage writes). They are approximate, which is fine for fair use.
const DAILY_LIMITS = { scan: 40, search: 60, car: 150, signup: 5, write: 300 };
async function dailyLimit(request, kind, env) {
  const max = Number(env['LIMIT_' + kind.toUpperCase()]) || DAILY_LIMITS[kind] || 100;
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const day = new Date().toISOString().slice(0, 10);
  const key = new Request(`https://cardex-cache.local/limit/${kind}/${day}/${encodeURIComponent(ip)}`);
  const hit = await caches.default.match(key);
  const used = hit ? Number(await hit.text()) || 0 : 0;
  return { over: used >= max, use: () => caches.default.put(key, new Response(String(used + 1), { headers: { 'cache-control': 'public, max-age=90000' } })) };
}
