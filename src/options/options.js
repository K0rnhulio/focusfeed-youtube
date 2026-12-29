import { PROFILE_TEMPLATES, createBlankProfile } from '../shared/defaults.js';
import {
  sendMsg,
  hasYouTubeHostPermission,
  requestYouTubeHostPermission
} from '../shared/ext-api.js';

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let state = null;
let selectedProfileId = null;
let currentView = 'profile'; // 'profile' | 'ai'

// Working draft arrays for tag editors
const tagState = {
  topics: [],
  modifiers: [],
  pinned: [],
  blockedKw: [],
  blockedCh: []
};

function showToast(msg) {
  const el = document.getElementById('studio-toast');
  el.textContent = msg;
  el.classList.add('visible');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('visible'), 2600);
}

function renderTagEditor(containerId, key, placeholder) {
  const container = document.getElementById(containerId);
  const items = tagState[key];

  container.innerHTML = `
    ${items
      .map(
        (item, idx) => `
      <span class="tag-chip">
        <span>${esc(item)}</span>
        <button type="button" data-idx="${idx}" title="Remove">×</button>
      </span>
    `
      )
      .join('')}
    <input type="text" class="tag-input" placeholder="${esc(placeholder)}" />
  `;

  container.querySelectorAll('.tag-chip button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      tagState[key].splice(idx, 1);
      renderTagEditor(containerId, key, placeholder);
    });
  });

  const input = container.querySelector('.tag-input');
  const commit = () => {
    const raw = input.value.trim();
    if (!raw) return;
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (!tagState[key].some((x) => x.toLowerCase() === part.toLowerCase())) {
        tagState[key].push(part);
      }
    }
    input.value = '';
    renderTagEditor(containerId, key, placeholder);
    container.querySelector('.tag-input')?.focus();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Backspace' && !input.value && tagState[key].length > 0) {
      tagState[key].pop();
      renderTagEditor(containerId, key, placeholder);
      container.querySelector('.tag-input')?.focus();
    }
  });

  input.addEventListener('blur', commit);
}

function renderSidebar() {
  const nav = document.getElementById('profile-nav');
  nav.innerHTML = (state.profiles || [])
    .map((p) => {
      const isSelected = currentView === 'profile' && p.id === selectedProfileId;
      const isActive = p.id === state.activeProfileId;
      return `
        <button class="nav-item ${isSelected ? 'active' : ''}" data-id="${esc(p.id)}">
          <span class="nav-item-name">
            <span>${esc(p.emoji || '🎯')}</span>
            <span>${esc(p.name)}</span>
          </span>
          ${isActive ? '<span class="active-dot" title="Active on YouTube"></span>' : ''}
        </button>
      `;
    })
    .join('');

  nav.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentView = 'profile';
      selectedProfileId = btn.dataset.id;
      renderAll();
    });
  });

  document.getElementById('nav-ai-btn').classList.toggle('active', currentView === 'ai');

  // Starter templates
  const tplEl = document.getElementById('template-list');
  tplEl.innerHTML = PROFILE_TEMPLATES.map(
    (t) => `
    <button class="nav-item" data-template-id="${esc(t.id)}">
      <span class="nav-item-name"><span>${esc(t.emoji)}</span><span>+ ${esc(t.name)}</span></span>
    </button>
  `
  ).join('');

  tplEl.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tpl = PROFILE_TEMPLATES.find((x) => x.id === btn.dataset.templateId);
      if (!tpl) return;
      const copy = createBlankProfile({ ...structuredClone(tpl), id: undefined });
      const resp = await sendMsg({ type: 'SAVE_PROFILE', profile: copy, setActive: true });
      if (resp?.state) {
        state = resp.state;
        selectedProfileId = resp.profile.id;
        currentView = 'profile';
        renderAll();
        showToast(`Created & activated "${copy.name}"`);
      }
    });
  });
}

function loadProfileIntoForm(profile) {
  if (!profile) return;
  document.getElementById('editor-heading').textContent = `${profile.emoji || '🎯'} ${profile.name}`;
  document.getElementById('prof-name').value = profile.name || '';
  document.getElementById('prof-emoji').value = profile.emoji || '🎯';
  document.getElementById('prof-color').value = profile.color || '#ef4444';
  document.getElementById('prof-goal').value = profile.goal || '';
  document.getElementById('prof-strictness').value = profile.strictness || 'strict';
  document.getElementById('prof-freshness').value = profile.freshness || 'year';
  document.getElementById('prof-sidebar').value = profile.sidebarMode || 'filter_and_fill';
  document.getElementById('prof-min-min').value = Math.round((profile.minDurationSec || 0) / 60);
  document.getElementById('prof-max-min').value = Math.round((profile.maxDurationSec || 0) / 60);
  document.getElementById('prof-hide-shorts').checked = !!profile.hideShorts;
  document.getElementById('prof-hide-endscreens').checked = !!profile.hideEndScreens;
  document.getElementById('prof-hide-comments').checked = !!profile.hideComments;

  tagState.topics = [...(profile.topics || [])];
  tagState.modifiers = [...(profile.queryModifiers || [])];
  tagState.pinned = [...(profile.pinnedChannels || [])];
  tagState.blockedKw = [...(profile.blockedKeywords || [])];
  tagState.blockedCh = [...(profile.blockedChannels || [])];

  renderTagEditor('topics-editor', 'topics', 'Add topic + Enter (e.g. D2C Brands)...');
  renderTagEditor('modifiers-editor', 'modifiers', 'Add modifier + Enter (e.g. case study)...');
  renderTagEditor('pinned-editor', 'pinned', 'Add @handle or channel name + Enter...');
  renderTagEditor('blocked-kw-editor', 'blockedKw', 'Add blocked keyword + Enter...');
  renderTagEditor('blocked-ch-editor', 'blockedCh', 'Add blocked channel + Enter...');

  const activateBtn = document.getElementById('activate-profile-btn');
  const isActive = profile.id === state.activeProfileId;
  activateBtn.textContent = isActive ? '✓ Active on YouTube' : 'Set as Active';
  activateBtn.disabled = isActive;

  const aiPill = document.getElementById('ai-helper-status');
  const hasAiReady = state.ai?.provider === 'ollama' || !!(state.ai?.apiKey || '').trim();
  aiPill.textContent = hasAiReady
    ? `Ready (${state.ai.provider} / ${state.ai.model})`
    : 'Configure API key in AI Curator tab';
  aiPill.classList.toggle('ready', hasAiReady);
}

function collectProfileFromForm() {
  const minMin = Math.max(0, Number(document.getElementById('prof-min-min').value) || 0);
  const maxMin = Math.max(0, Number(document.getElementById('prof-max-min').value) || 0);

  return {
    id: selectedProfileId,
    name: document.getElementById('prof-name').value.trim() || 'Untitled Focus Profile',
    emoji: document.getElementById('prof-emoji').value.trim() || '🎯',
    color: document.getElementById('prof-color').value || '#ef4444',
    goal: document.getElementById('prof-goal').value.trim(),
    topics: [...tagState.topics],
    queryModifiers: [...tagState.modifiers],
    pinnedChannels: [...tagState.pinned],
    blockedKeywords: [...tagState.blockedKw],
    blockedChannels: [...tagState.blockedCh],
    strictness: document.getElementById('prof-strictness').value,
    freshness: document.getElementById('prof-freshness').value,
    sidebarMode: document.getElementById('prof-sidebar').value,
    minDurationSec: minMin * 60,
    maxDurationSec: maxMin * 60,
    hideShorts: document.getElementById('prof-hide-shorts').checked,
    hideEndScreens: document.getElementById('prof-hide-endscreens').checked,
    hideComments: document.getElementById('prof-hide-comments').checked
  };
}

function loadAiIntoForm() {
  const ai = state.ai || {};
  document.getElementById('ai-enabled').checked = !!ai.enabled;
  document.getElementById('ai-provider').value = ai.provider || 'gemini';
  document.getElementById('ai-model').value = ai.model || 'gemini-2.5-flash';
  document.getElementById('ai-apikey').value = ai.apiKey || '';
  document.getElementById('ai-baseurl').value = ai.baseUrl || '';
  const score = typeof ai.minAiScore === 'number' ? ai.minAiScore : 62;
  document.getElementById('ai-min-score').value = score;
  document.getElementById('ai-min-score-val').textContent = score;
  updateAiProviderFields();
}

function updateAiProviderFields() {
  const provider = document.getElementById('ai-provider').value;
  const baseWrap = document.getElementById('ai-baseurl-wrap');
  const modelInput = document.getElementById('ai-model');
  baseWrap.style.display = provider === 'ollama' || provider === 'custom' ? 'flex' : 'none';
  if (provider === 'gemini' && (!modelInput.value || modelInput.value.startsWith('gpt-') || modelInput.value.startsWith('llama'))) {
    modelInput.value = 'gemini-2.5-flash';
  } else if (provider === 'openai' && (!modelInput.value || modelInput.value.startsWith('gemini') || modelInput.value.startsWith('llama'))) {
    modelInput.value = 'gpt-4o-mini';
  } else if (provider === 'ollama' && (!modelInput.value || modelInput.value.startsWith('gemini') || modelInput.value.startsWith('gpt-'))) {
    modelInput.value = 'llama3.2';
  }
}

function collectAiFromForm() {
  return {
    enabled: document.getElementById('ai-enabled').checked,
    provider: document.getElementById('ai-provider').value,
    model: document.getElementById('ai-model').value.trim(),
    apiKey: document.getElementById('ai-apikey').value.trim(),
    baseUrl: document.getElementById('ai-baseurl').value.trim(),
    minAiScore: Number(document.getElementById('ai-min-score').value) || 62
  };
}

function renderAll() {
  renderSidebar();
  const profView = document.getElementById('profile-editor-view');
  const aiView = document.getElementById('ai-settings-view');

  if (currentView === 'ai') {
    profView.classList.add('hidden');
    aiView.classList.remove('hidden');
    loadAiIntoForm();
  } else {
    aiView.classList.add('hidden');
    profView.classList.remove('hidden');
    const profile =
      state.profiles.find((p) => p.id === selectedProfileId) ||
      state.profiles.find((p) => p.id === state.activeProfileId) ||
      state.profiles[0];
    selectedProfileId = profile?.id;
    loadProfileIntoForm(profile);
  }
}

async function init() {
  const permBox = document.getElementById('options-perm-banner');
  const hasPerm = await hasYouTubeHostPermission();
  if (!hasPerm && permBox) {
    permBox.style.display = 'flex';
    document.getElementById('options-grant-perm-btn')?.addEventListener('click', async () => {
      const granted = await requestYouTubeHostPermission();
      if (granted) {
        permBox.style.display = 'none';
        showToast('YouTube access granted! Open youtube.com to see your Focus Feed.');
      }
    });
  }

  const resp = await sendMsg({ type: 'GET_STATE' });
  if (!resp?.state) return;
  state = resp.state;
  selectedProfileId = state.activeProfileId;
  renderAll();

  document.getElementById('nav-ai-btn').addEventListener('click', () => {
    currentView = 'ai';
    renderAll();
  });

  document.getElementById('new-profile-btn').addEventListener('click', async () => {
    const fresh = createBlankProfile({ name: 'New Focus Profile', emoji: '🎯' });
    const res = await sendMsg({ type: 'SAVE_PROFILE', profile: fresh, setActive: false });
    if (res?.state) {
      state = res.state;
      selectedProfileId = res.profile.id;
      currentView = 'profile';
      renderAll();
      showToast('Created new blank profile');
    }
  });

  document.getElementById('save-profile-btn').addEventListener('click', async () => {
    const profile = collectProfileFromForm();
    const res = await sendMsg({ type: 'SAVE_PROFILE', profile });
    if (res?.state) {
      state = res.state;
      renderAll();
      showToast(`Saved "${profile.name}" — YouTube feed updated!`);
    }
  });

  document.getElementById('activate-profile-btn').addEventListener('click', async () => {
    const profile = collectProfileFromForm();
    const res = await sendMsg({ type: 'SAVE_PROFILE', profile, setActive: true });
    if (res?.state) {
      state = res.state;
      renderAll();
      showToast(`Activated "${profile.name}" on YouTube!`);
    }
  });

  document.getElementById('duplicate-profile-btn').addEventListener('click', async () => {
    const base = collectProfileFromForm();
    const copy = createBlankProfile({
      ...base,
      id: undefined,
      name: `${base.name} (Copy)`
    });
    const res = await sendMsg({ type: 'SAVE_PROFILE', profile: copy });
    if (res?.state) {
      state = res.state;
      selectedProfileId = res.profile.id;
      renderAll();
      showToast(`Duplicated as "${copy.name}"`);
    }
  });

  document.getElementById('delete-profile-btn').addEventListener('click', async () => {
    if (state.profiles.length <= 1) {
      showToast('You need to keep at least one Focus Profile.');
      return;
    }
    const res = await sendMsg({ type: 'DELETE_PROFILE', profileId: selectedProfileId });
    if (res?.state) {
      state = res.state;
      selectedProfileId = state.activeProfileId;
      renderAll();
      showToast('Deleted profile');
    } else if (res?.error) {
      showToast(res.error);
    }
  });

  // AI Profile Generator
  document.getElementById('ai-generate-btn').addEventListener('click', async () => {
    const prompt = document.getElementById('ai-goal-prompt').value.trim();
    if (!prompt) {
      showToast('Describe your focus goal first!');
      return;
    }
    const ai = state.ai || {};
    if (ai.provider !== 'ollama' && !(ai.apiKey || '').trim()) {
      currentView = 'ai';
      renderAll();
      showToast('Add an API key (or choose Ollama) first to use AI Auto-Fill');
      return;
    }
    const btn = document.getElementById('ai-generate-btn');
    btn.disabled = true;
    btn.textContent = 'Generating...';
    const res = await sendMsg({ type: 'GENERATE_AI_PROFILE', prompt, ai });
    btn.disabled = false;
    btn.textContent = 'Auto-Fill Profile';

    if (res?.ok && res.profile) {
      const merged = { ...collectProfileFromForm(), ...res.profile, id: selectedProfileId };
      loadProfileIntoForm(merged);
      showToast('Auto-filled profile! Click "Save Profile" to apply.');
    } else {
      showToast(res?.error || 'Could not generate profile with AI');
    }
  });

  // AI Settings listeners
  document.getElementById('ai-provider').addEventListener('change', updateAiProviderFields);
  document.getElementById('ai-min-score').addEventListener('input', (e) => {
    document.getElementById('ai-min-score-val').textContent = e.target.value;
  });

  document.getElementById('save-ai-btn').addEventListener('click', async () => {
    const ai = collectAiFromForm();
    const res = await sendMsg({ type: 'SAVE_AI_CONFIG', ai });
    if (res?.state) {
      state = res.state;
      showToast('Saved AI Relevance Curator settings!');
    }
  });

  document.getElementById('test-ai-btn').addEventListener('click', async () => {
    const ai = collectAiFromForm();
    const box = document.getElementById('ai-test-result');
    box.className = 'test-result';
    box.textContent = 'Testing connection...';
    const res = await sendMsg({ type: 'TEST_AI_CONNECTION', ai });
    if (res?.ok) {
      box.className = 'test-result ok';
      box.textContent = `✓ ${res.result?.message || 'Connected successfully!'}`;
    } else {
      box.className = 'test-result err';
      box.textContent = `✕ ${res?.error || 'Connection failed'}`;
    }
  });

  // Export / Import JSON
  document.getElementById('export-btn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify({ profiles: state.profiles }, null, 2)], {
      type: 'application/json'
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `focusfeed-profiles-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported profiles JSON');
  });

  const fileInput = document.getElementById('import-file');
  document.getElementById('import-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const profiles = Array.isArray(parsed) ? parsed : parsed.profiles;
      const res = await sendMsg({ type: 'IMPORT_PROFILES', profiles });
      if (res?.state) {
        state = res.state;
        selectedProfileId = state.activeProfileId;
        renderAll();
        showToast(`Imported ${state.profiles.length} profiles!`);
      } else {
        showToast(res?.error || 'Import failed');
      }
    } catch {
      showToast('Invalid JSON file');
    } finally {
      fileInput.value = '';
    }
  });
}

init();
