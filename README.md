# Cardex

Photograph real cars and collect them. Cardex identifies the make, model and year, shows specs and an estimated price, and adds the car to your collection.

- **Camera:** live viewfinder; toys, die-cast models and photos of screens are rejected.
- **Collection:** paged grid with real car photos (from Wikipedia), filter, sort and multi-select delete.
- **Search:** look up any car, even a vague description, and tap a result for specs and price.
- **Accounts:** username and password only (no email). Usernames are letters, numbers and _ only, with no swears, slurs or duplicates (`worker/names.js`). Your collection syncs to any phone, and other players can look up your profile. Personal photos stay private.
- **Install as an app:** works on iPhone (Safari → Share → Add to Home Screen, with in-app instructions) and Android (one-tap Install).
- **Catch map:** optional (off by default). Turn on “Save catch location” in the Camera tab to pin catches on a private map in the Map tab. Locations never appear on public profiles.
- **Free car check:** a TensorFlow.js model on the phone rejects shots with no car before anything is sent to the AI.

- **Website:** `index.html` is the download page (features, rarity tiers, install steps, QR code for computers).
- **App:** the web app itself lives in `app/` and is hosted on GitHub Pages. It installs to your home screen and your collection is saved on your phone.
- **Free AI stack:** scans use the best free AI that has uses left, in this order: Gemini → Mistral → Groq → Cloudflare Workers AI (always on) → OpenRouter. Add any of their free keys as Cloudflare secrets (`GEMINI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`) and they join automatically.
- **Search:** brands and models come from the free NHTSA government database; descriptions use the AI stack.
- **Scanning and search:** a small Cloudflare Worker (`worker/worker.js`) sends the photo to Claude. Your Anthropic API key stays in the Worker and never appears in the app.

## Setup

### 1. Turn on GitHub Pages
In this repo, open **Settings → Pages**. Under **Source** choose **Deploy from a branch**, pick `main` and `/ (root)`, and save. The site will be at `https://duckkyinc.github.io/cardex/`.

### 2. Get an Anthropic API key
Sign in at [console.anthropic.com](https://console.anthropic.com), add credit, and create an API key. Set a monthly spend limit there too. Each scan or search costs about a cent.

### 3. Deploy the Worker
Use the Cloudflare dashboard (free account):
1. Go to **Workers & Pages → Create → Create Worker**, name it `cardex-scan`, and deploy.
2. Click **Edit code**, replace everything with the contents of `worker/worker.js`, add a second file named `names.js` with the contents of `worker/names.js` (the username rules), and deploy.
3. Under **Settings → Variables and Secrets**, add:
   - `ANTHROPIC_API_KEY` as a **Secret** with your key
   - `ALLOWED_ORIGIN` as **Text**: `https://duckkyinc.github.io`
4. Under **Storage & Databases → KV**, create a namespace called `CARDEX`. Then in your Worker go to **Settings → Bindings → Add → KV namespace**, set the variable name to `CARDEX` and pick that namespace.
5. Copy the Worker's URL (like `https://cardex-scan.yourname.workers.dev`).

Or with the command line: `cd worker && npx wrangler kv namespace create CARDEX` (paste the id into `wrangler.toml`), then `npx wrangler deploy && npx wrangler secret put ANTHROPIC_API_KEY`.

### 4. Connect the app
Edit `app/config.js` and paste the Worker URL into `workerUrl`. Commit, and Pages will redeploy within a minute.

### 5. Install on your phone
Open the site on your phone. On iPhone, use Safari: **Share → Add to Home Screen**. On Android, use Chrome: **⋮ → Add to Home screen**.

## Files
| File | What it is |
| --- | --- |
| `index.html` | Download / install page |
| `app/index.html` | The whole app: camera, collection, map, search, profiles |
| `app/config.js` | Your Worker URL |
| `manifest.webmanifest`, `icons/` | Home-screen icon and name |
| `sw.js` | Lets the app open offline |
| `worker/` | The Cloudflare server: AI scans and search, accounts, collections, profiles |

Prices are AI estimates, not quotes.
