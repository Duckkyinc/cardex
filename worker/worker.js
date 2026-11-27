// Cardex proxy: a Cloudflare Worker that keeps your Anthropic API key secret.
// mode "scan": the app sends a photo; Claude checks it's a real car and identifies it.
// mode "search": the app sends a text query; Claude returns matching cars.
//
// Settings (Cloudflare dashboard > your Worker > Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY  (secret, required)  your key from console.anthropic.com
//   ALLOWED_ORIGIN     (text, recommended) e.g. https://duckkyinc.github.io  so only your site can use it
//   MODEL              (text, optional)    defaults to claude-sonnet-5-5

const FIELDS = `{"make":"Toyota","model":"Supra","year":"1998","trim":"Turbo","body":"coupe","paint":"#c8102e","color":"Red","engine":"3.0L twin-turbo I6","hp":320,"drivetrain":"RWD","topSpeed":155,"zeroTo60":4.6,"origin":"Japan","msrpNew":40000,"value":95000,"rarity":"epic","fact":"One short fun fact.","wiki":"Toyota Supra"}`;
const RULES = `Field rules: body is one of sedan, coupe, hatchback, suv, truck, van, convertible, supercar, wagon. paint is a hex colour. msrpNew = original US base price in USD (number). value = typical current US market value in USD in average condition (number). hp, topSpeed (mph), zeroTo60 (seconds) are numbers or null. rarity: common = everyday cars; uncommon = enthusiast or older cars; rare = sports cars and classics; epic = supercars and sought-after icons; legendary = hypercars, one-offs, museum pieces. wiki = the exact title of the English Wikipedia article for this model or generation.`;
const SCAN = h => `You are the recognition engine of Cardex, a game where people collect cars by photographing real ones in person.
Step 1, anti-cheat. Decide whether this photo shows a REAL, FULL-SIZE vehicle photographed in person. Reject it if the car is a toy, die-cast, scale model, model kit, LEGO, RC car or keychain (judge scale against the surroundings: fingers, tables, carpet, shelves, packaging; very shallow depth of field; plastic sheen; simplified details), or if the photo is of a screen, monitor, TV, phone, printed photo, poster, magazine or billboard (pixel grid, moiré, bezels, screen glare, paper edges), or a video-game render, drawing or AI image. When genuinely in doubt, reject.
If rejected reply ONLY: {"is_car":false,"kind":"toy|screen|print|render|none","reason":"short friendly reason"}
Step 2. Otherwise identify the main car as precisely as you can (make, model, generation, likely year, trim if visible). paint = the car's actual colour in the photo.${h ? `\nThe player says this car is: "${h.slice(0, 120)}". Trust that unless the photo clearly contradicts it.` : ''}
Reply ONLY one JSON object: {"is_car":true,"confidence":"high|medium|low",${FIELDS.slice(1)}
${RULES}`;
const SEARCH = q => `You are the car encyclopedia of Cardex. The user searched: "${q.slice(0, 120)}". It may be partial, misspelled or vague (for example "lambo", "that old ford mustang", "blue 90s japanese sports car"). Return up to 8 real production cars that best match, most likely first. If the query names one specific car, start with it and follow with its other generations, close variants and similar rivals. paint = that car's most iconic colour.
Reply ONLY one JSON object: {"results":[${FIELDS}]}
${RULES}`;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allowed,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type',
      'Vary': 'Origin',
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'POST') return reply({ error: 'POST only' }, 405);
    if (allowed !== '*' && origin !== allowed) return reply({ error: 'origin not allowed' }, 403);
    if (!env.ANTHROPIC_API_KEY) return reply({ error: 'ANTHROPIC_API_KEY is not set' }, 500);

    let body;
    try { body = await request.json(); } catch { return reply({ error: 'bad json' }, 400); }

    let content, maxTokens;
    if (body.mode === 'search') {
      const q = typeof body.query === 'string' ? body.query.trim() : '';
      if (!q) return reply({ error: 'empty query' }, 400);
      content = [{ type: 'text', text: SEARCH(q) }];
      maxTokens = 3500;
    } else {
      const { image, hint } = body;
      if (typeof image !== 'string' || image.length < 100 || image.length > 4_000_000) return reply({ error: 'bad image' }, 400);
      content = [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
        { type: 'text', text: SCAN(typeof hint === 'string' ? hint : '') },
      ];
      maxTokens = 900;
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.MODEL || 'claude-sonnet-5-5', max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
    });
    if (res.status === 429) return reply({ error: 'rate limited' }, 429);
    if (!res.ok) return reply({ error: 'upstream ' + res.status, detail: (await res.text()).slice(0, 300) }, 502);

    const data = await res.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const m = text.match(/\{[\s\S]*\}/);
    try { return reply(JSON.parse(m ? m[0] : text)); }
    catch { return reply({ error: 'could not parse model reply' }, 502); }
  },
};
