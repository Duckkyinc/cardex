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
const SCAN = (h, again, dark) => `You are the recognition engine of Cardex, a game where people collect cars by photographing real ones in person.
Step 1, anti-cheat. Is this a photo taken in person of a REAL, FULL-SIZE vehicle?
Reject it ONLY with clear evidence that it is: a drawing, cartoon, render, video-game or AI image; a toy, die-cast, scale model, LEGO or RC car (tiny next to fingers, tables, carpet, shelves, packaging); or a photo of a screen, TV, phone, printed photo, poster or magazine (pixel grid, moire, bezels, paper edges); or there is no vehicle at all.
Screens get extra care, because players try to photograph car pictures on monitors, laptops, TVs, phones and tablets. Signs of a screen: moiré or rainbow banding, a visible pixel grid or scan lines, a rectangular glowing display with a bezel, frame or stand, browser bars, buttons, captions, watermarks or other on-screen text, glare on glass, the whole picture looking like a professional press or catalogue photo, or the colours glowing from behind. If you see any of these, it is a screen.
Real cars photographed on the street, in parking lots, driveways, dealerships or car shows ARE real, even if far away, partly cut off, at night, blurry, dirty, behind a window or covered in reflections. Never reject a real car just because the photo is poor.
If rejected reply ONLY: {"is_car":false,"kind":"toy|screen|print|render|none","reason":"short friendly reason"}
Step 2. Identify the main car (the largest or closest one). Use every clue: badges and any readable lettering, grille shape, headlight and taillight design, wheels, body lines and proportions. Always give your best guess for make and model, even if only part of the car shows (use confidence "low" when unsure). Pick the generation whose design matches (and the facelift, from details like headlight, taillight, grille and bumper shapes). The exact model year usually can't be seen in a photo, so give the range of model years that share this exact look as yearFrom and yearTo (for example a pre-facelift or facelift span), and year as your single best guess inside that range. Name the generation in generation (for example "6th gen (S550), facelift"). Add the trim only if badges show it.
If the photo is dark or the car is far away, rely on the silhouette, roofline, proportions, wheel arches and the exact shape of the headlights and taillights (light signatures are very distinctive at night). Don't guess a common car just because details are hard to see.${dark ? `\nThis photo was taken in low light and brightened, so colours may look washed out or noisy: judge the paint colour carefully.` : ''}${again ? `\nA first look was unsure. Look again very carefully at every detail before answering.` : ''}${h ? `\nThe player says this car is: "${h.slice(0, 120)}". Trust that unless the photo clearly contradicts it.` : ''}
Reply ONLY one JSON object in this shape: {"screen_or_print":false,"toy":false,"is_car":true,"confidence":"high|medium|low","generation":string,"yearFrom":"YYYY","yearTo":"YYYY",${FIELDS.slice(1)}
(screen_or_print and toy must be your honest answer to step 1; if either is true, reply with the rejection object instead.)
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

// ---------- owner stats (a Durable Object keeps the counts; only the owner can read them) ----------
const pacificDay = (t = Date.now()) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
async function track(env, ctx, request, ev) {
  if (!env.STATS) return;
  try {
    const day = pacificDay();
    let u = '';
    if (request) { const ip = request.headers.get('CF-Connecting-IP') || ''; if (ip) u = (await sha256(ip + '|' + day)).slice(0, 12); }   // one-way, changes daily
    const stub = env.STATS.get(env.STATS.idFromName('global'));
    ctx.waitUntil(stub.fetch('https://stats/hit', { method: 'POST', body: JSON.stringify({ ...ev, day, u }) }).catch(() => {}));
  } catch {}
}
export class Stats {
  constructor(state) { this.s = state.storage; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/hit') {
      const e = await req.json();
      const k = 'd:' + e.day, d = (await this.s.get(k)) || {};
      const inc = n => { d[n] = (d[n] || 0) + 1; };
      inc(e.t); if (e.r) inc(e.t + ':' + e.r); if (e.m) inc('m:' + e.m);
      if (e.u) { const uk = 'u:' + e.day + ':' + e.u; if (!(await this.s.get(uk))) { await this.s.put(uk, 1); inc('users'); } }
      await this.s.put(k, d);
      if (Math.random() < 0.01) {   // forget daily visitor markers after 3 days
        const old = await this.s.list({ prefix: 'u:', end: 'u:' + pacificDay(Date.now() - 3 * 864e5), limit: 500 });
        if (old.size) await this.s.delete([...old.keys()]);
      }
      return new Response('ok');
    }
    if (url.pathname === '/err') {
      const e = await req.json(), list = (await this.s.get('errs')) || [];
      list.unshift(e); await this.s.put('errs', list.slice(0, 40));
      return new Response('ok');
    }
    if (url.pathname === '/errs') return new Response(JSON.stringify((await this.s.get('errs')) || []), { headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/days') {
      const n = Math.min(60, +url.searchParams.get('n') || 14), out = [];
      for (let i = n - 1; i >= 0; i--) { const day = pacificDay(Date.now() - i * 864e5); out.push({ day, ...((await this.s.get('d:' + day)) || {}) }); }
      return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  }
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
    function isOwner(env, u) { return !!u && String(env.OWNER_USERS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean).includes(u); }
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
        await track(env, ctx, request, { t: 'signup' });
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
      const rec = USER_RE.test(name) ? await KV.get('u:' + name, 'json') : null;
      if (!rec) return reply({ error: 'No player with that name' }, 404);
      const page = await KV.list({ prefix: `c:${name}:`, limit: 1000 });
      const cars = (await Promise.all(page.keys.map(k => KV.get(k.name, 'json')))).filter(Boolean)
        .map(({ photo, loc, ...car }) => car); // personal photos and catch locations stay private
      return reply({ username: name, joined: rec.created || 0, cars });
    }

    if (path === '/err' && request.method === 'POST') {   // app error reports for the owner dashboard
      const b = await readJson();
      if (env.STATS && b && typeof b.msg === 'string') {
        const s = v => String(v || '').slice(0, 500);
        const lim = await dailyLimit(request, 'err', env);
        if (!lim.over) { ctx.waitUntil(lim.use()); ctx.waitUntil(env.STATS.get(env.STATS.idFromName('global')).fetch('https://stats/err', { method: 'POST', body: JSON.stringify({ t: Date.now(), msg: s(b.msg), where: s(b.where).slice(0, 80), tab: s(b.tab).slice(0, 10), ua: s(b.ua).slice(0, 160) }) }).catch(() => {})); }
      }
      return reply({ ok: true });
    }
    if (path === '/admin' && request.method === 'GET') {
      const username = KV ? await whoami() : null;
      if (!username) return reply({ error: 'Please log in again' }, 401);
      if (!isOwner(env, username)) return reply({ error: 'not found' }, 404);
      let days = [], errors = [];
      if (env.STATS) { const st = env.STATS.get(env.STATS.idFromName('global'));
        try { days = await (await st.fetch('https://stats/days?n=14')).json(); } catch {}
        try { errors = await (await st.fetch('https://stats/errs')).json(); } catch {} }
      let players = 0, cursor, pages = 0;
      do { const pg = await KV.list({ prefix: 'u:', cursor, limit: 1000 }); players += pg.keys.length; cursor = pg.list_complete ? null : pg.cursor; } while (cursor && ++pages < 10);
      const gm = env.GEMINI_API_KEY ? await gemmaModels(env) : [];
      const models = [...GEMINI_MODELS, ...gm], resting = {};
      for (const m of models) if (await gemResting(m)) resting[m] = { until: gemRest[m], why: gemWhy[m] || 'busy' };
      const limits = Object.fromEntries(models.map(m => [m, /^gemma/.test(m) ? 14400 : /lite/.test(m) ? 500 : 20]));
      return reply({ players, days, resting, limits, errors, stats: !!env.STATS, now: Date.now() });
    }

    if (path === '/me' || path.startsWith('/cars')) {
      if (!KV) return reply({ error: 'Accounts are not set up on the server' }, 500);
      const username = await whoami();
      if (!username) return reply({ error: 'Please log in again' }, 401);
      if (path === '/me') return reply({ username, owner: isOwner(env, username) });

      const prefix = `c:${username}:`;
      if (path === '/cars' && request.method === 'GET') {
        const keys = [];
        let cursor;
        do {
          const page = await KV.list({ prefix, cursor, limit: 1000 });
          keys.push(...page.keys.map(k => k.name));
          cursor = page.list_complete ? null : page.cursor;
        } while (cursor && keys.length < 3000);
        const cars = (await Promise.all(keys.map(k => KV.get(k, 'json')))).filter(Boolean).map(({ photo, ...car }) => car);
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
        car.id = id; delete car.photo; // players' own photos are never stored
        await KV.put(prefix + id, JSON.stringify(car));
        await track(env, ctx, null, { t: 'save' });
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
      await track(env, ctx, request, { t: 'db' });
      try { return reply(await dbSearch(q, ctx, env)); }
      catch (e) { return reply({ matched: false, error: String(e && e.message || e).slice(0, 200) }); }
    }

    // ---------- AI (scan / search) ----------
    if (path !== '/' || request.method !== 'POST') return reply({ error: 'not found' }, 404);
    const body = await readJson();
    if (!body) return reply({ error: 'bad json' }, 400);
    const isSearch = body.mode === 'search';
    const isCar = body.mode === 'car';
    let prompt, image = null, full = null, cacheId = '';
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
      prompt = SCAN(typeof body.hint === 'string' ? body.hint : '', false, body.dark === true);
      // Optional full photo: the main image may be zoomed in on the car; the full one is used for a second look.
      if (typeof body.full === 'string' && body.full.length > 100 && body.full.length < 4_000_000) full = body.full;
    }

    const cacheKey = cacheId ? new Request('https://cardex-cache.local/v2/' + cacheId) : null;
    if (cacheKey) {
      const hit = await caches.default.match(cacheKey);
      if (hit) { await track(env, ctx, request, { t: isSearch ? 'search' : 'car', r: 'cached' }); return new Response(hit.body, { headers: { ...cors, 'content-type': 'application/json', 'x-cardex-cache': 'hit' } }); }
    }
    // Fair use: each player (by internet address) gets a daily allowance so one person can't use up everyone's free AI.
    // Saved answers above don't count; only real AI work does.
    const kind = isSearch ? 'search' : isCar ? 'car' : 'scan';
    const limit = await dailyLimit(request, kind, env);
    if (limit.over) {
      await track(env, ctx, request, { t: kind, r: 'limited' });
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
    const meta = {};
    try {
      text = await askChain(env, prompt, image, isSearch || isCar, meta);
    } catch (e) {
      await track(env, ctx, request, { t: kind, r: e && e.status === 429 ? 'full' : 'error' });
      if (e && e.status === 429) return reply({ error: 'Cardex is busy right now. Try again later.' }, 429);
      return reply({ error: 'AI request failed', detail: String(e && e.message || e).slice(0, 300) }, 502);
    }
    const m = String(text || '').match(/\{[\s\S]*\}/);
    let data;
    try { data = JSON.parse(m ? m[0] : text); }
    catch { data = isSearch ? salvageResults(text) : salvageObject(text); }
    if (!data) return reply({ error: 'could not parse model reply', detail: String(text || '').slice(0, 300) }, 502);
    // Anti-cheat: if the AI says it's a screen, print or toy, it's rejected even if it also named a car.
    if (image && !isSearch && !isCar && data && data.is_car !== false && (data.screen_or_print === true || data.toy === true)) {
      data = { is_car: false, kind: data.toy === true ? 'toy' : 'screen', reason: data.toy === true ? 'That looks like a toy or model car.' : 'That looks like a photo of a screen or a printed picture.' };
    }
    // Scans: if the AI saw no car or wasn't sure, take a second look (at the full photo when we have it).
    // Toys, screens and prints are not retried, so the anti-cheat stays strict.
    if (image && !isSearch && !isCar) {
      const unsure = (data.is_car === false && (!data.kind || data.kind === 'none')) || (data.is_car !== false && (!data.make || !data.model));
      if (unsure) {
        try {
          const t2 = await askChain(env, SCAN(typeof body.hint === 'string' ? body.hint : '', true, body.dark === true), full || image, false, meta);
          const m2 = String(t2 || '').match(/\{[\s\S]*\}/);
          let d2; try { d2 = JSON.parse(m2 ? m2[0] : t2); } catch { d2 = salvageObject(t2); }
          const rank = d => !d ? -1 : d.is_car === false ? 0 : !(d.make && d.model) ? 1 : ({ low: 2, medium: 3, high: 4 })[d.confidence] || 2;
          if (d2 && (d2.screen_or_print === true || d2.toy === true)) data = { is_car: false, kind: d2.toy === true ? 'toy' : 'screen', reason: d2.toy === true ? 'That looks like a toy or model car.' : 'That looks like a photo of a screen or a printed picture.' };
          else if (d2 && !(d2.is_car === false && d2.kind && d2.kind !== 'none') && rank(d2) > rank(data)) data = d2;
        } catch (_) { /* keep the first answer */ }
      }
    }
    ctx.waitUntil(limit.use());   // only answers that worked count toward the player's daily allowance
    await track(env, ctx, request, { t: kind, m: meta.model, r: kind !== 'scan' ? 'ok' : data.is_car === false ? (data.kind && data.kind !== 'none' ? 'rejected' : 'nocar') : 'ok' });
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
const norm = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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
// Models the government database lacks (mostly pre-1981 classics and rare exotics): [model, from, to, body].
const CLASSICS = {
  lamborghini: [['Countach',1974,1990],['Miura',1966,1973],['Espada',1968,1978],['Jalpa',1981,1988],['Urraco',1972,1979],['Islero',1968,1969],['Jarama',1970,1976],['Silhouette',1976,1979],['350 GT',1964,1966],['400 GT',1966,1968],['LM002',1986,1993,'suv'],['Reventón',2007,2009],['Sesto Elemento',2010,2011],['Veneno',2013,2014],['Centenario',2016,2017],['Sián',2020,2022],['Countach LPI 800-4',2022,2022]],
  porsche: [['356',1948,1965],['912',1965,1976],['914',1969,1976],['959',1986,1993],['Carrera GT',2004,2007],['550 Spyder',1953,1956],['904',1963,1965],['911 GT1',1996,1998]],
  ferrari: [['250 GTO',1962,1964],['250 GT',1954,1964],['275 GTB',1964,1968],['330',1963,1968],['365 GTB/4 Daytona',1968,1973],['Dino 246',1969,1974],['308 GT4',1973,1980],['400',1976,1985],['512 BB',1976,1984],['288 GTO',1984,1987],['F50',1995,1997],['LaFerrari Aperta',2016,2018],['SF90 XX',2024,2025]],
  ford: [['Mustang (classic)',1964,1973],['Model T',1908,1927],['Model A',1927,1931],['Deluxe',1940,1948],['Thunderbird (classic)',1955,1966],['Fairlane',1955,1970],['Galaxie',1959,1974],['Falcon',1960,1970],['Torino',1968,1976],['Maverick (classic)',1970,1977],['Pinto',1971,1980],['Granada',1975,1982],['LTD',1965,1986],['Ranchero',1957,1979,'truck'],['GT40',1964,1969],['Model 18',1932,1932],['Country Squire',1950,1991]],
  chevrolet: [['Bel Air',1950,1981],['Chevelle',1964,1977],['Nova',1962,1988],['Impala (classic)',1958,1985],['Corvair',1960,1969],['El Camino',1959,1987,'truck'],['Monte Carlo',1970,2007],['Camaro (classic)',1967,1981],['Corvette C1',1953,1962],['Corvette C2',1963,1967],['Corvette C3',1968,1982],['Vega',1971,1977],['Fleetline',1941,1952],['3100',1947,1955,'truck'],['C10',1960,1987,'truck'],['Blazer (classic)',1969,1994,'suv'],['Biscayne',1958,1972],['Caprice',1965,1996]],
  dodge: [['Charger (classic)',1966,1978],['Challenger (classic)',1970,1974],['Coronet',1949,1976],['Dart',1960,1976],['Super Bee',1968,1971],['Polara',1960,1973],['Monaco',1965,1978],['Power Wagon',1945,1980,'truck'],['Demon',1971,1972]],
  plymouth: [['Barracuda',1964,1974],['Road Runner',1968,1980],['GTX',1967,1971],['Fury',1956,1978],['Belvedere',1951,1970],['Superbird',1970,1970],['Duster',1970,1976],['Valiant',1960,1976],['Satellite',1965,1974]],
  pontiac: [['GTO',1964,1974],['Firebird (classic)',1967,1981],['Bonneville',1957,2005],['Catalina',1950,1981],['LeMans',1961,1981],['Tempest',1960,1970],['Chieftain',1949,1958]],
  oldsmobile: [['442',1964,1980],['Cutlass (classic)',1961,1980],['Toronado',1966,1992],['Rocket 88',1949,1958],['Delta 88',1965,1999],['Starfire',1954,1980]],
  buick: [['Riviera',1963,1999],['Skylark',1953,1998],['Wildcat',1963,1970],['GSX',1970,1972],['Electra',1959,1990],['Roadmaster',1936,1996],['Grand National',1982,1987]],
  cadillac: [['Eldorado',1952,2002],['DeVille',1949,2005],['Fleetwood',1935,1996],['Series 62',1940,1964],['Seville',1975,2004],['Allanté',1987,1993]],
  mercury: [['Cougar',1967,2002],['Montego',1968,1976],['Comet',1960,1977],['Monterey',1950,1974],['Eight',1939,1951]],
  amc: [['AMX',1968,1970],['Javelin',1968,1974],['Gremlin',1970,1978],['Pacer',1975,1980],['Rebel',1967,1970],['Hornet',1970,1977],['Eagle',1980,1988]],
  shelby: [['Cobra',1962,1967],['GT350',1965,1970],['GT500',1967,1970],['Daytona Coupe',1964,1965]],
  jeep: [['CJ-5',1954,1983,'suv'],['CJ-7',1976,1986,'suv'],['Willys MB',1941,1945,'suv'],['Wagoneer (classic)',1963,1991,'suv'],['Jeepster',1948,1973,'suv'],['Gladiator (classic)',1962,1988,'truck']],
  toyota: [['2000GT',1967,1970],['Land Cruiser FJ40',1960,1984,'suv'],['Corona',1957,2001],['Crown (classic)',1955,1990],['Hilux',1968,1984,'truck'],['AE86 Corolla',1983,1987],['Supra MK4',1993,2002],['Century',1967,2025]],
  nissan: [['Skyline GT-R',1969,2002],['Silvia',1964,2002],['Fairlady Z',1969,1978],['300ZX',1984,2000],['240SX',1989,1998],['Patrol',1951,2025,'suv'],['Figaro',1991,1991],['Stagea',1996,2007]],
  datsun: [['240Z',1969,1973],['260Z',1974,1974],['280Z',1975,1978],['510',1968,1973],['620',1972,1979,'truck'],['Fairlady',1959,1970],['280ZX',1978,1983]],
  honda: [['NSX',1990,2005],['S600',1964,1966],['S800',1966,1970],['CRX',1983,1991],['Integra',1985,2006],['Beat',1991,1996],['N600',1967,1972]],
  mazda: [['Cosmo',1967,1995],['RX-2',1970,1978],['RX-3',1971,1978],['RX-7',1978,2002],['RX-8',2003,2012],['Miata (classic)',1989,2005]],
  mitsubishi: [['Lancer Evolution',1992,2016],['3000GT',1990,2000],['Starion',1982,1989],['Pajero',1982,2021,'suv']],
  subaru: [['360',1958,1971],['BRAT',1978,1994,'truck'],['SVX',1991,1997],['Impreza 22B',1998,1998]],
  volkswagen: [['Beetle (classic)',1938,2003],['Type 2 Bus',1950,2013,'suv'],['Karmann Ghia',1955,1974],['Thing',1969,1983],['Scirocco',1974,2017],['Corrado',1988,1995]],
  'mercedes-benz': [['300SL Gullwing',1954,1963],['190SL',1955,1963],['Pagoda SL',1963,1971],['W123',1976,1986],['600 Grosser',1963,1981],['SLR McLaren',2003,2010],['CLK GTR',1998,1999],['190E',1982,1993]],
  bmw: [['2002',1968,1976],['507',1956,1959],['3.0 CSL',1971,1975],['M1',1978,1981],['Isetta',1955,1962],['E30 M3',1986,1991],['E9 3.0 CS',1968,1975]],
  'aston martin': [['DB4',1958,1963],['DB5',1963,1965],['DB6',1965,1971],['V8 Vantage (classic)',1977,1989],['DBS (classic)',1967,1972],['Lagonda',1976,1990],['One-77',2009,2012],['Valkyrie',2021,2024]],
  jaguar: [['E-Type',1961,1975],['XK120',1948,1954],['XK140',1954,1957],['XK150',1957,1961],['XJ220',1992,1994],['XJS',1975,1996],['Mark 2',1959,1967],['D-Type',1954,1957]],
  'alfa romeo': [['Spider (classic)',1966,1993],['GTV',1974,2005],['Giulia (classic)',1962,1978],['Montreal',1970,1977],['33 Stradale',1967,1969],['8C Competizione',2007,2010]],
  maserati: [['Ghibli (classic)',1967,1973],['Bora',1971,1978],['Merak',1972,1983],['Khamsin',1974,1982],['MC12',2004,2005],['3200 GT',1998,2002]],
  lotus: [['Esprit',1976,2004],['Elan',1962,1995],['Europa',1966,1975],['Seven',1957,1972],['Elise',1996,2021],['Exige',2000,2021],['Evora',2009,2021]],
  mclaren: [['F1',1992,1998],['P1',2013,2015],['Senna',2018,2019],['Speedtail',2020,2020],['MP4-12C',2011,2014],['Elva',2020,2021]],
  bugatti: [['Type 35',1924,1930],['Type 57',1934,1940],['EB110',1991,1995],['Veyron',2005,2015],['Chiron',2016,2024],['Divo',2019,2020],['Tourbillon',2026,2026]],
  'rolls-royce': [['Silver Ghost',1907,1926],['Phantom (classic)',1925,1991],['Silver Cloud',1955,1966],['Silver Shadow',1965,1980],['Corniche',1971,1995]],
  bentley: [['Continental R',1952,1955],['S1',1955,1959],['Turbo R',1985,1997],['Arnage',1998,2009],['Azure',1995,2009]],
  tesla: [['Roadster (2008)',2008,2012]],
  'land rover': [['Series I',1948,1958,'suv'],['Series II',1958,1971,'suv'],['Series III',1971,1985,'suv'],['Defender (classic)',1983,2016,'suv']],
  delorean: [['DMC-12',1981,1983]],
  'de tomaso': [['Pantera',1971,1992],['Mangusta',1967,1971]],
};

// Heavy and medium-duty truck codes (L8000, LT9513, FT900...) are not cars people collect.
const HEAVY = n => { const m = /^[A-Z]{1,4}-?(\d{3,4})[A-Z]?$/.exec(n); return !!m && (m[1].length === 4 ? +m[1] >= 4000 : +m[1] >= 700); };
// Anything else the database lacks for this brand, filled in once by the free AI and kept for 30 days.
async function aiExtras(env, make, have) {
  const prompt = `List production road car models by ${make} (any era, including classics and limited editions) that are NOT in this list: ${have.slice(0, 250).join(', ')}.
Only famous, real cars that were sold to the public; if unsure, leave it out. No concepts, race-only cars, one-offs or versions of models already listed. Up to 30.
Reply with JSON only: {"models":[{"model":"name","from":year,"to":year,"body":"car|suv|truck"}]}`;
  const text = env.AI && !env.GEMINI_API_KEY && !env.ANTHROPIC_API_KEY
    ? await env.AI.run(STREAM_MODEL, { messages: [{ role: 'user', content: prompt }], max_tokens: 1500, temperature: 0.1 }).then(aiText)
    : await askChain(env, prompt, null, true);
  const j = tryParse((/\{[\s\S]*\}/.exec(text) || [text])[0]);
  const now = new Date().getFullYear() + 1;
  return (j && Array.isArray(j.models) ? j.models : []).map(m => ({ model: String(m.model || '').trim().slice(0, 40), from: +m.from || 0, to: +m.to || 0, body: m.body }))
    .filter(m => m.model && !/concept|prototype|race|\bgt3\b|\bcup\b/i.test(m.model) && m.from >= 1885 && m.from <= now && (!m.to || (m.to >= m.from && m.to <= now)));
}
// Every version of each model (generations plus notable variants), made once by the free AI and kept for 30 days.
async function versionBatch(env, make, batch) {
  const prompt = `You are a car historian. For each ${make} model below, list its versions: every generation, plus well-known variants sold to the public (for example performance, lightweight, open-top or anniversary versions). Up to 8 per model, oldest first.
Rules: use the real names enthusiasts use (generation codes or official variant names). Never put years, engine sizes, colours or made-up names in a version name. Skip one-off customs and generic "Limited/Special Edition" packages. If you are not sure about a model's versions, give just one line for it with the model name.
Models (years sold): ${batch.map(m => `${m.model} ${m.yearFrom || '?'}-${m.yearTo || '?'}`).join('; ')}
Reply only with lines in this form, nothing else:
Model | Full version name | first year | last year`;
  const ask = env.AI && !env.GEMINI_API_KEY && !env.ANTHROPIC_API_KEY
    ? env.AI.run(STREAM_MODEL, { messages: [{ role: 'user', content: prompt }], max_tokens: 2500, temperature: 0.1 }).then(aiText)
    : askChain(env, prompt, null, true);
  const text = await Promise.race([ask, new Promise((_, no) => setTimeout(() => no(new Error('slow')), 25000))]);
  const now = new Date().getFullYear() + 1, byKey = new Map(batch.map(m => [norm(m.model), m])), out = new Map();
  for (const line of String(text).split('\n')) {
    const p = line.replace(/^[\s*\-\d.)]+/, '').split('|').map(x => x.trim().replace(/\*+/g, ''));
    if (p.length < 4) continue;
    const m = byKey.get(norm(p[0])); if (!m) continue;
    let name = p[1].slice(0, 48); const from = parseInt(p[2]) || 0, to = /present|today|now|current/i.test(p[3]) ? now - 1 : parseInt(p[3]) || from;
    if (!name || from < 1885 || from > now || to < from || to > now) continue;
    name = name.replace(/\s*[-–]\s*$/, '').replace(/\s+\d$/, '').trim();
    if (/\b(19|20)\d\d\b|\d\.\d\s*-?\s*l\b|\bversion \d|prototip|prototype|concept|factory model|r-gt|super trofeo|\\bgt3\\b|\\bchina\\b|capsule|\b(limited|special|classic|commemorative|dedicated|luxury|grand|1st|first|launch|latin american)\s+edition\b|^\w+ (limited|special|classic)$/i.test(name)) continue;
    if (!norm(name).includes(norm(m.model).split(' ')[0])) name = m.model + ' ' + name;
    const list = out.get(m) || []; if (list.length < 8 && !list.some(v => norm(v.model) === norm(name))) list.push({ ...m, model: name, base: m.model, yearFrom: from, yearTo: to, extra: undefined });
    out.set(m, list);
  }
  return out;
}
async function withVersions(env, ctx, make, models, cacheId) {
  const key = new Request('https://cardex-cache.local/vers/v5/' + encodeURIComponent(cacheId));
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const use = models.slice(0, 120), batches = [];
  for (let i = 0; i < use.length; i += 10) batches.push(use.slice(i, i + 10));
  const done = await Promise.all(batches.map(b => versionBatch(env, make, b).catch(() => null)));
  const found = new Map(); done.forEach(d => d && d.forEach((v, k) => found.set(k, v)));
  const out = [];
  for (const m of models) { const v = found.get(m); if (v && v.length) out.push(...v.sort((a, b) => b.yearFrom - a.yearFrom)); else out.push(m); }
  const ok = done.filter(Boolean).length >= Math.ceil(batches.length * 0.8);
  if (found.size) ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=' + (ok ? 2592000 : 900) } })));
  return out;
}
async function dbSearch(query, ctx, env) {
  let q = norm(query);
  for (const [k, v] of Object.entries(NICK)) if (q === k || q.startsWith(k + ' ')) { q = v + q.slice(k.length); break; }
  const makes = [...new Set([...(await allMakes(ctx)), ...Object.keys(CLASSICS).map(titleCase)])];
  // longest make name that the query starts with ("land rover defender" -> Land Rover)
  let make = null;
  for (const m of makes) { const n = norm(m); if ((q === n || q.startsWith(n + ' ')) && (!make || n.length > norm(make).length)) make = m; }
  if (!make) return { matched: false };
  const rest = q.slice(norm(make).length).trim();
  const key = norm(make), now = new Date().getFullYear() + 1;

  const cacheKey = new Request('https://cardex-cache.local/vpic-make/v4/' + encodeURIComponent(key));
  let models;
  const hit = await caches.default.match(cacheKey);
  if (hit) models = await hit.json();
  else {
    const base = VPIC + 'GetModelsForMakeYear/make/' + encodeURIComponent(make);
    const [cars, mpvs, trucks] = await Promise.all(['passenger car', 'multipurpose passenger vehicle (mpv)', 'truck'].map(t =>
      cachedJson(base + '/vehicletype/' + encodeURIComponent(t) + '?format=json', ctx).catch(() => ({ Results: [] }))));
    const byName = new Map();
    const add = (list, body) => (list.Results || []).forEach(r => {
      const name = String(r.Model_Name || '').replace(/\s+/g, ' ').trim();
      if (!name || JUNK.test(name) || GENERIC.test(name) || /super duty$/i.test(name)) return;
      if (HEAVY(name)) return;
      const k = norm(name);
      if (!byName.has(k)) byName.set(k, { make: titleCase(make), model: name, body, years: [] });
    });
    add(cars, ''); add(mpvs, 'suv'); add(trucks, 'truck');
    // Which years each model was sold: sample every other year (stays within the free plan's request limit).
    const years = [];
    for (let y = now; y >= 1981; y -= 2) years.push(y);
    if (!years.includes(1981)) years.push(1981);
    const perYear = await Promise.all(years.map(y => cachedJson(base + '/modelyear/' + y + '?format=json', ctx).then(j => [y, j]).catch(() => [y, { Results: [] }])));
    for (const [y, j] of perYear) for (const r of (j.Results || [])) { const m = byName.get(norm(String(r.Model_Name || ''))); if (m) m.years.push(y); }
    models = [...byName.values()].filter(m => m.years.length).map(m => {
      const from = Math.min(...m.years), to = Math.max(...m.years);
      return { make: m.make, model: m.model, body: m.body, yearFrom: from === 1981 ? 1981 : from - 1, yearTo: Math.min(to, now) };
    });
    ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(models), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=2592000' } })));
  }
  models = models.slice();
  const seen = new Set(models.map(m => norm(m.model)));
  const push = (model, from, to, body) => { const k = norm(model); if (!k || seen.has(k)) return; seen.add(k);
    models.push({ make: titleCase(make), model, body: body === 'suv' || body === 'truck' ? body : '', yearFrom: from || 0, yearTo: Math.min(to || from || 0, now), extra: true }); };
  for (const [m, a, b, body] of (CLASSICS[key] || [])) push(m, a, b, body);
  // AI fill-in: read from cache; if missing, build it in the background so the next search has it.
  const xKey = new Request('https://cardex-cache.local/vpic-extra/v2/' + encodeURIComponent(key));
  const xHit = await caches.default.match(xKey);
  if (xHit) (await xHit.json()).forEach(m => push(m.model, m.from, m.to, m.body));
  else if (env && !rest) ctx.waitUntil(aiExtras(env, titleCase(make), [...seen]).then(list =>
    caches.default.put(xKey, new Response(JSON.stringify(list), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=' + (list.length ? 2592000 : 3600) } }))).catch(() => {}));
  models.sort((a, b) => b.yearTo - a.yearTo || (b.yearTo - b.yearFrom) - (a.yearTo - a.yearFrom) || a.model.localeCompare(b.model));
  const words = rest ? rest.split(' ') : [];
  let results = words.length ? models.filter(m => { const n = norm(m.model); return words.every(w => n.includes(w)); }) : models;
  // Show every version (generations and variants), not just one card per model.
  // A brand search lists the base models; naming a model (e.g. "lambo countach") lists every version of it.
  if (env && words.length && results.length) results = await withVersions(env, ctx, titleCase(make), results, key + '|' + results.map(m => norm(m.model)).sort().join(',')).catch(() => results);
  if (words.length) results = results.filter(m => { const n = norm(m.base || m.model); return words.every(w => n.includes(w)) || words.every(w => norm(m.model).includes(w)); });
  return { matched: true, make: titleCase(make), query: rest, results, source: 'NHTSA' };
}
function titleCase(s) { return String(s).toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/\bBmw\b/, 'BMW').replace(/\bGmc\b/, 'GMC').replace(/\bMini\b/, 'MINI').replace(/-Benz/, '-Benz').replace(/\bAmc\b/, 'AMC').replace(/^Delorean$/, 'DeLorean'); }


// ---------- provider chain ----------
// Providers that just ran out are skipped for a while so players don't wait on them.
const restUntil = {};
const resting = id => (restUntil[id] || 0) > Date.now();
const rest = (id, ms) => { restUntil[id] = Date.now() + ms; };
async function askChain(env, prompt, image, long, meta = {}) {
  const chain = [];
  if (env.ANTHROPIC_API_KEY) chain.push(['claude', () => askClaude(env, prompt, image, long)]);
  if (env.GEMINI_API_KEY) chain.push(['gemini', () => askGemini(env, prompt, image, long, null, meta)]);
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
      if (t && String(t).trim()) { if (id !== 'gemini') meta.model = id; return t; }
      throw new Error(id + ' returned nothing');
    } catch (e) {
      lastErr = e;
      // Out of free uses. Cloudflare's limit is daily (skip 10 min); the others are mostly per minute (skip 1 min).
      if (e && e.status === 429) { busy = true; rest(id, id === 'cf' ? 10 * 60 * 1000 : 60 * 1000); }
      else rest(id, 20 * 1000);                                               // other hiccup: skip briefly
    }
  }
  if (busy) throw Object.assign(new Error('all free AI is used up for now'), { status: 429 });
  throw lastErr || new Error('no AI available');
}
const httpErr = async (name, res) => Object.assign(new Error(name + ' ' + res.status + ' ' + (await res.text()).slice(0, 200)), { status: res.status });

// Google Gemini (free tier from aistudio.google.com). Uses Google's "latest Flash" names so it keeps working as models change.
// Every Gemini model has its own free daily allowance, so Cardex rotates through all of them (best first)
// and remembers which ones are used up so it doesn't keep asking them.
// Lite models first: they answer in about a second, identify cars accurately and allow 500 scans a day each.
// The Flash models are slower (they think first) and allow only 20 a day, so they're the backup.
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest',
  'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-flash-latest'];
// Gemma runs on the same free Google key with a far bigger allowance (about 14,400 a day). It's slower and a bit
// worse at spotting photos of screens, so for scans it's the last resort when every Gemini model is used up.
// For text jobs (search, specs, versions) it goes FIRST, so those stop eating the scan allowance.
const GEMMA_MODELS = ['gemma-3-27b-it', 'gemma-3-12b-it'];
const gemRest = {}, gemWhy = {};
// Ask Google which Gemma models this key can use (biggest first), instead of guessing names. Remembered for 6 hours.
let gemmaList = null, gemmaAt = 0;
async function gemmaModels(env) {
  if (gemmaList && Date.now() - gemmaAt < 6 * 3600e3) return gemmaList;
  const key = new Request('https://cardex-cache.local/gemma-models-v1');
  try { const h = await caches.default.match(key); if (h) { gemmaList = await h.json(); gemmaAt = Date.now(); return gemmaList; } } catch {}
  let list = [];
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': env.GEMINI_API_KEY } });
    if (r.ok) {
      const j = await r.json();
      const size = n => +((/(\d+)b/i.exec(n) || [])[1] || 0), ver = n => parseFloat((/gemma-(\d+(?:\.\d+)?)/i.exec(n) || [])[1] || 0);
      list = (j.models || []).filter(m => /^models\/gemma/i.test(m.name) && (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => m.name.replace(/^models\//, '')).filter(n => size(n) >= 4)   // tiny ones aren't good enough at cars
        .sort((a, b) => ver(b) - ver(a) || size(b) - size(a)).slice(0, 3);
    }
  } catch {}
  if (!list.length) list = GEMMA_MODELS;
  gemmaList = list; gemmaAt = Date.now();
  try { await caches.default.put(key, new Response(JSON.stringify(list), { headers: { 'cache-control': 'public, max-age=21600' } })); } catch {}
  return list;
}
// Used-up models are remembered for every scan (not just this one), so nobody waits on them.
const restKey = m => new Request('https://cardex-cache.local/gemrest/' + m);
async function gemResting(m) { if ((gemRest[m] || 0) > Date.now()) return true; const h = await caches.default.match(restKey(m)); if (!h) return false; const [u, why] = (await h.text()).split('|'); const until = +u || 0; gemRest[m] = until; gemWhy[m] = why || 'busy'; return until > Date.now(); }
async function gemSetRest(ctx, m, ms, why = 'busy') { const until = Date.now() + ms; gemRest[m] = until; gemWhy[m] = why; try { await caches.default.put(restKey(m), new Response(String(until) + '|' + why, { headers: { 'cache-control': 'public, max-age=' + Math.ceil(ms / 1000) } })); } catch {} }
async function askGemini(env, prompt, image, long, ctx, meta = {}) {
  const all = [...new Set([env.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean))];
  const gemma = [...new Set([env.GEMMA_MODEL, ...(await gemmaModels(env))].filter(Boolean))];
  const models = image ? [...all, ...gemma] : [...gemma, ...all.filter(m => /lite/.test(m))];
  const parts = [{ text: prompt }];
  const gemmaPrompt = prompt + '\nBe strict about screens: if the car could be on a monitor, laptop, TV, phone or printed page, set screen_or_print to true.\nReply with the JSON object only, no other text.';
  if (image) parts.push({ inline_data: { mime_type: 'image/jpeg', data: image } });
  let last;
  for (const model of models) {
    if (await gemResting(model)) continue;
    let res;
    try { res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', ...(!image && /^gemma/.test(model) ? { signal: AbortSignal.timeout(15000) } : {}),   // text: if Gemma is slow, use a fast model instead
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify(/^gemma/.test(model)
        ? { contents: [{ role: 'user', parts: [{ text: image && /screen_or_print/.test(prompt) ? gemmaPrompt : prompt }, ...parts.slice(1)] }], generationConfig: { temperature: 0.2, maxOutputTokens: long ? 6000 : 2500 } } // Gemma has no JSON mode
        : { contents: [{ role: 'user', parts }], generationConfig: { temperature: 0.2, maxOutputTokens: long ? 6000 : 2500, ...(/JSON/.test(prompt) ? { responseMimeType: 'application/json' } : {}) } }),   // JSON mode only when the prompt asks for JSON (version lists use plain lines)
    }); } catch (e) { last = e; continue; }
    if (res.status === 404) { await gemSetRest(ctx, model, 6 * 3600e3, 'unavailable'); last = await httpErr('gemini', res); continue; } // not available on this key
    if (res.status === 400) { last = await httpErr('gemini', res); if (/^gemma/.test(model)) await gemSetRest(ctx, model, 600e3, 'error'); continue; }
    if (res.status === 429) {
      const t = await res.text();
      // a daily limit is used up until Google resets it; a per-minute limit clears in a minute
      await gemSetRest(ctx, model, /PerDay/i.test(t) ? 3 * 3600e3 : 60e3, /PerDay/i.test(t) ? 'daily' : 'minute');
      last = Object.assign(new Error('gemini quota'), { status: 429 }); continue;
    }
    if (res.status >= 500) { await gemSetRest(ctx, model, 60e3, 'overloaded'); last = await httpErr('gemini', res); continue; } // overloaded: try another
    if (!res.ok) throw await httpErr('gemini', res);
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
    if (text) { meta.model = model; return text; }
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
