# Multi-AI Instant Answer — Chrome Extension

A Manifest V3 Chrome extension that detects selected questions on any webpage and renders instant AI answers in an isolated floating popup—with no new tabs, no page redirects, and automatic failover across multiple free AI API providers.

## Status

- [x] **Stage 1:** Project foundation, Manifest V3 config, storage schema, service worker, content script guard, icons, and health-check settings shell.
- [x] **Stage 2:** Double-click question detection and text extraction.
- [x] **Stage 3:** Floating in-page popup UI with Shadow DOM.
- [x] **Stage 4:** First AI provider integration (Google Gemini API, verified docs).
- [x] **Stage 5:** Additional AI providers (Groq, Cerebras, OpenRouter) + modular registry.
- [ ] **Stage 6:** Automatic model switching, rate-limit handling, and cooldowns.
- [ ] **Stage 7:** Full settings dashboard and API key management.
- [ ] **Stage 8:** Error handling, security hardening, and performance tuning.
- [ ] **Stage 9:** Cross-site testing.
- [ ] **Stage 10:** Final production polish and documentation.

## Project Structure

```text
chrome-ai-assistant/
├── manifest.json
├── assets/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
├── src/
│   ├── background/
│   │   └── service-worker.js
│   ├── content/
│   │   ├── question-detector.js
│   │   ├── popup.js
│   │   ├── popup.css
│   │   └── content.js
│   ├── providers/
│   │   ├── gemini.js
│   │   ├── groq.js
│   │   ├── cerebras.js
│   │   ├── openrouter.js
│   │   ├── openai-compatible.js
│   │   └── registry.js
│   ├── settings/
│   │   ├── settings.html
│   │   ├── settings.css
│   │   └── settings.js
│   └── utils/
│       ├── storage.js
│       └── error-handler.js
├── tests/
│   ├── stage1-check.mjs
│   ├── stage2-check.mjs
│   ├── stage2-test-page.html
│   ├── stage3-check.mjs
│   ├── stage4-check.mjs
│   └── stage5-check.mjs
└── README.md
```

## Permissions Rationale

- `storage`: Stores user settings, user-supplied API keys, provider order, cooldown timestamps, and basic usage stats locally via `chrome.storage.local`.
- `activeTab`: Allows the configurable keyboard shortcut (`Alt+Shift+Q` by default) to communicate with the active tab.
- `host_permissions`: Restricted strictly to the four official AI API endpoints (`generativelanguage.googleapis.com`, `api.groq.com`, `api.cerebras.ai`, `openrouter.ai`) instead of broad `<all_urls>` access.

## Load in Chrome (Developer Mode)

1. Open Google Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select this folder: `chrome-ai-assistant`.
5. Confirm the **Multi-AI Instant Answer** card appears with zero errors.
6. Click the extension toolbar icon (or **Details → Extension options**) to open the Settings page and click **Test Service Worker** to verify health.

## Run Automated Checks

```bash
node tests/stage1-check.mjs
node tests/stage2-check.mjs
node tests/stage3-check.mjs
node tests/stage4-check.mjs
node tests/stage5-check.mjs
```
