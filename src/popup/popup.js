import {
  ext,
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

function getActiveProfile() {
  if (!state?.profiles) return null;
  return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0] || null;
}

function render() {
  if (!state) return;
  const active = getActiveProfile();

  const toggle = document.getElementById('master-toggle');
  const statusSub = document.getElementById('status-sub');
  toggle.checked = !!state.enabled;
  statusSub.textContent = state.enabled
    ? `Focused: ${active?.name || 'Active'}`
    : 'Paused — Normal YouTube';

  if (active?.color) {
    document.documentElement.style.setProperty('--accent', active.color);
  }

  // Profiles list
  const listEl = document.getElementById('profiles-list');
  listEl.innerHTML = (state.profiles || [])
    .map(
      (p) => `
      <button class="profile-item ${p.id === active?.id ? 'active' : ''}" data-profile-id="${esc(p.id)}">
        <span class="profile-left">
          <span>${esc(p.emoji || '🎯')}</span>
          <span class="profile-title">${esc(p.name)}</span>
        </span>
        <span class="profile-count">${(p.topics || []).length} topics</span>
      </button>
    `
    )
    .join('');

  listEl.querySelectorAll('.profile-item').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const resp = await sendMsg({
        type: 'SET_ACTIVE_PROFILE',
        profileId: btn.dataset.profileId,
        autoEnable: true
      });
      if (resp?.state) {
        state = resp.state;
        render();
      }
    });
  });

  // Active topics chips
  const chipsEl = document.getElementById('topics-chips');
  const topics = active?.topics || [];
  if (topics.length === 0) {
    chipsEl.innerHTML = '<span style="color:#9ca3af;font-size:12px;">No topics yet — add one below!</span>';
  } else {
    chipsEl.innerHTML = topics
      .map(
        (t) => `
        <span class="chip">
          <span>${esc(t)}</span>
          <button class="chip-del" data-topic="${esc(t)}" title="Remove topic">×</button>
        </span>
      `
      )
      .join('');

    chipsEl.querySelectorAll('.chip-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const resp = await sendMsg({
          type: 'REMOVE_TOPIC_FROM_ACTIVE',
          topic: btn.dataset.topic
        });
        if (resp?.state) {
          state = resp.state;
          render();
        }
      });
    });
  }

  // Stats
  document.getElementById('stat-blocked').textContent = state.stats?.blockedToday || 0;
  document.getElementById('stat-queue').textContent = (state.queue || []).length;
  document.getElementById('stat-ai').textContent = state.ai?.enabled
    ? state.ai.provider === 'vertex'
      ? 'Vertex'
      : 'On'
    : 'Off';
  document.getElementById('mode-badge').textContent = state.ai?.enabled
    ? `✨ ${state.ai.provider === 'vertex' ? 'Vertex AI' : 'AI'} + Hybrid`
    : `Hybrid • ${active?.strictness || 'strict'}`;
}

async function init() {
  // Check YouTube host permission (Gecko/Zen MV3 may require 1-click user grant)
  const permBanner = document.getElementById('perm-banner');
  const hasPerm = await hasYouTubeHostPermission();
  if (!hasPerm && permBanner) {
    permBanner.classList.remove('hidden');
    document.getElementById('grant-perm-btn')?.addEventListener('click', async () => {
      const granted = await requestYouTubeHostPermission();
      if (granted) {
        permBanner.classList.add('hidden');
      }
    });
  }

  const resp = await sendMsg({ type: 'GET_STATE' });
  if (resp?.state) {
    state = resp.state;
    render();
  }

  document.getElementById('master-toggle').addEventListener('change', async (e) => {
    const resp = await sendMsg({ type: 'SET_ENABLED', enabled: e.target.checked });
    if (resp?.state) {
      state = resp.state;
      render();
    }
  });

  document.getElementById('add-topic-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('new-topic-input');
    const topic = input.value.trim();
    if (!topic) return;
    input.value = '';
    const resp = await sendMsg({ type: 'ADD_TOPIC_TO_ACTIVE', topic });
    if (resp?.state) {
      state = resp.state;
      render();
    }
  });

  document.getElementById('open-youtube-btn').addEventListener('click', async () => {
    const tabs = await ext.tabs.query({ url: 'https://www.youtube.com/*' });
    if (tabs.length > 0 && tabs[0].id) {
      await ext.tabs.update(tabs[0].id, { active: true, url: 'https://www.youtube.com/' });
    } else {
      await ext.tabs.create({ url: 'https://www.youtube.com/' });
    }
    window.close();
  });

  const openOptions = () => {
    ext.runtime.openOptionsPage();
    window.close();
  };
  document.getElementById('open-options-btn').addEventListener('click', openOptions);
  document.getElementById('open-studio-new').addEventListener('click', openOptions);
}

init();
