# Cardex

Photograph real cars and collect them. Cardex identifies the make, model and year, shows specs and an estimated price, and adds the car to your collection.

- **Camera:** live viewfinder; toys, die-cast models and photos of screens are rejected.
- **Collection:** paged grid with real car photos (from Wikipedia), filter, sort and multi-select delete.
- **Search:** look up any car, even a vague description, and tap a result for specs and price.

- **App:** a static web app (`index.html`) hosted on GitHub Pages. It installs to your home screen and your collection is saved on your phone.
- **Scanning and search:** a small Cloudflare Worker (`worker/worker.js`) sends the photo to Claude. Your Anthropic API key stays in the Worker and never appears in the app.

## Setup

### 1. Turn on GitHub Pages
In this repo, open **Settings → Pages**. Under **Source** choose **Deploy from a branch**, pick `main` and `/ (root)`, and save. The site will be at `https://duckkyinc.github.io/cardex/`.

### 2. Get an Anthropic API key
Sign in at [console.anthropic.com](https://console.anthropic.com), add credit, and create an API key. Set a monthly spend limit there too. Each scan or search costs about a cent.

### 3. Deploy the Worker
Use the Cloudflare dashboard (free account):
1. Go to **Workers & Pages → Create → Create Worker**, name it `cardex-scan`, and deploy.
2. Click **Edit code**, replace everything with the contents of `worker/worker.js`, and deploy.
3. Under **Settings → Variables and Secrets**, add:
   - `ANTHROPIC_API_KEY` as a **Secret** with your key
   - `ALLOWED_ORIGIN` as **Text**: `https://duckkyinc.github.io`
4. Copy the Worker's URL (like `https://cardex-scan.yourname.workers.dev`).

Or with the command line: `cd worker && npx wrangler deploy && npx wrangler secret put ANTHROPIC_API_KEY`.

### 4. Connect the app
Edit `config.js` and paste the Worker URL into `workerUrl`. Commit, and Pages will redeploy within a minute.

### 5. Install on your phone
Open the site on your phone. On iPhone, use Safari: **Share → Add to Home Screen**. On Android, use Chrome: **⋮ → Add to Home screen**.

## Files
| File | What it is |
| --- | --- |
| `index.html` | The whole app: scanner, results, collection |
| `config.js` | Your Worker URL |
| `manifest.webmanifest`, `icons/` | Home-screen icon and name |
| `sw.js` | Lets the app open offline |
| `worker/` | The scan proxy for Cloudflare |

Prices are AI estimates, not quotes.
