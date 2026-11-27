// Cardex scan proxy: a Cloudflare Worker that keeps your Anthropic API key secret.
// The app sends a photo here; the Worker asks Claude to identify the car and returns JSON.
//
// Settings (Cloudflare dashboard > your Worker > Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY  (secret, required)  your key from console.anthropic.com
//   ALLOWED_ORIGIN     (text, recommended) e.g. https://duckkyinc.github.io  so only your site can use it
//   MODEL              (text, optional)    defaults to claude-sonnet-5-5

const PROMPT = hint => `You are the recognition engine of Cardex, an app where people photograph real cars to collect them.
Identify the main car in the photo as precisely as you can (make, model, generation, likely model year or year range, trim if visible).${hint ? `\nThe user says this car is: "${hint.slice(0, 120)}". Trust that unless the photo clearly contradicts it.` : ''}
Reply with ONLY one JSON object, no other text:
{"is_car":true,"make":"Toyota","model":"Supra","year":"1998","trim":"Turbo","body":"Coupe","engine":"3.0L twin-turbo I6","hp":320,"drivetrain":"RWD","topSpeed":155,"zeroTo60":4.6,"origin":"Japan","msrpNew":40000,"value":95000,"rarity":"epic","color":"Red","fact":"One short fun fact.","confidence":"high"}
Rules: msrpNew = original US base price in USD for that year (number). value = typical current US market value in USD for that car in average condition (number). hp, topSpeed (mph), zeroTo60 (seconds) are numbers or null.
rarity is one of common, uncommon, rare, epic, legendary: everyday commuter cars are common; enthusiast or older cars uncommon; sports cars and classics rare; supercars and sought-after icons epic; hypercars, one-offs and museum pieces legendary.
confidence is high, medium or low. If there is no car in the photo, reply {"is_car":false,"reason":"short reason"}.`;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allowed === '*' ? '*' : allowed,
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

    let image, hint;
    try {
      ({ image, hint } = await request.json());
    } catch { return reply({ error: 'bad json' }, 400); }
    if (typeof image !== 'string' || image.length < 100 || image.length > 4_000_000) return reply({ error: 'bad image' }, 400);

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: env.MODEL || 'claude-sonnet-5-5',
        max_tokens: 800,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
            { type: 'text', text: PROMPT(typeof hint === 'string' ? hint : '') },
          ],
        }],
      }),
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
