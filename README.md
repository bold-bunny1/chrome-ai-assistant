<div align="center">

<img src="assets/icon128.png" alt="Multi-AI Instant Answer Logo" width="88" height="88" />

# Multi-AI Instant Answer

**Capture any window, screen, or tab — or double-click any question — and get instant, floating AI answers with automatic multi-provider failover.**

[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4F46E5?style=flat-square&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-4285F4?style=flat-square&logo=googlechrome&logoColor=white)](manifest.json)
[![Version](https://img.shields.io/badge/version-1.0.0-6366F1?style=flat-square)](manifest.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero%20(vanilla%20JS)-16A34A?style=flat-square)](package.json)
[![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[Features](#-key-features) • [How It Works](#-how-it-works) • [Providers](#-supported-ai-providers) • [Install](#-quick-start) • [Security](#-privacy--security) • [Tests](#-running-checks)

</div>

---

> **No new tabs. No page redirects. No single-provider outages.**  
> Powered by **Google Gemini**, **Groq**, **Cerebras**, and **OpenRouter** with bring-your-own API keys stored strictly in `chrome.storage.local`.

<!-- Replace with a short 5–10s GIF of Alt+Shift+Q / double-click in action -->
<!--
<p align="center">
  <img src="docs/demo.gif" alt="Multi-AI Instant Answer Demo" width="760" />
</p>
-->

## ✨ Key Features

- **🖥️ Full Window, Screen & Tab Vision Capture** — Share your *Entire Screen*, a *Chrome Window*, or any *Tab* via the docked **Chrome Side Panel** (`getDisplayMedia()`), with automatic fallback to `chrome.tabs.captureVisibleTab()`. Works on PDFs, slides, code editors, and rendered diagrams—and automatically hides its own floating popup before grabbing each frame.
- **🖱️ Smart Double-Click & Selection Detection** — Double-click a single word to auto-expand to the full surrounding sentence/question using exact DOM offset tracking (handles repeated words and abbreviations cleanly), or highlight any text and trigger `Alt+Shift+Q`.
- **☑️ MCQ & Headline Answer Highlighting** — Automatically detects multiple-choice options (inline `A)/B)/C)/D)`, sibling paragraphs, `<ol>`/`<ul>` lists, and `<fieldset>` radio/checkbox groups—while skipping navigation menus—and highlights **Correct Option** / **Correct Options** / **Answer** in a prominent callout box.
- **🔁 Two-Level Automatic Failover & Cooldowns** — Define comma-separated **model fallback chains** inside each provider *and* drag-priority **provider fallback** across providers. Respects HTTP `Retry-After` headers, skips auth-failed providers immediately, persists cooldowns per model and provider, and falls back to text-only providers if vision fails and page text exists.
- **🪄 Isolated Floating Popup (Shadow DOM)** — Draggable, viewport-clamped, theme-aware (`System` / `Light` / `Dark`) popup injected inside a Shadow DOM host so host-page CSS never breaks it. Includes safe Markdown rendering (code blocks, bold, italics, lists), one-click copy, regenerate, scan screen, and `Esc` to close.
- **⚙️ Full Settings Dashboard** — Manage API keys (masked previews), text & vision model IDs, answer style (`Short`, `Step-by-step`, `Bullet points`, `Detailed`), JPEG capture quality (`70–98%`), failover order, cooldown resets, live connection tests, and usage/failover statistics.
- **🪶 Zero Runtime Dependencies** — Pure HTML, CSS, and Vanilla JavaScript (ES modules + MV3 content scripts) with no build step required.

---

## 📸 Screenshots

<!-- Add your own captures to docs/ and uncomment -->
<!--
| Floating In-Page Popup | Window Capture Side Panel | Settings & Failover Dashboard |
| :---: | :---: | :---: |
| <img src="docs/popup.png" width="260" alt="Floating popup" /> | <img src="docs/sidepanel.png" width="260" alt="Side panel" /> | <img src="docs/settings.png" width="260" alt="Settings dashboard" /> |
-->

---

## 🧠 How It Works

```mermaid
flowchart LR
    A["Trigger<br/>Alt+Shift+Q / Side Panel / Double-click"] --> B{"Capture Source"}
    B -->|"Live stream active"| C["Side Panel<br/>getDisplayMedia() frame"]
    B -->|"No stream"| D["chrome.tabs.captureVisibleTab()<br/>(hides popup first)"]
    B -->|"Text selection"| E["DOM Question &<br/>MCQ Detector"]
    C --> F["Background Service Worker<br/>Model & Provider Failover Engine"]
    D --> F
    E --> F
    F -->|"1st ready candidate"| G["Gemini • Groq • OpenRouter<br/>(Vision + Text)"]
    F -->|"Text fallback"| H["Cerebras<br/>(Text only)"]
    G --> I["Floating Shadow DOM Popup<br/>+ Side Panel Preview"]
    H --> I
```

---

## 🤖 Supported AI Providers

Bring your own API keys (all keys stay locally on your device). You can customize or chain any active model IDs directly in **Settings** (comma-separated, e.g. `model-a, model-b`).

| Provider | Vision (Window Capture) | Text Fallback | Default Text Model | Default Vision Model | API Keys & Docs |
| :--- | :---: | :---: | :--- | :--- | :--- |
| **Google Gemini** | ✅ | ✅ | `gemini-2.5-flash` | `gemini-2.5-flash` | [Google AI Studio](https://ai.google.dev/gemini-api/docs) |
| **Groq** | ✅ | ✅ | `openai/gpt-oss-20b` | `qwen/qwen3.8-27b` | [Groq Console](https://console.groq.com/docs/models) |
| **OpenRouter** | ✅ | ✅ | `openrouter/free` | `openrouter/free` | [OpenRouter Docs](https://openrouter.ai/docs) |
| **Cerebras** | ❌ | ✅ | `gpt-oss-120b` | — | [Cerebras Inference](https://inference-docs.cerebras.ai/) |

> **Notes:**
> - **Gemini 2.5 Flash** requests use a bounded `thinkingConfig` budget (`512` tokens for vision/MCQ, `256` for text) with generous `maxOutputTokens` headroom so reasoning never truncates the final answer.
> - **OpenRouter's** `openrouter/free` auto-routes to currently available free models and displays the actual routed model name in the answer footer.
> - Free-tier quotas and active model lineups change frequently by provider—you can update any model ID in **Settings** without touching code.

---

## 🚀 Quick Start

### 1. Load the Extension in Chrome
```bash
git clone https://github.com/bold-bunny1/chrome-ai-assistant.git
```
1. Open Chrome and go to `chrome://extensions`.
2. Toggle **Developer mode** ON (top-right).
3. Click **Load unpacked** and select the cloned `chrome-ai-assistant` folder.
4. Pin **Multi-AI Instant Answer** to your toolbar.

### 2. Add at Least One API Key
1. Click the extension toolbar icon → **Open Settings**.
2. Pick a provider (start with **Google Gemini**, **Groq**, or **OpenRouter** for vision support).
3. Paste your API key, check **Enabled**, click **Save**, and hit **Test Connection**.
4. *(Optional)* Add a second provider to unlock automatic failover and reorder priority with `↑` / `↓`.

### 3. Capture & Solve

| Action | How |
| :--- | :--- |
| **Full window / screen capture** | Toolbar icon → **Window Capture Panel** → **Start Window Capture**, pick Entire Screen / Window / Tab, then press `Alt+Shift+Q` anytime |
| **Quick scan visible tab** | Press `Alt+Shift+Q` (no stream setup needed) or click **Capture & Float Answer** in the toolbar popup |
| **Double-click a question** | Double-click any word inside a question paragraph on a webpage (toggleable in Settings) |
| **Re-capture / copy / dismiss** | Use the floating popup header icons or press `Esc` |

> Customize the keyboard shortcut anytime at `chrome://extensions/shortcuts`.

---

## 🔒 Privacy & Security

Designed with strict least-privilege defaults (and verified automatically by the test suite):

- **Zero hardcoded secrets:** Keys are user-supplied and stored exclusively in `chrome.storage.local`.
- **Safe auth headers:** Google Gemini keys are sent via `x-goog-api-key` (never appended to URLs).
- **No screenshot persistence:** Captured frames live only in memory for the active request and are never written to storage or logged as base64.
- **100% XSS-safe rendering:** Every UI surface renders untrusted question/answer Markdown using pure DOM nodes—zero `innerHTML` assignments anywhere.
- **Automatic secret redaction:** Error messages and console logs scrub `Bearer`, `AIza…`, `gsk_…`, `csk-…`, `sk-or-…`, and `sk-…` patterns.
- **Never hijacks browsing:** Verified by static tests to never call `chrome.tabs.create`, `chrome.windows.create`, or `window.open`.
- **Strict CSP:** `script-src 'self'; object-src 'self'`.

### Permissions Rationale

| Permission | Why It's Needed |
| :--- | :--- |
| `storage` | Stores local settings, user API keys, provider order, cooldown timestamps, and anonymized usage counts. |
| `activeTab` | Lets `Alt+Shift+Q` and toolbar capture interact with the active tab and take visible-tab screenshots. |
| `sidePanel` | Hosts the docked Window Capture Side Panel inside Chrome (never opens a new tab). |
| `host_permissions` | Scoped strictly to the 4 official AI endpoints (`generativelanguage.googleapis.com`, `api.groq.com`, `api.cerebras.ai`, `openrouter.ai`) — **no `<all_urls>`**. |

---

## 🗂️ Project Structure

```text
chrome-ai-assistant/
├── manifest.json                 # Manifest V3 config (Chrome 116+)
├── package.json                  # Automated check scripts
├── assets/                       # Extension icons (16 / 32 / 48 / 128 px)
├── src/
│   ├── background/
│   │   └── service-worker.js     # Capture orchestration, failover, cooldowns, stats
│   ├── content/
│   │   ├── question-detector.js  # DOM sentence expansion & MCQ option extraction
│   │   ├── popup.js              # Isolated Shadow DOM popup & safe Markdown renderer
│   │   ├── popup.css             # Themeable popup styles (Light / Dark / System)
│   │   └── content.js            # Event listeners, guard & worker messaging
│   ├── popup-action/             # Toolbar quick-action popup (action.html/css/js)
│   ├── sidepanel/                # Docked live Window Capture Side Panel (getDisplayMedia)
│   ├── settings/                 # Full configuration, failover & health dashboard
│   ├── providers/
│   │   ├── gemini.js             # Google Gemini REST adapter (+ thinkingConfig)
│   │   ├── groq.js               # Groq adapter (OpenAI-compatible)
│   │   ├── cerebras.js           # Cerebras text-fallback adapter
│   │   ├── openrouter.js         # OpenRouter adapter (auto-routed free models)
│   │   ├── openai-compatible.js  # Shared chat completions & vision adapter
│   │   └── registry.js           # Modular provider metadata & lookup registry
│   └── utils/
│       ├── storage.js            # Storage schema, key masking & secret-redacting logger
│       └── error-handler.js      # HTTP classification, Retry-After, prompts & headline parser
└── tests/                        # Node.js verification suites (stage1–5, mcq, window-capture)
```

---

## 🧪 Running Checks

Requires Node.js (no `npm install` needed):

```bash
npm run test:stage1          # Manifest V3, storage defaults & health checks
npm run test:stage2          # Double-click detection & sentence expansion
npm run test:stage3          # Shadow DOM popup & XSS safety
npm run test:stage4          # Google Gemini adapter & error classification
npm run test:stage5          # Groq, Cerebras, OpenRouter & registry
npm run test:mcq             # MCQ detection, prompts & safe option rendering
npm run test:window-capture  # Live stream capture, tab fallback, cooldowns & failover
```

---

## 🗺️ Roadmap

- [x] **Stage 1:** Manifest V3 foundation, storage schema, service worker, icons & health checks
- [x] **Stage 2:** Smart double-click question detection & DOM sentence extraction
- [x] **Stage 3:** Isolated Shadow DOM floating popup with safe Markdown rendering
- [x] **Stage 4:** Google Gemini API integration & HTTP error classification
- [x] **Stage 5:** Groq, Cerebras & OpenRouter integrations + modular registry
- [x] **Stage 6:** Live Window/Screen/Tab Side Panel capture, MCQ detection & two-level failover with persistent cooldowns
- [x] **Stage 7:** Full Settings dashboard (API keys, model chains, preferences, priority & stats)
- [ ] **Stage 8:** Cross-site QA matrix & screenshot/GIF documentation
- [ ] **Stage 9:** Chrome Web Store packaging & public release

---

## 🤝 Contributing

Contributions, bug reports, and new provider adapters are welcome!  
To add an OpenAI-compatible provider, create a small metadata file in `src/providers/`, register it in `src/providers/registry.js`, add its endpoint to `host_permissions` in `manifest.json`, and run the check scripts.

## 📄 License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for details.
