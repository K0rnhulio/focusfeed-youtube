# FocusFeed — Custom YouTube Interest Feed (Zen Browser / Firefox & Chrome)

**FocusFeed** transforms your actual `youtube.com` experience into a strict, distraction-free feed driven purely by your chosen **Focus Profiles** (for example: *Sales, Digital Marketing & DTC/D2C Brands*), without altering your YouTube account history.

## What It Does

- **Replaces the YouTube Homepage Feed** with fresh, relevant videos fetched directly via same-origin YouTube InnerTube JSON requests (`credentials: 'omit'`), so your personal YouTube history is never polluted and EU/VPN cookie-consent walls never break your feed.
- **Instant Switchable Focus Profiles** — Switch between *Sales, Digital Marketing & D2C*, *AI Engineering*, *Fitness*, or any custom profile in 1 click (or click **Pause Focus** to instantly return to normal YouTube).
- **Target Region & Official YouTube Channel Country Filter** — Targets US/UK/CA/AU/Global English search (`gl` / `hl`), blocks non-Latin scripts and Hinglish/India-market terms, and checks each channel's **official YouTube `/about` Country** (with a persistent 30-day local cache) to strictly exclude India-located channels even when their titles are 100% English.
- **Smart Hybrid Relevance Engine + Instant 2-Stage Rendering** — Renders your filtered Smart Hybrid feed in ~1.5 seconds (combining topic matching, domain vocabulary expansion, duration bounds, retail-haul protection, and blocklists), then smoothly refines it in the background when AI curation is enabled.
- **First-Class Google Vertex AI & LLM Curator (Optional)** — Connect **Google Vertex AI** (`gemini-3-flash-preview`, `gemini-3.1-pro-preview`, `gemini-3.1-flash-lite`, plus Vertex Model Garden partner models via **Vertex AI Express API Key**, **GCP Service Account JSON** with automatic Web Crypto RS256 OAuth2 refresh, or `gcloud` Bearer token), Google AI Studio, OpenAI, or local Ollama to strictly score videos against your Focus Goal and auto-generate profiles from a 1-sentence goal.
- **Watch Page Focus Shield** — Filters off-topic recommendations (including India-located channels) out of the watch sidebar and fills **"On-Topic Next Up"** with videos from your active Focus Profile, or hides the sidebar completely in Zen Watch Mode.
- **Distraction Shield** — Hides YouTube Shorts (with a gentle Focus Interstitial on `/shorts/...`), hides end-screen overlays, optionally hides comments, and adds a 1-click **"+ Add search to Profile"** button on YouTube search pages.
- **Built-in Local Focus Queue & 1-Click Card Actions** — Hover any video card on your Focus Feed to **Add to Queue**, **Pin Channel**, or **Block Channel** immediately.

---

## How to Install

### Zen Browser (Firefox / Gecko)

Download the latest `focusfeed-zen.xpi` from [GitHub Releases](https://github.com/K0rnhulio/focusfeed-youtube/releases/latest) — or build it locally with `npm run build:zen` (outputs `dist/zen/` and `dist/focusfeed-zen.xpi`).

**Option A — Quick Install (Works immediately on any Zen build):**
1. In Zen Browser, open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `dist/zen/manifest.json` (or `focusfeed-zen.xpi`).
4. Click the **FocusFeed** icon in the toolbar; if prompted to allow access on `youtube.com`, click **Allow**, then open [youtube.com](https://www.youtube.com/).
   *(Note: Temporary add-ons unload when Zen closes.)*

**Option B — Permanent Install in Zen Browser:**
1. Open `about:config` in Zen Browser → accept the prompt → search `xpinstall.signatures.required` → toggle it to **`false`**.
2. Open `about:addons` → click the gear icon (⚙️) → **Install Add-on From File…** → select `focusfeed-zen.xpi`.
3. Open the **FocusFeed** popup once and click **Allow** on the YouTube access banner (Gecko MV3 requires a 1-click site permission grant).

*(If your Zen release build enforces Mozilla signing even with `xpinstall.signatures.required = false`, you can self-sign `dist/zen/` for free as an unlisted personal add-on via Mozilla's `web-ext sign --source-dir dist/zen --channel unlisted` and install the signed `.xpi` permanently.)*

---

### Google Chrome / Brave / Edge / Arc (Takes 30 Seconds)

1. Open `chrome://extensions/`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the repository root folder (where `manifest.json` lives).
5. Pin **FocusFeed** in your browser toolbar, then open [youtube.com](https://www.youtube.com/)!

> Your starter profile (**🚀 Sales, Digital Marketing & D2C**) is already pre-configured and active out of the box.

---

## Customizing Your Interests & Vertex AI Setup

- **Quick edits on YouTube:** Use the **"+ Add interest topic..."** input directly on your YouTube homepage Focus Bar, or click the **FocusFeed** toolbar icon to add/remove topics and switch profiles.
- **Full Profile Studio:** Click **⚙️ Edit Profile** on YouTube (or **Profile Studio** in the popup) to:
  - Create multiple Focus Profiles or start from templates.
  - Pin favorite creators (`@handle`, channel URL, or channel name).
  - Configure Target Search Region (`US` / `UK` / `CA` / `AU` / `Global`), English-only mode, India channel country exclusion, freshness window, video length filters, and watch sidebar behavior.
  - Enable the **✨ AI Relevance Curator**: select **Google Vertex AI**, choose **Vertex AI API Key (Express / Global)** (or load a **GCP Service Account JSON** file), pick `gemini-3-flash-preview` / `gemini-3.1-pro-preview` / `gemini-3.1-flash-lite`, and click **Test Connection** → **Save AI Settings**.
  - Export/import your profiles as JSON.

---

## Development & Tests

```bash
# Build Zen Browser unpacked folder (dist/zen) and package (dist/focusfeed-zen.xpi)
npm run build:zen

# Run full unit + live YouTube InnerTube & channel country verification suite
npm test
```
