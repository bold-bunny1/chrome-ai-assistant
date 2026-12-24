/**
 * Multi-AI Instant Answer — Settings Dashboard (Stage 6).
 * Manages API keys, model IDs, capture & answer preferences,
 * failover priority reordering, cooldown resets, health checks, and usage stats.
 */

const els = {
  stageBadge: document.getElementById('stage-badge'),
  swStatus: document.getElementById('sw-status'),
  extVersion: document.getElementById('ext-version'),
  shortcutKey: document.getElementById('shortcut-key'),
  storageStatus: document.getElementById('storage-status'),
  statTotal: document.getElementById('stat-total'),
  statSuccess: document.getElementById('stat-success'),
  statFailed: document.getElementById('stat-failed'),
  statSwitches: document.getElementById('stat-switches'),
  healthMessage: document.getElementById('health-message'),
  providerList: document.getElementById('provider-list'),
  clearCooldownsBtn: document.getElementById('clear-cooldowns-btn'),
  pingBtn: document.getElementById('ping-btn'),
  providerForm: document.getElementById('provider-form'),
  providerSelect: document.getElementById('provider-select'),
  providerTierNote: document.getElementById('provider-tier-note'),
  providerEnabled: document.getElementById('provider-enabled'),
  providerKey: document.getElementById('provider-key'),
  providerKeyMeta: document.getElementById('provider-key-meta'),
  providerModel: document.getElementById('provider-model'),
  providerModelList: document.getElementById('provider-model-list'),
  providerVisionField: document.getElementById('provider-vision-field'),
  providerVisionModel: document.getElementById('provider-vision-model'),
  providerVisionMeta: document.getElementById('provider-vision-meta'),
  providerSaveBtn: document.getElementById('provider-save-btn'),
  providerTestBtn: document.getElementById('provider-test-btn'),
  providerClearBtn: document.getElementById('provider-clear-btn'),
  providerMessage: document.getElementById('provider-message'),
  prefStyle: document.getElementById('pref-style'),
  prefTheme: document.getElementById('pref-theme'),
  prefQuality: document.getElementById('pref-quality'),
  prefAutoSwitch: document.getElementById('pref-autoswitch'),
  prefInPage: document.getElementById('pref-inpage'),
  prefDblClick: document.getElementById('pref-dblclick'),
  prefsSaveBtn: document.getElementById('prefs-save-btn'),
  prefsMessage: document.getElementById('prefs-message'),
};

let latestProviders = [];
let providerMetaMap = {};

function setHintEl(el, text, state = '') {
  if (!el) return;
  el.textContent = text;
  el.className = state ? `hint ${state}` : 'hint';
}

function hydratePreferences(settings = {}) {
  if (els.prefStyle) els.prefStyle.value = settings.answerStyle || 'short';
  if (els.prefTheme) els.prefTheme.value = settings.theme || 'system';
  if (els.prefQuality) els.prefQuality.value = String(settings.captureQuality || 92);
  if (els.prefAutoSwitch) els.prefAutoSwitch.checked = settings.autoSwitch !== false;
  if (els.prefInPage) els.prefInPage.checked = settings.showInPagePopup !== false;
  if (els.prefDblClick) els.prefDblClick.checked = settings.doubleClickEnabled !== false;
}

function hydrateStats(stats = {}) {
  if (els.statTotal) els.statTotal.textContent = String(stats.totalRequests || 0);
  if (els.statSuccess) els.statSuccess.textContent = String(stats.successfulRequests || 0);
  if (els.statFailed) els.statFailed.textContent = String(stats.failedRequests || 0);
  if (els.statSwitches) els.statSwitches.textContent = String(stats.failoverSwitches || 0);
}

function hydrateProviderForm(providerId) {
  const provider = latestProviders.find((p) => p.id === providerId);
  const meta = providerMetaMap[providerId] || {};

  els.providerTierNote.textContent =
    meta.tierNote || 'Add your API key, customize the model ID, and test connectivity.';
  els.providerEnabled.checked = Boolean(provider?.enabled);
  els.providerModel.value = provider?.model || meta.defaultModel || '';
  els.providerModel.placeholder = meta.defaultModel || 'Model ID';
  if (els.providerVisionModel && els.providerVisionField) {
    const supportsVision = Boolean(meta.supportsVision);
    els.providerVisionModel.disabled = !supportsVision;
    els.providerVisionModel.value = supportsVision
      ? provider?.visionModel || meta.visionModel || ''
      : '';
    els.providerVisionModel.placeholder = supportsVision
      ? meta.visionModel || 'Vision Model ID'
      : 'Not supported (text fallback only)';
    if (els.providerVisionMeta) {
      els.providerVisionMeta.textContent = supportsVision
        ? 'Used for full window, screen, and tab captures.'
        : 'This provider is text-only and will be used as a fallback if text is extracted.';
    }
  }
  els.providerKey.value = '';
  els.providerKeyMeta.textContent = provider?.hasApiKey
    ? `Saved key: ${provider.keyPreview}`
    : 'No key saved';
  els.providerClearBtn.disabled = !provider?.hasApiKey;

  els.providerModelList.textContent = '';
  for (const modelId of meta.suggestedModels || []) {
    const opt = document.createElement('option');
    opt.value = modelId;
    els.providerModelList.appendChild(opt);
  }
}

async function moveProvider(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= latestProviders.length) return;
  const order = latestProviders.map((p) => p.id);
  const [moved] = order.splice(index, 1);
  order.splice(target, 0, moved);

  try {
    const res = await chrome.runtime.sendMessage({ type: 'SAVE_PROVIDER_ORDER', order });
    if (res?.ok) {
      renderProviders(res.providers);
      setHintEl(els.providerMessage, 'Failover priority updated.', 'ok');
    }
  } catch (error) {
    setHintEl(els.providerMessage, `Could not reorder: ${error.message}`, 'err');
  }
}

function renderProviders(providers) {
  latestProviders = Array.isArray(providers) ? providers : [];
  els.providerList.textContent = '';

  if (latestProviders.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'provider-item';
    empty.textContent = 'No provider slots registered.';
    els.providerList.appendChild(empty);
    return;
  }

  latestProviders.forEach((provider, idx) => {
    const meta = providerMetaMap[provider.id] || {};
    const li = document.createElement('li');
    li.className = 'provider-item';

    const name = document.createElement('span');
    name.className = 'provider-name';
    const visionTag = meta.supportsVision ? ' · Vision' : ' · Text only';
    name.textContent = `${idx + 1}. ${provider.name}${provider.model ? ` (${provider.model})` : ''}${visionTag}`;

    const right = document.createElement('div');
    right.className = 'provider-right';

    const pill = document.createElement('span');
    const coolingModels = Array.isArray(provider.coolingModels) ? provider.coolingModels : [];
    if (provider.inCooldown) {
      const secs = Math.max(1, Math.round((provider.cooldownUntil - Date.now()) / 1000));
      pill.className = 'pill warn';
      pill.textContent = `Cooldown ${secs}s`;
    } else if (coolingModels.length > 0 && provider.hasApiKey && provider.enabled) {
      const nextCool = Math.min(...coolingModels.map((m) => m.cooldownUntil));
      const secs = Math.max(1, Math.round((nextCool - Date.now()) / 1000));
      pill.className = 'pill warn';
      pill.textContent = `${coolingModels.length} model cooling (${secs}s) · Fallback ready`;
    } else if (provider.hasApiKey && provider.enabled) {
      pill.className = 'pill ok';
      pill.textContent = 'Ready';
    } else if (provider.hasApiKey) {
      pill.className = 'pill';
      pill.textContent = 'Key saved (disabled)';
    } else {
      pill.className = 'pill';
      pill.textContent = 'Not configured';
    }

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'order-btn';
    upBtn.textContent = '↑';
    upBtn.title = 'Move up priority';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => void moveProvider(idx, -1));

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'order-btn';
    downBtn.textContent = '↓';
    downBtn.title = 'Move down priority';
    downBtn.disabled = idx === latestProviders.length - 1;
    downBtn.addEventListener('click', () => void moveProvider(idx, 1));

    right.append(pill, upBtn, downBtn);
    li.append(name, right);
    els.providerList.appendChild(li);
  });
}

async function loadShortcut() {
  try {
    const commands = await chrome.commands.getAll();
    const trigger = commands.find((cmd) => cmd.name === 'trigger-question');
    els.shortcutKey.textContent = trigger?.shortcut || 'Unassigned';
  } catch {
    els.shortcutKey.textContent = 'Unavailable';
  }
}

async function refreshStatus() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
    if (!response?.ok) {
      throw new Error(response?.error || 'Unexpected response');
    }

    providerMetaMap = response.providerMeta || {};
    els.stageBadge.textContent = `Stage ${response.stage}`;
    els.swStatus.textContent = 'Online';
    els.swStatus.className = 'value ok';
    els.extVersion.textContent = `v${response.version}`;
    els.storageStatus.textContent = 'Initialized';
    els.storageStatus.className = 'value ok';

    hydratePreferences(response.settings);
    hydrateStats(response.stats);
    renderProviders(response.providers);
    hydrateProviderForm(els.providerSelect.value);
    setHintEl(els.healthMessage, `Connected to service worker (${response.stageLabel}).`);
  } catch (error) {
    els.swStatus.textContent = 'Offline';
    els.swStatus.className = 'value err';
    els.storageStatus.textContent = 'Error';
    els.storageStatus.className = 'value err';
    setHintEl(els.healthMessage, `Could not reach service worker: ${error.message}`, 'err');
  }
}

async function savePreferences() {
  if (!els.prefsSaveBtn) return;
  els.prefsSaveBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_SETTINGS',
      settings: {
        answerStyle: els.prefStyle?.value || 'short',
        theme: els.prefTheme?.value || 'system',
        captureQuality: Number(els.prefQuality?.value) || 92,
        autoSwitch: Boolean(els.prefAutoSwitch?.checked),
        showInPagePopup: Boolean(els.prefInPage?.checked),
        doubleClickEnabled: Boolean(els.prefDblClick?.checked),
      },
    });
    if (!res?.ok) throw new Error(res?.error || 'Could not save preferences');
    hydratePreferences(res.settings);
    setHintEl(els.prefsMessage, 'Preferences saved.', 'ok');
  } catch (error) {
    setHintEl(els.prefsMessage, `Save failed: ${error.message}`, 'err');
  } finally {
    els.prefsSaveBtn.disabled = false;
  }
}

async function clearCooldowns() {
  if (!els.clearCooldownsBtn) return;
  els.clearCooldownsBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CLEAR_COOLDOWNS' });
    if (res?.ok) {
      renderProviders(res.providers);
      setHintEl(els.providerMessage, 'All provider cooldowns cleared.', 'ok');
    }
  } catch (error) {
    setHintEl(els.providerMessage, `Failed to clear cooldowns: ${error.message}`, 'err');
  } finally {
    els.clearCooldownsBtn.disabled = false;
  }
}

async function runPingTest() {
  els.pingBtn.disabled = true;
  const startedAt = performance.now();
  try {
    const response = await chrome.runtime.sendMessage({ type: 'PING' });
    if (!response?.ok) {
      throw new Error(response?.error || 'PING failed');
    }
    const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
    els.swStatus.textContent = 'Online';
    els.swStatus.className = 'value ok';
    setHintEl(
      els.healthMessage,
      `Service worker responded in ${elapsedMs} ms (Stage ${response.stage}).`,
      'ok'
    );
  } catch (error) {
    els.swStatus.textContent = 'Offline';
    els.swStatus.className = 'value err';
    setHintEl(els.healthMessage, `Health check failed: ${error.message}`, 'err');
  } finally {
    els.pingBtn.disabled = false;
  }
}

async function saveProviderConfig(event) {
  event.preventDefault();
  const providerId = els.providerSelect.value;
  els.providerSaveBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SAVE_PROVIDER_CONFIG',
      providerId,
      enabled: els.providerEnabled.checked,
      apiKey: els.providerKey.value.trim(),
      model: els.providerModel.value.trim(),
      visionModel: els.providerVisionModel && !els.providerVisionModel.disabled
        ? els.providerVisionModel.value.trim()
        : undefined,
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to save configuration');
    }
    renderProviders(response.providers);
    hydrateProviderForm(providerId);
    const label = providerMetaMap[providerId]?.name || providerId;
    setHintEl(els.providerMessage, `${label} settings saved locally.`, 'ok');
  } catch (error) {
    setHintEl(els.providerMessage, `Save failed: ${error.message}`, 'err');
  } finally {
    els.providerSaveBtn.disabled = false;
  }
}

async function testProvider() {
  const providerId = els.providerSelect.value;
  const label = providerMetaMap[providerId]?.name || providerId;
  els.providerTestBtn.disabled = true;
  setHintEl(els.providerMessage, `Testing connection to ${label}…`);
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'TEST_PROVIDER',
      providerId,
      apiKey: els.providerKey.value.trim(),
      model: els.providerModel.value.trim(),
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'Connection test failed');
    }
    setHintEl(
      els.providerMessage,
      `Connected to ${response.providerLabel} (${response.model}) in ${response.latencyMs} ms.`,
      'ok'
    );
  } catch (error) {
    setHintEl(els.providerMessage, error.message, 'err');
  } finally {
    els.providerTestBtn.disabled = false;
  }
}

async function clearProviderKey() {
  const providerId = els.providerSelect.value;
  const label = providerMetaMap[providerId]?.name || providerId;
  els.providerClearBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SAVE_PROVIDER_CONFIG',
      providerId,
      enabled: false,
      clearApiKey: true,
      model: els.providerModel.value.trim(),
    });
    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to remove API key');
    }
    renderProviders(response.providers);
    hydrateProviderForm(providerId);
    setHintEl(els.providerMessage, `${label} API key removed.`, 'ok');
  } catch (error) {
    setHintEl(els.providerMessage, `Could not remove key: ${error.message}`, 'err');
    els.providerClearBtn.disabled = false;
  }
}

els.pingBtn.addEventListener('click', () => void runPingTest());
els.providerSelect.addEventListener('change', () => {
  hydrateProviderForm(els.providerSelect.value);
  setHintEl(els.providerMessage, '');
});
els.providerForm.addEventListener('submit', (e) => void saveProviderConfig(e));
els.providerTestBtn.addEventListener('click', () => void testProvider());
els.providerClearBtn.addEventListener('click', () => void clearProviderKey());
els.prefsSaveBtn?.addEventListener('click', () => void savePreferences());
els.clearCooldownsBtn?.addEventListener('click', () => void clearCooldowns());

void Promise.all([refreshStatus(), loadShortcut()]);
