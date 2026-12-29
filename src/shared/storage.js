/**
 * Chrome Storage wrapper for FocusFeed state, profiles, feed cache, AI score cache, and local watch queue.
 */
import { getInitialState, createBlankProfile, DEFAULT_AI_CONFIG } from './defaults.js';
import { ext } from './ext-api.js';

const STATE_KEY = 'focusfeed_state';
const FEED_CACHE_PREFIX = 'focusfeed_feed_';
const AI_CACHE_KEY = 'focusfeed_ai_cache';
const CHANNEL_COUNTRY_CACHE_KEY = 'focusfeed_channel_countries';
const COUNTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export async function getState() {
  const res = await ext.storage.local.get(STATE_KEY);
  let state = res[STATE_KEY];
  if (!state || !Array.isArray(state.profiles) || state.profiles.length === 0) {
    state = getInitialState();
    await ext.storage.local.set({ [STATE_KEY]: state });
    return state;
  }

  // Reset daily counter on new day
  const today = new Date().toISOString().slice(0, 10);
  if (!state.stats || state.stats.date !== today) {
    state.stats = {
      date: today,
      blockedToday: 0,
      blockedTotal: state.stats?.blockedTotal || 0
    };
  }
  if (!state.ai) state.ai = { ...DEFAULT_AI_CONFIG };
  if (!Array.isArray(state.queue)) state.queue = [];
  if (!state.profiles.some((p) => p.id === state.activeProfileId)) {
    state.activeProfileId = state.profiles[0].id;
  }
  // Backfill region/language defaults for profiles saved before v1.1.1
  for (const p of state.profiles) {
    if (!p.searchRegion) p.searchRegion = 'US';
    if (p.englishOnly === undefined) p.englishOnly = true;
    if (p.excludeIndianContent === undefined) p.excludeIndianContent = true;
  }
  return state;
}

export async function saveState(nextState) {
  await ext.storage.local.set({ [STATE_KEY]: nextState });
  return nextState;
}

export async function updateState(updater) {
  const current = await getState();
  const next = await updater(structuredClone(current));
  return saveState(next);
}

export function getActiveProfile(state) {
  if (!state || !Array.isArray(state.profiles)) return null;
  return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0] || null;
}

export function computeProfileSignature(profile, aiConfig) {
  if (!profile) return 'none';
  const payload = {
    topics: profile.topics || [],
    queryModifiers: profile.queryModifiers || [],
    pinnedChannels: profile.pinnedChannels || [],
    blockedKeywords: profile.blockedKeywords || [],
    blockedChannels: profile.blockedChannels || [],
    strictness: profile.strictness,
    freshness: profile.freshness,
    searchRegion: profile.searchRegion || 'US',
    englishOnly: profile.englishOnly !== false,
    excludeIndianContent: profile.excludeIndianContent !== false,
    minDurationSec: profile.minDurationSec,
    maxDurationSec: profile.maxDurationSec,
    hideShorts: profile.hideShorts,
    goal: profile.goal || '',
    aiEnabled: !!aiConfig?.enabled,
    aiProvider: aiConfig?.enabled ? aiConfig.provider : '',
    aiModel: aiConfig?.enabled ? aiConfig.model : '',
    vertexLocation: aiConfig?.enabled ? aiConfig.vertexLocation || '' : '',
    minAiScore: aiConfig?.enabled ? aiConfig.minAiScore : 0
  };
  const str = JSON.stringify(payload);
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

export async function getCachedFeed(profileId) {
  const key = `${FEED_CACHE_PREFIX}${profileId}`;
  const res = await ext.storage.local.get(key);
  return res[key] || null;
}

export async function setCachedFeed(profileId, feedData) {
  const key = `${FEED_CACHE_PREFIX}${profileId}`;
  await ext.storage.local.set({ [key]: feedData });
}

export async function clearCachedFeed(profileId) {
  const key = `${FEED_CACHE_PREFIX}${profileId}`;
  await ext.storage.local.remove(key);
}

export async function getAiCache() {
  const res = await ext.storage.local.get(AI_CACHE_KEY);
  return res[AI_CACHE_KEY] || {};
}

export async function setAiCache(cache) {
  // Keep cache bounded to latest 600 entries
  const keys = Object.keys(cache);
  if (keys.length > 600) {
    const sorted = keys.sort((a, b) => (cache[b].ts || 0) - (cache[a].ts || 0));
    const trimmed = {};
    for (const k of sorted.slice(0, 500)) trimmed[k] = cache[k];
    await ext.storage.local.set({ [AI_CACHE_KEY]: trimmed });
    return;
  }
  await ext.storage.local.set({ [AI_CACHE_KEY]: cache });
}

export async function getChannelCountryCache() {
  const res = await ext.storage.local.get(CHANNEL_COUNTRY_CACHE_KEY);
  const raw = res[CHANNEL_COUNTRY_CACHE_KEY] || {};
  const now = Date.now();
  const valid = {};
  for (const [k, entry] of Object.entries(raw)) {
    if (entry && typeof entry.country === 'string' && now - (entry.ts || 0) < COUNTRY_TTL_MS) {
      valid[k] = entry;
    }
  }
  return valid;
}

export async function mergeChannelCountryCache(updates) {
  if (!updates || Object.keys(updates).length === 0) return {};
  const current = await getChannelCountryCache();
  const now = Date.now();
  for (const [k, country] of Object.entries(updates)) {
    current[k] = { country: country || 'UNKNOWN', ts: now };
  }
  const keys = Object.keys(current);
  let toSave = current;
  if (keys.length > 2000) {
    const sorted = keys.sort((a, b) => (current[b].ts || 0) - (current[a].ts || 0));
    toSave = {};
    for (const k of sorted.slice(0, 1800)) toSave[k] = current[k];
  }
  await ext.storage.local.set({ [CHANNEL_COUNTRY_CACHE_KEY]: toSave });
  return toSave;
}

export async function incrementBlockedCount(delta) {
  if (!delta || delta <= 0) return;
  await updateState((state) => {
    const today = new Date().toISOString().slice(0, 10);
    if (!state.stats || state.stats.date !== today) {
      state.stats = {
        date: today,
        blockedToday: delta,
        blockedTotal: (state.stats?.blockedTotal || 0) + delta
      };
    } else {
      state.stats.blockedToday += delta;
      state.stats.blockedTotal += delta;
    }
    return state;
  });
}

export function sanitizeProfile(raw) {
  return createBlankProfile({
    ...raw,
    topics: (raw.topics || []).map((t) => t.trim()).filter(Boolean),
    queryModifiers: (raw.queryModifiers || []).map((t) => t.trim()).filter(Boolean),
    pinnedChannels: (raw.pinnedChannels || []).map((t) => t.trim()).filter(Boolean),
    blockedKeywords: (raw.blockedKeywords || []).map((t) => t.trim()).filter(Boolean),
    blockedChannels: (raw.blockedChannels || []).map((t) => t.trim()).filter(Boolean)
  });
}
