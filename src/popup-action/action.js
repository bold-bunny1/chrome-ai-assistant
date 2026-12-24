const statusLine = document.getElementById('status-line');
const openPanelBtn = document.getElementById('open-panel-btn');
const streamTag = document.getElementById('stream-tag');
const scanBtn = document.getElementById('scan-btn');
const settingsBtn = document.getElementById('settings-btn');
const shortcutHint = document.getElementById('shortcut-hint');
const msg = document.getElementById('msg');

async function loadInfo() {
  try {
    const [status, commands, captureStatus] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'GET_STATUS' }),
      chrome.commands.getAll().catch(() => []),
      chrome.runtime.sendMessage({ type: 'GET_CAPTURE_STATUS' }).catch(() => null),
    ]);

    const trigger = commands.find((c) => c.name === 'trigger-question');
    if (trigger?.shortcut) {
      shortcutHint.textContent = trigger.shortcut;
    }

    if (captureStatus?.active) {
      streamTag.textContent = 'Live';
      streamTag.classList.add('live');
    } else {
      streamTag.textContent = 'Side';
      streamTag.classList.remove('live');
    }

    if (status?.ok) {
      const readyVision = (status.providers || []).filter(
        (p) => p.enabled && p.hasApiKey && status.providerMeta?.[p.id]?.supportsVision
      );
      if (captureStatus?.active) {
        statusLine.textContent = `Live · Capturing ${captureStatus.sourceLabel || 'window'}`;
      } else if (readyVision.length > 0) {
        statusLine.textContent = `Vision ready · ${readyVision.map((p) => p.name).join(' → ')}`;
      } else {
        statusLine.textContent = 'Add a vision API key in Settings';
      }
    }
  } catch {
    statusLine.textContent = 'Extension ready';
  }
}

openPanelBtn.addEventListener('click', async () => {
  msg.textContent = '';
  try {
    // Open Chrome's docked Side Panel inside the current window (never opens a new tab).
    if (typeof chrome.sidePanel?.open === 'function') {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (typeof activeTab?.windowId === 'number') {
        await chrome.sidePanel.open({ windowId: activeTab.windowId });
        window.close();
        return;
      }
    }
    msg.textContent = 'Side panel unavailable in this Chrome version.';
  } catch (error) {
    msg.textContent = error.message || 'Could not open side panel.';
  }
});

scanBtn.addEventListener('click', async () => {
  scanBtn.disabled = true;
  msg.textContent = '';
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'CAPTURE_AND_SOLVE',
      preferredCapture: 'auto',
      showInPage: true,
      source: 'toolbar-popup',
    });
    if (res?.ok) {
      window.close();
      return;
    }
    msg.textContent = res?.message || res?.error || 'Could not capture this page.';
  } catch (error) {
    msg.textContent = error.message || 'Capture failed.';
  } finally {
    scanBtn.disabled = false;
  }
});

settingsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'OPEN_SETTINGS' });
  window.close();
});

void loadInfo();
