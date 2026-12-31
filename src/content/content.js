/**
 * FocusFeed YouTube Content Script.
 * Runs on https://www.youtube.com/*:
 * - Zero-flash home feed replacement with your active Focus Profile
 * - Real-time Watch page sidebar filtering + on-topic "Next Up" fill
 * - Shorts, Comments, and End-Screen distraction shields
 * - Search page 1-click "+ Add topic to Focus Profile" helper
 */

(async function initFocusFeed() {
  if (window.__FOCUSFEED_INITIALIZED__) return;
  window.__FOCUSFEED_INITIALIZED__ = true;

  const ext = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;

  // Prefer pre-loaded global bundles (Zen/Firefox MV3 safe), else dynamic ESM import (Chrome)
  let relevanceMod = globalThis.__FOCUSFEED_RELEVANCE__ || null;
  if (!relevanceMod) {
    try {
      relevanceMod = await import(ext.runtime.getURL('src/shared/relevance.js'));
    } catch (err) {
      console.error('[FocusFeed] Failed to load relevance module:', err);
    }
  }

  let parserMod = globalThis.__FOCUSFEED_PARSER__ || null;
  if (!parserMod) {
    try {
      parserMod = await import(ext.runtime.getURL('src/shared/youtube-parser.js'));
    } catch (err) {
      console.error('[FocusFeed] Failed to load youtube-parser module:', err);
    }
  }

  let state = null;
  let currentFeed = null;
  let isLoadingFeed = false;
  let isCheckingCountries = false;
  let isRefiningAi = false;
  let channelCountryCache = {};
  let loadGeneration = 0;
  let mountLock = null;
  let selectedTopic = 'ALL';
  let sortMode = 'relevance';
  let localFilterQuery = '';
  let showQueue = false;
  let peekBlocked = false;
  let shortsDismissedForUrl = null;
  let lastUrl = location.href;
  let sidebarObserver = null;
  let reportedBlockedIds = new Set();

  function getActiveProfile() {
    if (!state || !Array.isArray(state.profiles)) return null;
    return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0] || null;
  }

  function getPageType() {
    const p = location.pathname;
    if (p === '/' || p === '/index') return 'home';
    if (p.startsWith('/watch')) return 'watch';
    if (p.startsWith('/results')) return 'search';
    if (p.startsWith('/shorts')) return 'shorts';
    return 'other';
  }

  function sendMsg(payload) {
    if (typeof globalThis.browser !== 'undefined' && globalThis.browser.runtime?.sendMessage) {
      return globalThis.browser.runtime
        .sendMessage(payload)
        .then((resp) => resp || { ok: false })
        .catch((err) => ({ ok: false, error: err?.message }));
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err?.message });
      }
    });
  }

  function syncHomeChromeGeometry(rootEl = null) {
    const enabledHome = !!state?.enabled && getPageType() === 'home';
    const frosted = document.getElementById('frosted-glass');
    const masthead = document.getElementById('masthead-container');
    const mastHeight = Math.round(masthead?.getBoundingClientRect().height || 56);

    if (frosted) {
      if (enabledHome) {
        frosted.style.setProperty('height', `${mastHeight}px`, 'important');
        frosted.style.setProperty('max-height', `${mastHeight}px`, 'important');
        frosted.style.setProperty('min-height', '0px', 'important');
        frosted.style.setProperty('overflow', 'hidden', 'important');
      } else {
        frosted.style.removeProperty('height');
        frosted.style.removeProperty('max-height');
        frosted.style.removeProperty('min-height');
        frosted.style.removeProperty('overflow');
      }
    }

    const root = rootEl || document.getElementById('focusfeed-root');
    if (enabledHome && root && root.parentElement) {
      // Measure actual fixed top bar bottom vs root's natural top at scrollY=0 so header can NEVER be clipped
      const fixedBottom = Math.max(
        masthead?.getBoundingClientRect().bottom || 56,
        frosted?.getBoundingClientRect().bottom || 0
      );
      const rootRect = root.getBoundingClientRect();
      const naturalTop = rootRect.top + window.scrollY;
      const overlap = Math.max(0, Math.ceil(fixedBottom - naturalTop));
      root.style.paddingTop = `${Math.max(20, overlap + 16)}px`;
    }
  }

  function applyRootAttributes() {
    const html = document.documentElement;
    const page = getPageType();
    const profile = getActiveProfile();
    const enabled = !!state?.enabled;

    html.dataset.ffEnabled = enabled ? 'true' : 'false';
    html.dataset.ffPage = page;
    html.dataset.ffHideShorts = enabled && profile?.hideShorts ? 'true' : 'false';
    html.dataset.ffHideComments = enabled && profile?.hideComments ? 'true' : 'false';
    html.dataset.ffHideEndscreens = enabled && profile?.hideEndScreens ? 'true' : 'false';
    html.dataset.ffSidebarMode = profile?.sidebarMode || 'filter_and_fill';
    html.dataset.ffPeek = peekBlocked ? 'true' : 'false';

    if (profile?.color) {
      html.style.setProperty('--ff-accent', profile.color);
    }
    syncHomeChromeGeometry();
  }

  // Apply zero-flash attributes ASAP before full DOM loads
  try {
    const stored = await ext.storage.local.get('focusfeed_state');
    if (stored?.focusfeed_state) {
      state = stored.focusfeed_state;
      applyRootAttributes();
    }
  } catch {
    // fallback to message below
  }

  function showToast(text) {
    let toast = document.getElementById('focusfeed-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'focusfeed-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = text;
    toast.classList.add('visible');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('visible'), 2600);
  }

  function esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function waitForElement(selector, timeoutMs = 8000) {
    return new Promise((resolve) => {
      const existing = document.querySelector(selector);
      if (existing) return resolve(existing);
      const observer = new MutationObserver(() => {
        const el = document.querySelector(selector);
        if (el) {
          observer.disconnect();
          resolve(el);
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => {
        observer.disconnect();
        resolve(document.querySelector(selector));
      }, timeoutMs);
    });
  }

  // ==========================================================================
  // SAME-ORIGIN YOUTUBE INNERTUBE FETCHER (credentials: 'omit', zero consent walls)
  // ==========================================================================

  const FRESHNESS_PARAMS = {
    any: 'EgIQAQ==',
    year: 'EgQIBRAB',
    month: 'EgQIBBAB',
    week: 'EgQIAxAB'
  };

  async function runPool(items, concurrency, worker) {
    const results = [];
    let idx = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (idx < items.length) {
        const current = idx++;
        results[current] = await worker(items[current]);
      }
    });
    await Promise.all(runners);
    return results;
  }

  async function fetchTimed(url, options, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTopicInPage(queryObj, freshness, region) {
    const gl = region && region !== 'ANY' ? region : 'US';
    const params = FRESHNESS_PARAMS[freshness] || FRESHNESS_PARAMS.year;
    let innerErr = '';

    // 1. Primary: Same-origin InnerTube JSON API (fast, no consent redirect, zero cookies)
    try {
      const res = await fetchTimed(
        '/youtubei/v1/search?prettyPrint=false',
        {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            context: {
              client: {
                clientName: 'WEB',
                clientVersion: '2.20261201.00.00',
                hl: 'en',
                gl
              }
            },
            query: queryObj.query,
            params
          })
        },
        8000
      );
      if (res.ok) {
        const data = await res.json();
        const videos = parserMod.extractVideosFromInitialData(data);
        if (videos.length > 0) {
          return {
            videos: videos.map((v) => ({ ...v, sourceTopic: queryObj.topic, sourceType: 'topic' })),
            error: null
          };
        }
        innerErr = 'InnerTube returned 0 videos';
      } else {
        innerErr = `InnerTube HTTP ${res.status}`;
      }
    } catch (err) {
      innerErr = `InnerTube ${err?.name === 'AbortError' ? 'timeout' : err?.message || 'error'}`;
    }

    // 2. Fallback: Same-origin HTML /results GET (credentials: 'omit')
    try {
      const sp = encodeURIComponent(params);
      const url = `/results?search_query=${encodeURIComponent(
        queryObj.query
      )}&sp=${sp}&gl=${encodeURIComponent(gl)}&hl=en`;
      const res = await fetchTimed(url, { method: 'GET', credentials: 'omit', cache: 'no-store' }, 8000);
      if (!res.ok) return { videos: [], error: `${innerErr}; HTML HTTP ${res.status}` };
      const html = await res.text();
      if (res.url && res.url.includes('consent.')) {
        return { videos: [], error: `${innerErr}; redirected to YouTube cookie consent` };
      }
      const { videos } = parserMod.parseYouTubeHtml(html);
      return {
        videos: videos.map((v) => ({ ...v, sourceTopic: queryObj.topic, sourceType: 'topic' })),
        error: videos.length === 0 ? `${innerErr}; HTML parsed 0 videos` : null
      };
    } catch (err) {
      return { videos: [], error: `${innerErr}; HTML ${err?.message || 'error'}` };
    }
  }

  async function fetchPinnedChannelInPage(channelRef, region) {
    const trimmed = (channelRef || '').trim();
    if (!trimmed) return { videos: [], error: null };

    let channelUrl = null;
    if (/^https?:\/\/(www\.)?youtube\.com\//i.test(trimmed)) {
      channelUrl = `${trimmed.replace(/\/+(videos|shorts|streams|featured)?\/?$/i, '')}/videos`;
    } else if (trimmed.startsWith('@')) {
      channelUrl = `https://www.youtube.com/${trimmed}/videos`;
    } else if (/^UC[a-zA-Z0-9_-]{20,}$/.test(trimmed)) {
      channelUrl = `https://www.youtube.com/channel/${trimmed}/videos`;
    }

    if (channelUrl) {
      try {
        const res = await fetch(channelUrl, { method: 'GET', credentials: 'omit', cache: 'no-store' });
        if (res.ok) {
          const { videos } = parserMod.parseYouTubeHtml(await res.text());
          if (videos.length > 0) {
            return {
              videos: videos.slice(0, 12).map((v) => ({
                ...v,
                sourceTopic: 'Pinned Channel',
                sourceType: 'pinned'
              })),
              error: null
            };
          }
        }
      } catch {
        // Fallback to InnerTube search below
      }
    }

    // Fallback: search by channel name/handle via InnerTube and filter to that channel
    const searchRes = await fetchTopicInPage({ query: trimmed, topic: 'Pinned Channel' }, 'any', region);
    return {
      videos: searchRes.videos
        .filter((v) => relevanceMod.isChannelMatch(v, [trimmed]))
        .slice(0, 10)
        .map((v) => ({ ...v, sourceTopic: 'Pinned Channel', sourceType: 'pinned' })),
      error: searchRes.error
    };
  }

  function getChannelPathKey(video) {
    if (video?.channelUrl) {
      try {
        const u = new URL(video.channelUrl, 'https://www.youtube.com');
        const p = u.pathname.replace(/\/+(videos|about|featured|shorts|streams)?\/?$/i, '');
        if (p && p !== '/') return p.toLowerCase();
      } catch {
        // ignore
      }
    }
    if (video?.channelId) {
      return `/channel/${video.channelId}`.toLowerCase();
    }
    return '';
  }

  async function ensureChannelCountryCacheLoaded() {
    if (Object.keys(channelCountryCache).length > 0) return;
    const resp = await sendMsg({ type: 'GET_CHANNEL_COUNTRIES' });
    if (resp?.ok && resp.countries) {
      channelCountryCache = resp.countries;
    }
  }

  function attachCachedCountries(videos) {
    for (const v of videos) {
      const key = getChannelPathKey(v);
      if (key && channelCountryCache[key]?.country) {
        v.channelCountry = channelCountryCache[key].country;
      }
    }
  }

  async function lookupChannelCountryInPage(channelPath) {
    try {
      const res = await fetchTimed(
        `${channelPath}/about?hl=en`,
        { method: 'GET', credentials: 'omit', cache: 'no-store' },
        5500
      );
      if (!res.ok) return null;
      const html = await res.text();
      if (res.url && res.url.includes('consent.')) return null;
      return parserMod.extractChannelCountryFromHtml(html) || 'UNKNOWN';
    } catch {
      return null;
    }
  }

  async function resolveCountriesForVideos(videos) {
    if (!parserMod?.extractChannelCountryFromHtml) return {};
    await ensureChannelCountryCacheLoaded();

    const toFetch = new Map();
    for (const v of videos) {
      const key = getChannelPathKey(v);
      if (!key) continue;
      if (channelCountryCache[key]?.country) {
        v.channelCountry = channelCountryCache[key].country;
      } else if (!toFetch.has(key)) {
        // Preserve original case path for YouTube URL
        let origPath = '';
        if (v.channelUrl) {
          try {
            origPath = new URL(v.channelUrl, 'https://www.youtube.com').pathname.replace(
              /\/+(videos|about|featured|shorts|streams)?\/?$/i,
              ''
            );
          } catch {}
        }
        if (!origPath && v.channelId) origPath = `/channel/${v.channelId}`;
        if (origPath) toFetch.set(key, origPath);
      }
    }

    if (toFetch.size === 0) return {};

    const entries = [...toFetch.entries()];
    const updates = {};
    await runPool(entries, 6, async ([key, origPath]) => {
      const country = await lookupChannelCountryInPage(origPath);
      if (country) {
        updates[key] = country;
        channelCountryCache[key] = { country, ts: Date.now() };
      }
    });

    if (Object.keys(updates).length > 0) {
      await sendMsg({ type: 'SAVE_CHANNEL_COUNTRIES', updates });
    }

    attachCachedCountries(videos);
    return updates;
  }

  async function fetchFeedCandidatesInPage(profile) {
    const queries = relevanceMod.buildSearchQueriesForProfile(profile);
    const pinned = (profile.pinnedChannels || []).slice(0, 8);
    const freshness = profile.freshness || 'year';
    const region = profile.searchRegion || 'US';

    const tasks = [
      ...queries.map((q) => () => fetchTopicInPage(q, freshness, region)),
      ...pinned.map((ch) => () => fetchPinnedChannelInPage(ch, region))
    ];

    const batches = await runPool(tasks, 4, (fn) => fn());
    const candidates = [];
    const fetchErrors = [];
    for (const b of batches) {
      if (b?.videos?.length) candidates.push(...b.videos);
      if (b?.error) fetchErrors.push(b.error);
    }
    return { candidates, fetchErrors };
  }

  // ==========================================================================
  // FETCH FEED & CACHE
  // ==========================================================================

  async function loadFeed(forceRefresh = false) {
    const profile = getActiveProfile();
    if (!profile) return;
    const gen = ++loadGeneration;
    isLoadingFeed = true;
    isCheckingCountries = false;
    isRefiningAi = false;
    if (forceRefresh) {
      currentFeed = null;
    }
    renderHomeFeed();

    await ensureChannelCountryCacheLoaded();
    if (gen !== loadGeneration) return;

    // Step 1: Try instant valid cache unless forced refresh
    if (!forceRefresh) {
      const cacheResp = await sendMsg({
        type: 'GET_CACHED_FEED',
        profileId: profile.id,
        forceRefresh: false
      });
      if (gen !== loadGeneration) return;
      if (cacheResp?.ok && cacheResp.feed?.videos?.length > 0) {
        isLoadingFeed = false;
        currentFeed = cacheResp.feed;
        if (cacheResp.state) state = cacheResp.state;
        // Also strip any newly discovered India-located channels from cached feed
        if (profile.excludeIndianContent !== false && relevanceMod?.isExcludedChannelCountry) {
          attachCachedCountries(currentFeed.videos);
          currentFeed.videos = currentFeed.videos.filter(
            (v) => !relevanceMod.isExcludedChannelCountry(v.channelCountry, profile)
          );
        }
        if (getPageType() === 'home') renderHomeFeed();
        if (getPageType() === 'watch') updateWatchSidebar();
        return;
      }
    }

    // Step 2: Fetch same-origin on youtube.com via InnerTube JSON API + instant Stage 1 Hybrid curation
    let resp;
    if (relevanceMod && parserMod) {
      const hasCriteria =
        (profile.topics && profile.topics.length > 0) ||
        (profile.pinnedChannels && profile.pinnedChannels.length > 0);
      if (!hasCriteria) {
        resp = { ok: true, feed: { profileId: profile.id, videos: [], totalFetched: 0, filteredOut: 0 } };
      } else {
        const { candidates, fetchErrors } = await fetchFeedCandidatesInPage(profile);
        if (gen !== loadGeneration) return;
        // Attach already-cached official channel countries BEFORE curation so known India channels are dropped immediately
        attachCachedCountries(candidates);
        // Stage 1: Instant Smart Hybrid render (~15ms, never waits on slow LLM!)
        resp = await sendMsg({
          type: 'CURATE_FEED',
          profileId: profile.id,
          candidates,
          fetchErrors,
          skipAi: true
        });
      }
    } else {
      resp = await sendMsg({
        type: 'GET_FEED',
        profileId: profile.id,
        forceRefresh
      });
    }

    if (gen !== loadGeneration) return;

    isLoadingFeed = false;
    if (resp?.ok) {
      currentFeed = resp.feed;
      if (resp.state) state = resp.state;
    } else {
      currentFeed = {
        videos: [],
        error: resp?.error || 'Could not load Focus Feed.'
      };
    }

    const needsCountryCheck =
      profile.excludeIndianContent !== false &&
      Array.isArray(currentFeed?.videos) &&
      currentFeed.videos.some((v) => {
        const key = getChannelPathKey(v);
        return key && !channelCountryCache[key]?.country;
      });

    if (needsCountryCheck) {
      isCheckingCountries = true;
    }

    // Render Stage 1 feed immediately so user sees videos in ~1-2 seconds!
    if (getPageType() === 'home') renderHomeFeed();
    if (getPageType() === 'watch') updateWatchSidebar();

    // Stage 2A: Verify official YouTube /about channel country for uncached channels & remove India-located channels
    if (needsCountryCheck && currentFeed?.videos?.length > 0) {
      await resolveCountriesForVideos(currentFeed.videos);
      if (gen !== loadGeneration) return;
      isCheckingCountries = false;

      if (relevanceMod?.isExcludedChannelCountry) {
        const before = currentFeed.videos.length;
        currentFeed.videos = currentFeed.videos.filter(
          (v) => !relevanceMod.isExcludedChannelCountry(v.channelCountry, profile)
        );
        const removed = before - currentFeed.videos.length;
        if (removed > 0) {
          currentFeed.filteredOut = (currentFeed.filteredOut || 0) + removed;
        }
      }

      if (getPageType() === 'home') renderHomeFeed();
      if (getPageType() === 'watch') updateWatchSidebar();
    }

    // Stage 2B: Background Vertex AI / LLM refinement (runs after country check so AI doesn't waste tokens on India channels)
    const shouldRefineAi =
      !!state?.ai?.enabled &&
      Array.isArray(currentFeed?.videos) &&
      currentFeed.videos.length > 0 &&
      !currentFeed.usedAi;

    if (shouldRefineAi) {
      isRefiningAi = true;
      if (getPageType() === 'home') renderHomeFeed();

      const aiResp = await sendMsg({
        type: 'REFINE_FEED_AI',
        profileId: profile.id,
        feed: currentFeed
      });
      if (gen !== loadGeneration) return;
      isRefiningAi = false;
      if (aiResp?.ok && aiResp.feed?.videos?.length > 0) {
        currentFeed = aiResp.feed;
        if (aiResp.state) state = aiResp.state;
      } else if (!aiResp?.ok && currentFeed) {
        currentFeed.aiWarning = aiResp?.error || 'AI refinement skipped; showing Smart Hybrid feed.';
      }
      if (getPageType() === 'home') renderHomeFeed();
      if (getPageType() === 'watch') updateWatchSidebar();
    }
  }

  // ==========================================================================
  // HOMEPAGE FOCUS FEED UI
  // ==========================================================================

  function removePausedPill() {
    document.getElementById('focusfeed-paused-pill')?.remove();
  }

  function renderPausedPill() {
    removePausedPill();
    if (state?.enabled) return;
    const profile = getActiveProfile();
    if (!profile || !document.body) return;

    const pill = document.createElement('div');
    pill.id = 'focusfeed-paused-pill';
    pill.innerHTML = `
      <span>${esc(profile.emoji || '🎯')} FocusFeed paused</span>
      <button class="ff-btn ff-btn-primary" id="ff-resume-btn">Resume ${esc(profile.name)}</button>
    `;
    document.body.appendChild(pill);
    pill.querySelector('#ff-resume-btn')?.addEventListener('click', async () => {
      const resp = await sendMsg({ type: 'SET_ENABLED', enabled: true });
      if (resp?.state) {
        state = resp.state;
        onRouteOrStateChange(true);
      }
    });
  }

  function findActiveHomeHost() {
    return (
      document.querySelector('ytd-browse[page-subtype="home"]:not([hidden]) #primary') ||
      document.querySelector('ytd-browse[page-subtype="home"]:not([hidden])') ||
      document.querySelector('ytd-browse[role="main"]:not([hidden]) #primary') ||
      document.querySelector('ytd-browse[page-subtype="home"] #primary')
    );
  }

  async function ensureHomeMount() {
    // Deduplicate if YouTube SPA hydration left any stray root behind
    const existingRoots = document.querySelectorAll('#focusfeed-root');
    if (existingRoots.length > 1) {
      existingRoots.forEach((el, idx) => {
        if (idx > 0) el.remove();
      });
    }

    const hostNow = findActiveHomeHost();
    let root = document.getElementById('focusfeed-root');
    if (root && hostNow && root.parentElement === hostNow) {
      if (hostNow.firstElementChild !== root) hostNow.prepend(root);
      return root;
    }

    // Serialize concurrent async mounts so two FocusFeeds can NEVER be created
    if (mountLock) return mountLock;

    mountLock = (async () => {
      try {
        const host =
          findActiveHomeHost() ||
          (await waitForElement('ytd-browse[page-subtype="home"]:not([hidden]) #primary', 4500)) ||
          (await waitForElement('ytd-browse[page-subtype="home"] #primary', 2500)) ||
          document.querySelector('#page-manager');

        if (!host) return null;

        // Re-check after await and remove any duplicates
        document.querySelectorAll('#focusfeed-root').forEach((el, idx) => {
          if (idx > 0) el.remove();
        });

        let el = document.getElementById('focusfeed-root');
        if (!el) {
          el = document.createElement('section');
          el.id = 'focusfeed-root';
        }
        if (el.parentElement !== host || host.firstElementChild !== el) {
          host.prepend(el);
        }
        return el;
      } finally {
        mountLock = null;
      }
    })();

    return mountLock;
  }

  function getFilteredAndSortedVideos() {
    let list = Array.isArray(currentFeed?.videos) ? [...currentFeed.videos] : [];

    // Filter by selected topic chip (exact topic match, merged sourceTopics, OR topic tokens in title/snippet)
    if (selectedTopic === '__PINNED__') {
      list = list.filter((v) => v.isPinnedChannel);
    } else if (selectedTopic !== 'ALL') {
      const target = selectedTopic.toLowerCase();
      const topicTokens = (
        relevanceMod?.tokenize ? relevanceMod.tokenize(selectedTopic) : target.split(/\s+/)
      ).filter((w) => w.length >= 3);
      if (target.includes('d2c') && !topicTokens.includes('dtc')) topicTokens.push('dtc');
      if (target.includes('dtc') && !topicTokens.includes('d2c')) topicTokens.push('d2c');

      list = list.filter((v) => {
        if ((v.matchedTopics || []).some((t) => t.toLowerCase() === target)) return true;
        if ((v.sourceTopics || []).some((t) => t.toLowerCase() === target)) return true;
        if ((v.sourceTopic || '').toLowerCase() === target) return true;
        if (topicTokens.length > 0) {
          const hay = ` ${(v.title || '').toLowerCase()} ${(v.snippet || '').toLowerCase()} `;
          return topicTokens.some((tok) => hay.includes(tok));
        }
        return false;
      });
    }

    // Filter by inline keyword filter
    if (localFilterQuery.trim()) {
      const q = localFilterQuery.trim().toLowerCase();
      list = list.filter(
        (v) =>
          (v.title || '').toLowerCase().includes(q) ||
          (v.channelName || '').toLowerCase().includes(q) ||
          (v.snippet || '').toLowerCase().includes(q)
      );
    }

    // Sort
    if (sortMode === 'newest') {
      list.sort((a, b) => (a.ageDays ?? 999) - (b.ageDays ?? 999));
    } else if (sortMode === 'longest') {
      list.sort((a, b) => (b.durationSec ?? 0) - (a.durationSec ?? 0));
    } else if (sortMode === 'views') {
      list.sort((a, b) => (b.viewsCount ?? 0) - (a.viewsCount ?? 0));
    }
    // default 'relevance' preserves diversified relevance order from feed-engine

    return list;
  }

  async function renderHomeFeed() {
    const page = getPageType();
    const existingRoot = document.getElementById('focusfeed-root');

    if (page !== 'home' || !state?.enabled) {
      if (existingRoot) existingRoot.remove();
      if (!state?.enabled) renderPausedPill();
      return;
    }

    removePausedPill();
    const root = await ensureHomeMount();
    if (!root) return;

    const profile = getActiveProfile();
    if (!profile) return;

    const queueIds = new Set((state.queue || []).map((q) => q.videoId));
    const filteredVideos = getFilteredAndSortedVideos();
    const hasPinned = (currentFeed?.videos || []).some((v) => v.isPinnedChannel);

    const profileOptionsHtml = (state.profiles || [])
      .map(
        (p) =>
          `<option value="${esc(p.id)}" ${p.id === profile.id ? 'selected' : ''}>${esc(
            `${p.emoji || '🎯'} ${p.name}`
          )}</option>`
      )
      .join('');

    const topicChipsHtml = [
      `<button class="ff-chip ${selectedTopic === 'ALL' ? 'active' : ''}" data-topic="ALL">All Topics</button>`,
      ...(profile.topics || []).map(
        (t) =>
          `<button class="ff-chip ${selectedTopic === t ? 'active' : ''}" data-topic="${esc(t)}">${esc(t)}</button>`
      ),
      hasPinned
        ? `<button class="ff-chip ${selectedTopic === '__PINNED__' ? 'active' : ''}" data-topic="__PINNED__">⭐ Pinned Channels</button>`
        : ''
    ].join('');

    const modeBadge = isCheckingCountries
      ? '🌍 Checking channel countries...'
      : isRefiningAi
      ? `✨ Refining with ${esc(state.ai?.model || 'AI')}...`
      : currentFeed?.usedAi
      ? `✨ AI Curated (${esc(state.ai?.model || 'AI')})`
      : `🎯 Smart Hybrid (${esc(profile.strictness || 'strict')})`;

    const summaryText = currentFeed
      ? `${filteredVideos.length} videos shown${
          currentFeed.filteredOut > 0 ? ` • ${currentFeed.filteredOut} off-topic removed` : ''
        }`
      : 'Curating your focus feed...';

    const queueHtml =
      showQueue && (state.queue || []).length > 0
        ? `
      <div class="ff-queue-panel">
        <div class="ff-queue-header">
          <span>🕒 Focus Watch Queue (${state.queue.length})</span>
          <button class="ff-btn ff-btn-subtle" id="ff-clear-queue">Clear Queue</button>
        </div>
        <div class="ff-queue-list">
          ${state.queue
            .map(
              (q) => `
            <div class="ff-queue-item">
              <a href="${esc(q.url)}">
                <img class="ff-queue-thumb" src="${esc(q.thumbnail)}" alt="" loading="lazy" />
              </a>
              <div class="ff-queue-body">
                <a class="ff-queue-title" href="${esc(q.url)}">${esc(q.title)}</a>
                <button class="ff-shield-btn" data-remove-queue="${esc(q.videoId)}" title="Remove">✕</button>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `
        : '';

    const warningHtml = currentFeed?.aiWarning
      ? `<div class="ff-banner"><span>⚠️ ${esc(currentFeed.aiWarning)}</span><button class="ff-shield-btn" id="ff-open-ai-settings">AI Settings</button></div>`
      : '';

    let contentHtml = '';
    if (isLoadingFeed && filteredVideos.length === 0) {
      contentHtml = `
        <div class="ff-grid">
          ${Array.from({ length: 12 })
            .map(
              () => `
            <div class="ff-skeleton-card">
              <div class="ff-skeleton-thumb"></div>
              <div class="ff-skeleton-line" style="width:88%"></div>
              <div class="ff-skeleton-line" style="width:55%"></div>
            </div>
          `
            )
            .join('')}
        </div>
      `;
    } else if (!profile.topics?.length && !profile.pinnedChannels?.length) {
      contentHtml = `
        <div class="ff-empty">
          <h3>Add your first interests to generate your feed</h3>
          <p>Type a topic above (like "B2B Sales", "Digital Marketing", or "DTC Brands") or open Profile Studio.</p>
          <button class="ff-btn ff-btn-primary" id="ff-empty-studio">Open Profile Studio</button>
        </div>
      `;
    } else if (filteredVideos.length === 0) {
      const isTopicSubFilter = selectedTopic !== 'ALL' || localFilterQuery.trim() !== '';
      contentHtml = `
        <div class="ff-empty">
          <h3>No videos matched ${isTopicSubFilter ? `"${esc(localFilterQuery.trim() || selectedTopic)}"` : 'this filter'}</h3>
          <p>${
            currentFeed?.error
              ? esc(currentFeed.error)
              : isTopicSubFilter
              ? 'Click Refresh to pull fresh videos for all topics, or switch back to All Topics.'
              : 'Click Refresh to fetch a fresh batch, or relax strictness / AI score threshold in Profile Studio.'
          }</p>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
            ${
              isTopicSubFilter
                ? '<button class="ff-btn" id="ff-empty-show-all">Show All Topics</button>'
                : ''
            }
            <button class="ff-btn ff-btn-primary" id="ff-empty-refresh">↻ Refresh Focus Feed</button>
          </div>
        </div>
      `;
    } else {
      contentHtml = `
        <div class="ff-grid">
          ${filteredVideos
            .map((v) => {
              const inQueue = queueIds.has(v.videoId);
              const badgeText = v.isPinnedChannel
                ? '⭐ Pinned'
                : v.aiScore !== null && v.aiScore !== undefined
                ? `✨ ${v.aiScore}%`
                : `${v.finalScore}% match`;
              const badgeTitle = v.aiReason ? `AI note: ${v.aiReason}` : `Relevance score: ${v.finalScore}%`;
              const avatarHtml = v.channelAvatar
                ? `<img class="ff-avatar" src="${esc(v.channelAvatar)}" alt="" loading="lazy" />`
                : `<div class="ff-avatar">${esc((v.channelName || '?')[0].toUpperCase())}</div>`;

              const metaParts = [v.viewsText, v.publishedText].filter(Boolean).join(' • ');
              const topicPills = (v.matchedTopics || [])
                .slice(0, 2)
                .map((t) => `<span class="ff-topic-pill">${esc(t)}</span>`)
                .join('');

              return `
                <article class="ff-card" data-video-id="${esc(v.videoId)}">
                  <div class="ff-card-actions">
                    <button class="ff-icon-btn ${inQueue ? 'saved' : ''}" data-action="queue" data-id="${esc(
                v.videoId
              )}" title="${inQueue ? 'Remove from Focus Queue' : 'Add to Focus Queue'}">${
                inQueue ? '✓' : '🕒'
              }</button>
                    <button class="ff-icon-btn" data-action="pin" data-id="${esc(
                v.videoId
              )}" title="Pin channel to this profile">📌</button>
                    <button class="ff-icon-btn" data-action="block" data-id="${esc(
                v.videoId
              )}" title="Block this channel from profile">🚫</button>
                  </div>
                  <a class="ff-thumb-wrap" href="${esc(v.url)}">
                    <img class="ff-thumb" src="${esc(v.thumbnail)}" alt="${esc(v.title)}" loading="lazy" />
                    <span class="ff-score-badge ${v.isPinnedChannel ? 'pinned' : ''}" title="${esc(
                badgeTitle
              )}">${esc(badgeText)}</span>
                    ${v.durationText ? `<span class="ff-duration">${esc(v.durationText)}</span>` : ''}
                  </a>
                  <div class="ff-card-meta">
                    ${avatarHtml}
                    <div class="ff-card-info">
                      <a class="ff-card-title" href="${esc(v.url)}" title="${esc(v.title)}">${esc(v.title)}</a>
                      <a class="ff-card-channel" href="${esc(v.channelUrl || '#')}">${esc(v.channelName)}</a>
                      ${metaParts ? `<div class="ff-card-stats">${esc(metaParts)}</div>` : ''}
                      ${topicPills ? `<div class="ff-card-tags">${topicPills}</div>` : ''}
                    </div>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      `;
    }

    root.innerHTML = `
      <div class="ff-header">
        <div class="ff-header-left">
          <span class="ff-brand-badge">
            <span class="ff-profile-dot"></span>
            FocusFeed
          </span>
          <select class="ff-select" id="ff-profile-select" aria-label="Active Focus Profile">
            ${profileOptionsHtml}
          </select>
          <span class="ff-mode-tag">${modeBadge}</span>
          <span class="ff-meta-summary">${esc(summaryText)}</span>
        </div>
        <div class="ff-header-right">
          <button class="ff-btn" id="ff-queue-toggle">🕒 Queue (${(state.queue || []).length})</button>
          <button class="ff-btn" id="ff-refresh-btn">${isLoadingFeed ? '⏳ Refreshing...' : '↻ Refresh'}</button>
          <button class="ff-btn" id="ff-studio-btn">⚙️ Edit Profile</button>
          <button class="ff-btn ff-btn-subtle" id="ff-pause-btn" title="Switch back to normal YouTube feed">Pause Focus</button>
        </div>
      </div>

      <div class="ff-controls-row">
        <div class="ff-topics-bar">
          ${topicChipsHtml}
          <form class="ff-inline-add" id="ff-quick-topic-form">
            <input class="ff-inline-input" id="ff-quick-topic-input" type="text" placeholder="+ Add interest topic..." />
          </form>
        </div>
        <div class="ff-sort-tools">
          <input class="ff-search-filter" id="ff-filter-input" type="search" placeholder="Filter this feed..." value="${esc(
            localFilterQuery
          )}" />
          <select class="ff-select" id="ff-sort-select" aria-label="Sort videos">
            <option value="relevance" ${sortMode === 'relevance' ? 'selected' : ''}>Top Relevance</option>
            <option value="newest" ${sortMode === 'newest' ? 'selected' : ''}>Newest First</option>
            <option value="longest" ${sortMode === 'longest' ? 'selected' : ''}>Deep Dives (Longest)</option>
            <option value="views" ${sortMode === 'views' ? 'selected' : ''}>Most Viewed</option>
          </select>
        </div>
      </div>

      ${warningHtml}
      ${queueHtml}
      ${contentHtml}
    `;

    bindHomeEvents(root, filteredVideos);
    syncHomeChromeGeometry(root);
    requestAnimationFrame(() => syncHomeChromeGeometry(root));
  }

  function bindHomeEvents(root, visibleVideos) {
    root.querySelector('#ff-profile-select')?.addEventListener('change', async (e) => {
      selectedTopic = 'ALL';
      localFilterQuery = '';
      currentFeed = null;
      const resp = await sendMsg({ type: 'SET_ACTIVE_PROFILE', profileId: e.target.value });
      if (resp?.state) {
        state = resp.state;
        applyRootAttributes();
        loadFeed(false);
      }
    });

    root.querySelector('#ff-refresh-btn')?.addEventListener('click', () => {
      loadFeed(true);
    });

    root.querySelector('#ff-studio-btn')?.addEventListener('click', () => {
      sendMsg({ type: 'OPEN_OPTIONS' });
    });

    root.querySelector('#ff-open-ai-settings')?.addEventListener('click', () => {
      sendMsg({ type: 'OPEN_OPTIONS' });
    });

    root.querySelector('#ff-empty-studio')?.addEventListener('click', () => {
      sendMsg({ type: 'OPEN_OPTIONS' });
    });

    root.querySelector('#ff-empty-show-all')?.addEventListener('click', () => {
      selectedTopic = 'ALL';
      localFilterQuery = '';
      renderHomeFeed();
    });

    root.querySelector('#ff-empty-refresh')?.addEventListener('click', () => {
      loadFeed(true);
    });

    root.querySelector('#ff-pause-btn')?.addEventListener('click', async () => {
      const resp = await sendMsg({ type: 'SET_ENABLED', enabled: false });
      if (resp?.state) {
        state = resp.state;
        onRouteOrStateChange(false);
        showToast('FocusFeed paused — showing normal YouTube feed');
      }
    });

    root.querySelector('#ff-queue-toggle')?.addEventListener('click', () => {
      showQueue = !showQueue;
      renderHomeFeed();
    });

    root.querySelector('#ff-clear-queue')?.addEventListener('click', async () => {
      const resp = await sendMsg({ type: 'CLEAR_QUEUE' });
      if (resp?.state) {
        state = resp.state;
        renderHomeFeed();
        showToast('Cleared Focus Queue');
      }
    });

    root.querySelectorAll('[data-remove-queue]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const videoId = btn.dataset.removeQueue;
        const resp = await sendMsg({ type: 'TOGGLE_QUEUE_VIDEO', video: { videoId } });
        if (resp?.state) {
          state = resp.state;
          renderHomeFeed();
        }
      });
    });

    root.querySelectorAll('.ff-chip[data-topic]').forEach((chip) => {
      chip.addEventListener('click', () => {
        selectedTopic = chip.dataset.topic;
        renderHomeFeed();
      });
    });

    root.querySelector('#ff-quick-topic-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = root.querySelector('#ff-quick-topic-input');
      const topic = (input?.value || '').trim();
      if (!topic) return;
      input.value = '';
      const resp = await sendMsg({ type: 'ADD_TOPIC_TO_ACTIVE', topic });
      if (resp?.state) {
        state = resp.state;
        showToast(`Added "${topic}" — refreshing feed...`);
        loadFeed(true);
      }
    });

    const filterInput = root.querySelector('#ff-filter-input');
    filterInput?.addEventListener('input', (e) => {
      localFilterQuery = e.target.value;
      const caret = e.target.selectionStart;
      renderHomeFeed().then(() => {
        const nextInput = document.getElementById('ff-filter-input');
        if (nextInput) {
          nextInput.focus();
          try {
            nextInput.setSelectionRange(caret, caret);
          } catch {}
        }
      });
    });

    root.querySelector('#ff-sort-select')?.addEventListener('change', (e) => {
      sortMode = e.target.value;
      renderHomeFeed();
    });

    // Card quick actions (Queue / Pin / Block)
    const videoById = new Map(visibleVideos.map((v) => [v.videoId, v]));
    root.querySelectorAll('.ff-icon-btn[data-action]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const action = btn.dataset.action;
        const video = videoById.get(btn.dataset.id);
        if (!video) return;

        if (action === 'queue') {
          const resp = await sendMsg({ type: 'TOGGLE_QUEUE_VIDEO', video });
          if (resp?.state) {
            state = resp.state;
            renderHomeFeed();
            showToast('Updated Focus Queue');
          }
        } else if (action === 'pin') {
          const resp = await sendMsg({
            type: 'PIN_CHANNEL',
            channelName: video.channelName,
            channelUrl: video.channelUrl
          });
          if (resp?.state) {
            state = resp.state;
            showToast(`Pinned "${video.channelName}" to your profile!`);
            loadFeed(true);
          }
        } else if (action === 'block') {
          const resp = await sendMsg({
            type: 'BLOCK_CHANNEL',
            channelName: video.channelName,
            channelUrl: video.channelUrl
          });
          if (resp?.state) {
            state = resp.state;
            if (currentFeed?.videos) {
              currentFeed.videos = currentFeed.videos.filter(
                (v) => v.channelName !== video.channelName
              );
            }
            renderHomeFeed();
            showToast(`Blocked "${video.channelName}" from this profile`);
          }
        }
      });
    });
  }

  // ==========================================================================
  // WATCH PAGE FOCUS SHIELD & SIDEBAR FILTERING
  // ==========================================================================

  function extractDomVideoCard(el) {
    // Supports both classic ytd-compact-video-renderer & newer yt-lockup-view-model
    const titleEl =
      el.querySelector('#video-title') ||
      el.querySelector('.yt-lockup-metadata-view-model-wiz__title') ||
      el.querySelector('h3 a') ||
      el.querySelector('h3');
    const title = (titleEl?.textContent || '').trim();
    if (!title) return null;

    const channelEl =
      el.querySelector('ytd-channel-name yt-formatted-string') ||
      el.querySelector('#channel-name') ||
      el.querySelector('.yt-content-metadata-view-model-wiz__metadata-text');
    const channelName = (channelEl?.textContent || '').trim();

    const linkEl = el.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
    const href = linkEl?.getAttribute('href') || '';
    const isShort = href.includes('/shorts/');
    const idMatch = href.match(/(?:v=|\/shorts\/)([a-zA-Z0-9_-]{6,})/);
    const videoId = idMatch ? idMatch[1] : `${title.slice(0, 24)}:${channelName}`;

    const channelLinkEl = el.querySelector('a[href^="/@"], a[href^="/channel/"]');
    const channelUrl = channelLinkEl ? `https://www.youtube.com${channelLinkEl.getAttribute('href')}` : '';
    const key = channelUrl ? getChannelPathKey({ channelUrl }) : '';
    const channelCountry = key ? channelCountryCache[key]?.country || '' : '';

    return {
      videoId,
      title,
      channelName,
      channelUrl,
      channelCountry,
      snippet: '',
      isShort
    };
  }

  async function updateWatchSidebar() {
    if (getPageType() !== 'watch') {
      document.getElementById('focusfeed-watch-shield')?.remove();
      return;
    }

    if (!state?.enabled) {
      document.getElementById('focusfeed-watch-shield')?.remove();
      document.querySelectorAll('[data-ff-blocked="true"]').forEach((el) => {
        delete el.dataset.ffBlocked;
      });
      renderPausedPill();
      return;
    }

    removePausedPill();
    const profile = getActiveProfile();
    if (!profile || !relevanceMod) return;

    const secondary = await waitForElement('#secondary-inner, #secondary', 4000);
    if (!secondary) return;

    const vocab = relevanceMod.buildProfileVocabulary(profile);
    const sidebarItems = secondary.querySelectorAll(
      '#related ytd-compact-video-renderer, #related yt-lockup-view-model'
    );

    let blockedCount = 0;
    let allowedCount = 0;
    let newlyBlocked = 0;

    if (profile.sidebarMode === 'hide_all') {
      blockedCount = sidebarItems.length;
    } else {
      sidebarItems.forEach((el) => {
        const video = extractDomVideoCard(el);
        if (!video) return;
        const result = relevanceMod.scoreVideoAgainstProfile(video, profile, vocab);
        if (!result.allowed) {
          el.dataset.ffBlocked = 'true';
          blockedCount++;
          if (!reportedBlockedIds.has(video.videoId)) {
            reportedBlockedIds.add(video.videoId);
            newlyBlocked++;
          }
        } else {
          delete el.dataset.ffBlocked;
          allowedCount++;
        }
      });
    }

    if (newlyBlocked > 0) {
      sendMsg({ type: 'REPORT_BLOCKED', count: newlyBlocked });
    }

    // Ensure Focus Feed cache is available for "On-Topic Next Up"
    if (profile.sidebarMode === 'filter_and_fill' && !currentFeed && !isLoadingFeed) {
      loadFeed(false);
    }

    renderWatchShield(secondary, profile, blockedCount, allowedCount);
  }

  function renderWatchShield(secondary, profile, blockedCount, allowedCount) {
    let shield = document.getElementById('focusfeed-watch-shield');
    if (!shield) {
      shield = document.createElement('div');
      shield.id = 'focusfeed-watch-shield';
      const related = secondary.querySelector('#related');
      if (related && related.parentNode === secondary) {
        secondary.insertBefore(shield, related);
      } else {
        secondary.prepend(shield);
      }
    }

    const currentVid = new URLSearchParams(location.search).get('v') || '';
    const fillVideos =
      profile.sidebarMode === 'filter_and_fill' && allowedCount < 6 && currentFeed?.videos?.length
        ? currentFeed.videos.filter((v) => v.videoId !== currentVid).slice(0, 8)
        : [];

    const statsMsg =
      profile.sidebarMode === 'hide_all'
        ? `Zen Mode active — distracting sidebar hidden`
        : `${blockedCount} off-topic blocked • ${allowedCount} native on-topic kept`;

    const fillHtml =
      fillVideos.length > 0
        ? `
      <div class="ff-sidebar-recs">
        <div class="ff-sidebar-heading">🎯 On-Topic Next Up (${esc(profile.name)})</div>
        ${fillVideos
          .map(
            (v) => `
          <a class="ff-side-item" href="${esc(v.url)}">
            <div class="ff-side-thumb-wrap">
              <img class="ff-side-thumb" src="${esc(v.thumbnail)}" alt="" loading="lazy" />
              ${v.durationText ? `<span class="ff-duration">${esc(v.durationText)}</span>` : ''}
            </div>
            <div class="ff-side-info">
              <div class="ff-side-title">${esc(v.title)}</div>
              <div class="ff-side-channel">${esc(v.channelName)}</div>
            </div>
          </a>
        `
          )
          .join('')}
      </div>
    `
        : '';

    shield.innerHTML = `
      <div class="ff-shield-top">
        <span class="ff-shield-title">🛡️ Focus Shield • ${esc(profile.emoji || '🎯')} ${esc(profile.name)}</span>
      </div>
      <div class="ff-shield-stats">${esc(statsMsg)}</div>
      <div class="ff-shield-actions">
        ${
          profile.sidebarMode !== 'hide_all'
            ? `<button class="ff-shield-btn" id="ff-peek-btn">${
                peekBlocked ? 'Hide Off-Topic' : 'Peek Hidden'
              }</button>`
            : ''
        }
        <button class="ff-shield-btn" id="ff-shield-home">← Focus Feed</button>
        <button class="ff-shield-btn" id="ff-shield-pause">Pause Focus</button>
      </div>
      ${fillHtml}
    `;

    shield.querySelector('#ff-peek-btn')?.addEventListener('click', () => {
      peekBlocked = !peekBlocked;
      applyRootAttributes();
      renderWatchShield(secondary, profile, blockedCount, allowedCount);
    });

    shield.querySelector('#ff-shield-home')?.addEventListener('click', () => {
      location.href = 'https://www.youtube.com/';
    });

    shield.querySelector('#ff-shield-pause')?.addEventListener('click', async () => {
      const resp = await sendMsg({ type: 'SET_ENABLED', enabled: false });
      if (resp?.state) {
        state = resp.state;
        onRouteOrStateChange(false);
        showToast('Focus Shield paused');
      }
    });
  }

  function startSidebarObserver() {
    if (sidebarObserver) {
      sidebarObserver.disconnect();
      sidebarObserver = null;
    }
    if (getPageType() !== 'watch' || !state?.enabled) return;

    let timer = null;
    sidebarObserver = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => updateWatchSidebar(), 240);
    });

    const target = document.querySelector('#secondary') || document.body;
    if (target) {
      sidebarObserver.observe(target, { childList: true, subtree: true });
    }
  }

  // ==========================================================================
  // SEARCH PAGE HELPER
  // ==========================================================================

  async function updateSearchHelper() {
    document.getElementById('focusfeed-search-bar')?.remove();
    if (getPageType() !== 'search' || !state?.enabled) return;

    const profile = getActiveProfile();
    if (!profile) return;

    const query = (new URLSearchParams(location.search).get('search_query') || '').trim();
    if (!query) return;

    const primary = await waitForElement('ytd-search #primary', 4000);
    if (!primary) return;

    const alreadyAdded = (profile.topics || []).some(
      (t) => t.toLowerCase() === query.toLowerCase()
    );

    const bar = document.createElement('div');
    bar.id = 'focusfeed-search-bar';
    bar.innerHTML = `
      <span>${esc(profile.emoji || '🎯')} <strong>FocusFeed Active:</strong> ${esc(profile.name)}</span>
      <div style="display:flex;gap:8px;align-items:center;">
        ${
          alreadyAdded
            ? `<span class="ff-mode-tag">✓ "${esc(query)}" is in your profile</span>`
            : `<button class="ff-btn ff-btn-primary" id="ff-add-search-topic">+ Add "${esc(query)}" to Profile</button>`
        }
        <button class="ff-btn" id="ff-search-home">Back to Focus Feed</button>
      </div>
    `;
    primary.prepend(bar);

    bar.querySelector('#ff-add-search-topic')?.addEventListener('click', async () => {
      const resp = await sendMsg({ type: 'ADD_TOPIC_TO_ACTIVE', topic: query });
      if (resp?.state) {
        state = resp.state;
        showToast(`Added "${query}" to ${profile.name}!`);
        updateSearchHelper();
      }
    });

    bar.querySelector('#ff-search-home')?.addEventListener('click', () => {
      location.href = 'https://www.youtube.com/';
    });
  }

  // ==========================================================================
  // SHORTS INTERSTITIAL GUARD
  // ==========================================================================

  function updateShortsGuard() {
    document.getElementById('focusfeed-shorts-block')?.remove();
    const profile = getActiveProfile();
    if (
      getPageType() !== 'shorts' ||
      !state?.enabled ||
      !profile?.hideShorts ||
      shortsDismissedForUrl === location.href
    ) {
      return;
    }

    if (!document.body) return;
    // Pause any playing Shorts video underneath
    document.querySelectorAll('video').forEach((v) => {
      try {
        v.pause();
      } catch {}
    });

    const overlay = document.createElement('div');
    overlay.id = 'focusfeed-shorts-block';
    overlay.innerHTML = `
      <div class="ff-shorts-card">
        <div style="font-size:38px;margin-bottom:10px;">${esc(profile.emoji || '🎯')}</div>
        <h2>Shorts Paused by FocusFeed</h2>
        <p>You're in <strong>${esc(profile.name)}</strong> focus mode. Short-form feeds are hidden so you stay locked in on high-signal content.</p>
        <div class="ff-shorts-actions">
          <button class="ff-btn ff-btn-primary" id="ff-shorts-back">Return to Focus Feed</button>
          <button class="ff-btn" id="ff-shorts-allow" style="background:#27272d;color:#fff;border-color:rgba(255,255,255,0.16)">Watch anyway</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    overlay.querySelector('#ff-shorts-back')?.addEventListener('click', () => {
      location.href = 'https://www.youtube.com/';
    });

    overlay.querySelector('#ff-shorts-allow')?.addEventListener('click', () => {
      shortsDismissedForUrl = location.href;
      overlay.remove();
    });
  }

  // ==========================================================================
  // LIFECYCLE & YOUTUBE SPA ROUTING
  // ==========================================================================

  function onRouteOrStateChange(shouldFetchFeed = false) {
    applyRootAttributes();
    const page = getPageType();

    if (page === 'home') {
      document.getElementById('focusfeed-watch-shield')?.remove();
      document.getElementById('focusfeed-search-bar')?.remove();
      document.getElementById('focusfeed-shorts-block')?.remove();
      if (state?.enabled) {
        const needsFetch =
          shouldFetchFeed || !currentFeed || currentFeed.profileId !== getActiveProfile()?.id;
        if (needsFetch && !isLoadingFeed) {
          loadFeed(false);
        } else {
          renderHomeFeed();
        }
      } else {
        renderHomeFeed();
      }
    } else if (page === 'watch') {
      document.getElementById('focusfeed-root')?.remove();
      document.getElementById('focusfeed-search-bar')?.remove();
      document.getElementById('focusfeed-shorts-block')?.remove();
      reportedBlockedIds.clear();
      updateWatchSidebar();
      startSidebarObserver();
    } else if (page === 'search') {
      document.getElementById('focusfeed-root')?.remove();
      document.getElementById('focusfeed-watch-shield')?.remove();
      document.getElementById('focusfeed-shorts-block')?.remove();
      updateSearchHelper();
    } else if (page === 'shorts') {
      document.getElementById('focusfeed-root')?.remove();
      document.getElementById('focusfeed-watch-shield')?.remove();
      updateShortsGuard();
    } else {
      document.getElementById('focusfeed-root')?.remove();
      document.getElementById('focusfeed-watch-shield')?.remove();
      document.getElementById('focusfeed-search-bar')?.remove();
      document.getElementById('focusfeed-shorts-block')?.remove();
      if (!state?.enabled) renderPausedPill();
      else removePausedPill();
    }
  }

  // Listen to background state broadcasts (when popup or options modifies profiles)
  ext.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'STATE_UPDATED' && msg.state) {
      const prevProfileId = getActiveProfile()?.id;
      state = msg.state;
      const nextProfileId = getActiveProfile()?.id;
      if (prevProfileId !== nextProfileId) {
        selectedTopic = 'ALL';
        currentFeed = null;
      }
      onRouteOrStateChange(true);
    }
  });

  // YouTube SPA navigation listeners + resilient URL watcher
  window.addEventListener('yt-navigate-finish', () => {
    lastUrl = location.href;
    peekBlocked = false;
    onRouteOrStateChange(false);
  });

  window.addEventListener('popstate', () => {
    lastUrl = location.href;
    onRouteOrStateChange(false);
  });

  window.addEventListener('resize', () => {
    if (getPageType() === 'home' && state?.enabled) {
      syncHomeChromeGeometry();
    }
  });

  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      peekBlocked = false;
      onRouteOrStateChange(false);
    }
  }, 550);

  // Boot once DOM is ready
  async function boot() {
    const resp = await sendMsg({ type: 'GET_STATE' });
    if (resp?.state) state = resp.state;
    onRouteOrStateChange(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
