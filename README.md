# FocusFeed — Custom YouTube Interest Feed (Chrome Extension)

**FocusFeed** transforms your actual `youtube.com` experience into a strict, distraction-free feed driven purely by your chosen **Focus Profiles** (for example: *Sales, Digital Marketing & D2C Brands*), without altering your YouTube account history.

## What It Does

- **Replaces the YouTube Homepage Feed** with fresh, relevant videos fetched directly for your active Focus Profile's topics & pinned favorite channels — using unauthenticated (`credentials: 'omit'`) requests so your personal YouTube history is never polluted.
- **Instant Switchable Focus Profiles** — Switch between *Sales, Digital Marketing & D2C*, *AI Engineering*, *Fitness*, or any custom profile in 1 click (or click **Pause Focus** to instantly return to normal YouTube).
- **Smart Hybrid Relevance Engine (Zero API Keys Required)** — Combines exact topic matching, practitioner domain vocabulary expansion (e.g. Sales → cold outreach, closing, discovery; D2C → Meta ads, ROAS, CRO, LTV, Shopify), duration bounds, and keyword/channel blocklists.
- **Optional AI Relevance Curator (Vertex AI First-Class)** — Connect **Google Vertex AI** (Gemini 2.5 Pro/Flash, Gemini 3 preview models, and Vertex Model Garden partner models via Service Account JSON with automatic Web Crypto OAuth2 refresh, Vertex AI Express API Key, or `gcloud` Bearer token), Google AI Studio, OpenAI, or local Ollama to strictly score every video against your custom Focus Goal (with local caching) and auto-generate new Focus Profiles from a 1-sentence goal.
- **Watch Page Focus Shield** — Filters off-topic rabbit-hole recommendations out of the watch sidebar and fills "On-Topic Next Up" with videos from your active Focus Profile (or hides the sidebar completely in Zen Watch Mode).
- **Distraction Shield** — Hides YouTube Shorts (with a gentle Focus Interstitial on `/shorts/...`), hides end-screen overlays, optionally hides comments, and adds a 1-click **"+ Add search to Profile"** button on YouTube search pages.
- **Built-in Local Focus Queue & 1-Click Card Actions** — Hover any video card on your Focus Feed to **Add to Queue**, **Pin Channel**, or **Block Channel** immediately.

---

## How to Install

### Zen Browser (Firefox / Gecko)

The Zen Browser build lives in `dist/zen/` and is also packaged as `dist/focusfeed-zen.xpi`.

**Option A — Quick Install (Works immediately on any Zen build):**
1. In Zen Browser, open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `c:\Users\kachi\Downloads\YouTubeFeedUpdater\dist\zen\manifest.json` (or `dist\focusfeed-zen.xpi`).
4. Click the **FocusFeed** icon in the toolbar; if prompted to allow access on `youtube.com`, click **Allow**, then open [youtube.com](https://www.youtube.com/).
   *(Note: Temporary add-ons unload when Zen closes.)*

**Option B — Permanent Install in Zen Browser:**
1. Open `about:config` in Zen Browser → accept the prompt → search `xpinstall.signatures.required` → toggle it to **`false`**.
2. Open `about:addons` → click the gear icon (⚙️) → **Install Add-on From File…** → select `c:\Users\kachi\Downloads\YouTubeFeedUpdater\dist\focusfeed-zen.xpi`.
3. Open the **FocusFeed** popup once and click **Allow** on the YouTube access banner (Gecko MV3 requires a 1-click site permission grant).

*(If your Zen release build enforces Mozilla signing even with `xpinstall.signatures.required = false`, you can self-sign `dist/zen/` for free as an unlisted personal add-on via Mozilla's `web-ext sign --source-dir dist/zen --channel unlisted` and install the signed `.xpi` permanently.)*

To rebuild `dist/zen/` and `dist/focusfeed-zen.xpi` after editing any source file:
```powershell
node scripts/build-zen.mjs
```

---

### Google Chrome / Brave / Edge / Arc (Takes 30 Seconds)

1. Open `chrome://extensions/`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select this folder: `c:\Users\kachi\Downloads\YouTubeFeedUpdater`.
5. Pin **FocusFeed** in your browser toolbar, then open [youtube.com](https://www.youtube.com/)!

> Your starter profile (**🚀 Sales, Digital Marketing & D2C**) is already pre-configured and active out of the box.

---

## Customizing Your Interests & Optional AI Filtering

- **Quick edits on YouTube:** Use the **"+ Add interest topic..."** input directly on your YouTube homepage Focus Bar, or click the **FocusFeed** toolbar icon to add/remove topics and switch profiles.
- **Full Profile Studio:** Click **⚙️ Edit Profile** on YouTube (or **Profile Studio** in the popup) to:
  - Create multiple Focus Profiles or start from templates.
  - Pin favorite creators (`@handle`, channel URL, or channel name).
  - Customize blocked keywords, blocked channels, freshness window, video length filters, and sidebar behavior.
  - Optionally enable the **✨ AI Relevance Curator** (Gemini / OpenAI / Ollama) for ultra-strict filtering and AI profile generation.
  - Export/import your profiles as JSON.

---

## Running Tests

```powershell
node tests/run-tests.mjs
```
