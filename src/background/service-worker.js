/**
 * FocusFeed Manifest V3 Background Service Worker.
 * Routes messages between YouTube content scripts, Popup, and Options Studio.
 */

import {
  getState,
  updateState,
  getActiveProfile,
  clearCachedFeed,
  incrementBlockedCount,
  sanitizeProfile,
  getChannelCountryCache,
  mergeChannelCountryCache
} from '../shared/storage.js';
import { createBlankProfile } from '../shared/defaults.js';
import { normalizeChannelRef } from '../shared/relevance.js';
import { ext } from '../shared/ext-api.js';
import {
  getOrGenerateFeed,
  getValidCachedFeed,
  curateCandidates,
  refineFeedWithAi
} from './feed-engine.js';
import { testAiConnection, generateProfileFromGoal } from './ai-curator.js';

async function broadcastStateUpdated(state) {
  try {
    const tabs = await ext.tabs.query({ url: 'https://www.youtube.com/*' });
    for (const tab of tabs) {
      if (tab.id) {
        Promise.resolve(ext.tabs.sendMessage(tab.id, { type: 'STATE_UPDATED', state })).catch(() => {});
      }
    }
  } catch {
    // Ignore if tabs permission query has no matching tabs
  }
}

ext.runtime.onInstalled.addListener(async () => {
  await getState(); // Initializes starter profile ("Sales, Digital Marketing & D2C") on first install
});

// Use browser.runtime.onMessage Promise return on Gecko, callback return true on Chrome
if (typeof globalThis.browser !== 'undefined' && globalThis.browser.runtime?.onMessage) {
  globalThis.browser.runtime.onMessage.addListener((message) => {
    return handleMessage(message)
      .then((data) => ({ ok: true, ...data }))
      .catch((err) => {
        console.error('[FocusFeed] Message error:', message?.type, err);
        return { ok: false, error: err?.message || 'Unexpected error' };
      });
  });
} else {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    handleMessage(message)
      .then((data) => sendResponse({ ok: true, ...data }))
      .catch((err) => {
        console.error('[FocusFeed] Message error:', message?.type, err);
        sendResponse({ ok: false, error: err?.message || 'Unexpected error' });
      });
    return true; // keep async response channel open
  });
}

async function handleMessage(msg) {
  switch (msg?.type) {
    case 'GET_STATE': {
      const state = await getState();
      return { state };
    }

    case 'GET_CHANNEL_COUNTRIES': {
      const countries = await getChannelCountryCache();
      return { countries };
    }

    case 'SAVE_CHANNEL_COUNTRIES': {
      const countries = await mergeChannelCountryCache(msg.updates || {});
      return { countries };
    }

    case 'GET_CACHED_FEED': {
      const state = await getState();
      const profile =
        (msg.profileId && state.profiles.find((p) => p.id === msg.profileId)) ||
        getActiveProfile(state);
      const feed = msg.forceRefresh ? null : await getValidCachedFeed(profile, state.ai);
      return { feed, state };
    }

    case 'CURATE_FEED': {
      const state = await getState();
      const profile =
        (msg.profileId && state.profiles.find((p) => p.id === msg.profileId)) ||
        getActiveProfile(state);
      const feed = await curateCandidates(profile, state.ai, msg.candidates || [], {
        fetchErrors: msg.fetchErrors || [],
        skipAi: !!msg.skipAi
      });
      return { feed, state };
    }

    case 'REFINE_FEED_AI': {
      const state = await getState();
      const profile =
        (msg.profileId && state.profiles.find((p) => p.id === msg.profileId)) ||
        getActiveProfile(state);
      const feed = await refineFeedWithAi(profile, state.ai, msg.feed);
      return { feed, state };
    }

    case 'GET_FEED': {
      const state = await getState();
      const profile =
        (msg.profileId && state.profiles.find((p) => p.id === msg.profileId)) ||
        getActiveProfile(state);
      const feed = await getOrGenerateFeed(profile, state.ai, {
        forceRefresh: !!msg.forceRefresh
      });
      return { feed, state };
    }

    case 'SET_ENABLED': {
      const state = await updateState((s) => {
        s.enabled = !!msg.enabled;
        return s;
      });
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'SET_ACTIVE_PROFILE': {
      const state = await updateState((s) => {
        if (s.profiles.some((p) => p.id === msg.profileId)) {
          s.activeProfileId = msg.profileId;
          if (msg.autoEnable !== false) s.enabled = true;
        }
        return s;
      });
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'SAVE_PROFILE': {
      const clean = sanitizeProfile(msg.profile || {});
      const state = await updateState((s) => {
        const idx = s.profiles.findIndex((p) => p.id === clean.id);
        if (idx >= 0) {
          s.profiles[idx] = clean;
        } else {
          s.profiles.push(clean);
        }
        if (msg.setActive) {
          s.activeProfileId = clean.id;
        }
        return s;
      });
      await clearCachedFeed(clean.id);
      await broadcastStateUpdated(state);
      return { state, profile: clean };
    }

    case 'DELETE_PROFILE': {
      const state = await updateState((s) => {
        if (s.profiles.length <= 1) {
          throw new Error('You must keep at least one Focus Profile.');
        }
        s.profiles = s.profiles.filter((p) => p.id !== msg.profileId);
        if (s.activeProfileId === msg.profileId) {
          s.activeProfileId = s.profiles[0].id;
        }
        return s;
      });
      await clearCachedFeed(msg.profileId);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'ADD_TOPIC_TO_ACTIVE': {
      const topic = (msg.topic || '').trim();
      if (!topic) throw new Error('Topic cannot be empty.');
      let activeId = null;
      const state = await updateState((s) => {
        const active = getActiveProfile(s);
        if (active) {
          activeId = active.id;
          const exists = active.topics.some((t) => t.toLowerCase() === topic.toLowerCase());
          if (!exists) active.topics.push(topic);
        }
        return s;
      });
      if (activeId) await clearCachedFeed(activeId);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'REMOVE_TOPIC_FROM_ACTIVE': {
      const topic = (msg.topic || '').trim().toLowerCase();
      let activeId = null;
      const state = await updateState((s) => {
        const active = getActiveProfile(s);
        if (active) {
          activeId = active.id;
          active.topics = active.topics.filter((t) => t.toLowerCase() !== topic);
        }
        return s;
      });
      if (activeId) await clearCachedFeed(activeId);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'BLOCK_CHANNEL': {
      const label = (msg.channelUrl || msg.channelName || '').trim();
      const displayName = (msg.channelName || label).trim();
      if (!label) return { state: await getState() };

      let activeId = null;
      const state = await updateState((s) => {
        const active = getActiveProfile(s);
        if (active) {
          activeId = active.id;
          const normTarget = normalizeChannelRef(label);
          const already = active.blockedChannels.some(
            (c) => normalizeChannelRef(c) === normTarget
          );
          if (!already) {
            // Store @handle if available, else channel name
            const handleMatch = (msg.channelUrl || '').match(/@[a-zA-Z0-9._-]+/);
            active.blockedChannels.push(handleMatch ? handleMatch[0] : displayName);
          }
          // Also remove from pinned if it was pinned
          active.pinnedChannels = active.pinnedChannels.filter(
            (c) => normalizeChannelRef(c) !== normTarget
          );
        }
        return s;
      });
      if (activeId) await clearCachedFeed(activeId);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'PIN_CHANNEL': {
      const handleMatch = (msg.channelUrl || '').match(/@[a-zA-Z0-9._-]+/);
      const value = handleMatch ? handleMatch[0] : (msg.channelName || '').trim();
      if (!value) return { state: await getState() };

      let activeId = null;
      const state = await updateState((s) => {
        const active = getActiveProfile(s);
        if (active) {
          activeId = active.id;
          const normTarget = normalizeChannelRef(value);
          const exists = active.pinnedChannels.some(
            (c) => normalizeChannelRef(c) === normTarget
          );
          if (!exists) active.pinnedChannels.push(value);
          active.blockedChannels = active.blockedChannels.filter(
            (c) => normalizeChannelRef(c) !== normTarget
          );
        }
        return s;
      });
      if (activeId) await clearCachedFeed(activeId);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'TOGGLE_QUEUE_VIDEO': {
      const video = msg.video;
      if (!video?.videoId) return { state: await getState() };
      const state = await updateState((s) => {
        const idx = s.queue.findIndex((v) => v.videoId === video.videoId);
        if (idx >= 0) {
          s.queue.splice(idx, 1);
        } else {
          s.queue.unshift({
            videoId: video.videoId,
            url: video.url || `https://www.youtube.com/watch?v=${video.videoId}`,
            title: video.title,
            channelName: video.channelName,
            thumbnail: video.thumbnail,
            durationText: video.durationText,
            savedAt: Date.now()
          });
          s.queue = s.queue.slice(0, 50);
        }
        return s;
      });
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'CLEAR_QUEUE': {
      const state = await updateState((s) => {
        s.queue = [];
        return s;
      });
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'SAVE_AI_CONFIG': {
      const state = await updateState((s) => {
        s.ai = {
          ...s.ai,
          ...msg.ai
        };
        return s;
      });
      // Clear active profile feed cache so new AI setting takes effect
      const active = getActiveProfile(state);
      if (active) await clearCachedFeed(active.id);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'TEST_AI_CONNECTION': {
      const res = await testAiConnection(msg.ai);
      return { result: res };
    }

    case 'GENERATE_AI_PROFILE': {
      const generated = await generateProfileFromGoal(msg.prompt, msg.ai);
      const profile = createBlankProfile(generated);
      return { profile };
    }

    case 'IMPORT_PROFILES': {
      const incoming = Array.isArray(msg.profiles) ? msg.profiles : [];
      if (incoming.length === 0) throw new Error('No valid profiles found in file.');
      const sanitized = incoming.map((p) => sanitizeProfile(p));
      const state = await updateState((s) => {
        s.profiles = sanitized;
        s.activeProfileId = sanitized[0].id;
        return s;
      });
      for (const p of sanitized) await clearCachedFeed(p.id);
      await broadcastStateUpdated(state);
      return { state };
    }

    case 'REPORT_BLOCKED': {
      await incrementBlockedCount(Number(msg.count) || 0);
      return {};
    }

    case 'OPEN_OPTIONS': {
      await ext.runtime.openOptionsPage();
      return {};
    }

    default:
      throw new Error(`Unknown message type: ${msg?.type}`);
  }
}
