/**
 * Background Feed Engine: caches feeds, scores candidates with the Smart Hybrid
 * Engine (+ optional Vertex AI / LLM Curator), diversifies results, and provides
 * a fallback HTML/search fetcher when called outside a youtube.com tab.
 */

import { parseYouTubeHtml } from '../shared/youtube-parser.js';
import {
  buildProfileVocabulary,
  buildSearchQueriesForProfile,
  scoreVideoAgainstProfile,
  isChannelMatch
} from '../shared/relevance.js';
import {
  computeProfileSignature,
  getCachedFeed,
  setCachedFeed
} from '../shared/storage.js';
import { scoreVideosWithAi } from './ai-curator.js';

const CACHE_TTL_MS = 25 * 60 * 1000; // 25 minutes

const FRESHNESS_SP = {
  any: 'EgIQAQ%3D%3D',
  year: 'EgQIBRAB',
  month: 'EgQIBBAB',
  week: 'EgQIAxAB'
};

async function fetchYouTubePage(url) {
  const res = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
  if (!res.ok) {
    throw new Error(`YouTube HTTP ${res.status}`);
  }
  return res.text();
}

async function fetchSearchTopicFallback(queryObj, freshness, searchRegion = 'US') {
  const sp = FRESHNESS_SP[freshness] || FRESHNESS_SP.any;
  const glParam = searchRegion && searchRegion !== 'ANY' ? `&gl=${encodeURIComponent(searchRegion)}&hl=en` : '&hl=en';
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(
    queryObj.query
  )}&sp=${sp}${glParam}`;
  try {
    const html = await fetchYouTubePage(url);
    const { videos } = parseYouTubeHtml(html);
    return {
      videos: videos.map((v) => ({
        ...v,
        sourceTopic: queryObj.topic,
        sourceType: 'topic'
      })),
      error: null
    };
  } catch (err) {
    return { videos: [], error: err?.message || 'Fetch failed' };
  }
}

async function fetchPinnedChannelFallback(channelRef) {
  const trimmed = (channelRef || '').trim();
  if (!trimmed) return { videos: [], error: null };

  let channelVideosUrl = null;
  if (/^https?:\/\/(www\.)?youtube\.com\//i.test(trimmed)) {
    const clean = trimmed.replace(/\/+(videos|shorts|streams|featured)?\/?$/i, '');
    channelVideosUrl = `${clean}/videos`;
  } else if (trimmed.startsWith('@')) {
    channelVideosUrl = `https://www.youtube.com/${trimmed}/videos`;
  } else if (/^UC[a-zA-Z0-9_-]{20,}$/.test(trimmed)) {
    channelVideosUrl = `https://www.youtube.com/channel/${trimmed}/videos`;
  }

  try {
    if (channelVideosUrl) {
      const html = await fetchYouTubePage(channelVideosUrl);
      const { videos } = parseYouTubeHtml(html);
      return {
        videos: videos.slice(0, 12).map((v) => ({
          ...v,
          sourceTopic: 'Pinned Channel',
          sourceType: 'pinned'
        })),
        error: null
      };
    }

    const html = await fetchYouTubePage(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(trimmed)}&sp=${FRESHNESS_SP.any}&gl=US&hl=en`
    );
    const { videos } = parseYouTubeHtml(html);
    return {
      videos: videos
        .filter((v) => isChannelMatch(v, [trimmed]))
        .slice(0, 10)
        .map((v) => ({
          ...v,
          sourceTopic: 'Pinned Channel',
          sourceType: 'pinned'
        })),
      error: null
    };
  } catch (err) {
    return { videos: [], error: err?.message || 'Pinned channel fetch failed' };
  }
}

/**
 * Interleaves scored videos so the feed mixes topics & channels nicely.
 */
function diversifyVideos(scoredVideos) {
  const sorted = [...scoredVideos].sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    return (a.ageDays || 365) - (b.ageDays || 365);
  });

  const result = [];
  const remaining = [...sorted];
  const channelCounts = new Map();
  const recentTopics = [];

  while (remaining.length > 0 && result.length < 72) {
    let bestIdx = 0;
    let bestAdjusted = -Infinity;

    const windowSize = Math.min(remaining.length, 18);
    for (let i = 0; i < windowSize; i++) {
      const candidate = remaining[i];
      let adj = candidate.finalScore;

      const chKey = (candidate.channelName || '').toLowerCase();
      const chCount = channelCounts.get(chKey) || 0;
      adj -= chCount * 14;

      const primaryTopic = candidate.matchedTopics?.[0] || candidate.sourceTopic || '';
      if (primaryTopic && recentTopics.slice(-2).includes(primaryTopic)) {
        adj -= 9;
      }

      if (adj > bestAdjusted) {
        bestAdjusted = adj;
        bestIdx = i;
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    result.push(picked);
    const chKey = (picked.channelName || '').toLowerCase();
    channelCounts.set(chKey, (channelCounts.get(chKey) || 0) + 1);
    recentTopics.push(picked.matchedTopics?.[0] || picked.sourceTopic || '');
  }

  return result;
}

/**
 * Checks if a fresh cached feed exists matching the current profile & AI config signature.
 */
export async function getValidCachedFeed(profile, aiConfig) {
  if (!profile) return null;
  const signature = computeProfileSignature(profile, aiConfig);
  const cached = await getCachedFeed(profile.id);
  if (
    cached &&
    cached.signature === signature &&
    Date.now() - cached.fetchedAt < CACHE_TTL_MS &&
    Array.isArray(cached.videos) &&
    cached.videos.length > 0
  ) {
    return { ...cached, fromCache: true };
  }
  return null;
}

/**
 * Curates raw fetched candidate videos (typically fetched same-origin via InnerTube
 * inside youtube.com), applies Hybrid + optional AI scoring, diversifies, and caches.
 */
export async function curateCandidates(
  profile,
  aiConfig,
  rawCandidates,
  { fetchErrors = [], skipAi = false } = {}
) {
  const signature = computeProfileSignature(profile, aiConfig);
  const list = Array.isArray(rawCandidates) ? rawCandidates : [];

  if (list.length === 0) {
    const errMsg =
      fetchErrors.length > 0
        ? `Could not fetch videos from YouTube (${fetchErrors[0]}).`
        : 'YouTube returned 0 candidate videos for these topics. Try refreshing or broadening your topics.';
    return {
      signature,
      profileId: profile?.id || null,
      videos: [],
      totalFetched: 0,
      filteredOut: 0,
      fetchedAt: Date.now(),
      aiWarning: null,
      usedAi: false,
      fromCache: false,
      error: errMsg
    };
  }

  // Deduplicate by videoId while merging all sourceTopics
  const byId = new Map();
  for (const video of list) {
    if (!video?.videoId) continue;
    const existing = byId.get(video.videoId);
    if (!existing) {
      byId.set(video.videoId, {
        ...video,
        sourceTopics: video.sourceTopics
          ? [...video.sourceTopics]
          : video.sourceTopic
          ? [video.sourceTopic]
          : []
      });
    } else {
      const mergedTopics = new Set(existing.sourceTopics || []);
      if (video.sourceTopic) mergedTopics.add(video.sourceTopic);
      for (const st of video.sourceTopics || []) mergedTopics.add(st);
      if (video.sourceType === 'pinned' && existing.sourceType !== 'pinned') {
        byId.set(video.videoId, {
          ...existing,
          ...video,
          sourceTopics: [...mergedTopics]
        });
      } else {
        existing.sourceTopics = [...mergedTopics];
      }
    }
  }

  const allCandidates = [...byId.values()];
  const vocab = buildProfileVocabulary(profile);

  // Stage 1: Smart Hybrid local scoring & hard filters
  const locallyApproved = [];
  let filteredOut = 0;

  for (const video of allCandidates) {
    const evaluation = scoreVideoAgainstProfile(video, profile, vocab);
    if (!evaluation.allowed) {
      filteredOut++;
      continue;
    }
    const combinedTopics = new Set([
      ...(evaluation.matchedTopics || []),
      ...(video.sourceTopics || []),
      ...(video.sourceTopic ? [video.sourceTopic] : [])
    ]);
    locallyApproved.push({
      ...video,
      localScore: evaluation.score,
      finalScore: evaluation.score,
      matchedTopics: [...combinedTopics],
      isPinnedChannel: evaluation.isPinnedChannel || video.sourceType === 'pinned',
      aiScore: null,
      aiReason: null
    });
  }

  locallyApproved.sort((a, b) => b.finalScore - a.finalScore);

  // Stage 2: Optional Vertex AI / LLM Relevance Curation (can be deferred via skipAi for instant Stage 1 render)
  let aiWarning = null;
  let usedAi = false;
  let finalVideos = locallyApproved;

  if (!skipAi && aiConfig?.enabled && locallyApproved.length > 0) {
    const aiRes = await scoreVideosWithAi(locallyApproved, profile, aiConfig);
    aiWarning = aiRes.warning;
    usedAi = aiRes.usedAi;

    if (usedAi && Object.keys(aiRes.scores).length > 0) {
      const minAi = typeof aiConfig.minAiScore === 'number' ? aiConfig.minAiScore : 62;
      const aiFiltered = [];
      for (const v of locallyApproved) {
        const aiEntry = aiRes.scores[v.videoId];
        if (aiEntry) {
          v.aiScore = aiEntry.score;
          v.aiReason = aiEntry.reason;
          v.finalScore = Math.round(aiEntry.score * 0.72 + v.localScore * 0.28);
          if (v.isPinnedChannel || aiEntry.score >= minAi) {
            aiFiltered.push(v);
          } else {
            filteredOut++;
          }
        } else {
          if (v.localScore >= 50 || v.isPinnedChannel) {
            aiFiltered.push(v);
          } else {
            filteredOut++;
          }
        }
      }
      if (aiFiltered.length > 0) {
        finalVideos = aiFiltered;
      } else {
        finalVideos = [...locallyApproved]
          .sort((a, b) => (b.aiScore ?? b.finalScore) - (a.aiScore ?? a.finalScore))
          .slice(0, 12);
        aiWarning = `AI scored all candidates below ${minAi}/100 — showing top ${finalVideos.length} closest matches (lower the AI threshold in Profile Studio if needed).`;
      }
    }
  }

  const diversified = diversifyVideos(finalVideos);

  const feedData = {
    signature,
    profileId: profile.id,
    videos: diversified,
    totalFetched: allCandidates.length,
    filteredOut,
    fetchedAt: Date.now(),
    aiWarning,
    usedAi,
    fromCache: false,
    error: null
  };

  if (diversified.length > 0 && (!aiConfig?.enabled || usedAi || skipAi)) {
    await setCachedFeed(profile.id, feedData);
  }
  return feedData;
}

/**
 * Stage 2 background AI refinement on an already-rendered Stage 1 Hybrid feed.
 */
export async function refineFeedWithAi(profile, aiConfig, baseFeed) {
  if (!profile || !aiConfig?.enabled || !baseFeed?.videos?.length) {
    return baseFeed;
  }

  const signature = computeProfileSignature(profile, aiConfig);
  const candidates = baseFeed.videos.map((v) => ({ ...v }));
  const aiRes = await scoreVideosWithAi(candidates, profile, aiConfig);

  let aiWarning = aiRes.warning;
  const usedAi = aiRes.usedAi;
  let filteredOut = baseFeed.filteredOut || 0;
  let finalVideos = candidates;

  if (usedAi && Object.keys(aiRes.scores).length > 0) {
    const minAi = typeof aiConfig.minAiScore === 'number' ? aiConfig.minAiScore : 62;
    const aiFiltered = [];
    for (const v of candidates) {
      const aiEntry = aiRes.scores[v.videoId];
      if (aiEntry) {
        v.aiScore = aiEntry.score;
        v.aiReason = aiEntry.reason;
        v.finalScore = Math.round(aiEntry.score * 0.72 + (v.localScore ?? v.finalScore) * 0.28);
        if (v.isPinnedChannel || aiEntry.score >= minAi) {
          aiFiltered.push(v);
        } else {
          filteredOut++;
        }
      } else {
        if ((v.localScore ?? v.finalScore) >= 50 || v.isPinnedChannel) {
          aiFiltered.push(v);
        } else {
          filteredOut++;
        }
      }
    }
    if (aiFiltered.length > 0) {
      finalVideos = aiFiltered;
    } else {
      finalVideos = [...candidates]
        .sort((a, b) => (b.aiScore ?? b.finalScore) - (a.aiScore ?? a.finalScore))
        .slice(0, 12);
      aiWarning = `AI scored all candidates below ${minAi}/100 — showing top ${finalVideos.length} closest matches (lower the AI threshold in Profile Studio if needed).`;
    }
  }

  const refined = {
    ...baseFeed,
    signature,
    videos: diversifyVideos(finalVideos),
    filteredOut,
    fetchedAt: Date.now(),
    aiWarning,
    usedAi,
    fromCache: false
  };

  if (refined.videos.length > 0) {
    await setCachedFeed(profile.id, refined);
  }
  return refined;
}

/**
 * Fallback background feed generator (checks cache first, then fetches via HTML GET).
 */
export async function getOrGenerateFeed(profile, aiConfig, { forceRefresh = false } = {}) {
  if (!profile) {
    return { videos: [], totalFetched: 0, filteredOut: 0, fetchedAt: Date.now(), aiWarning: null, usedAi: false };
  }

  if (!forceRefresh) {
    const cached = await getValidCachedFeed(profile, aiConfig);
    if (cached) return cached;
  }

  const queries = buildSearchQueriesForProfile(profile);
  const pinnedChannels = (profile.pinnedChannels || []).slice(0, 8);
  if (queries.length === 0 && pinnedChannels.length === 0) {
    return {
      signature: computeProfileSignature(profile, aiConfig),
      profileId: profile.id,
      videos: [],
      totalFetched: 0,
      filteredOut: 0,
      fetchedAt: Date.now(),
      aiWarning: null,
      usedAi: false,
      fromCache: false
    };
  }

  const region = profile.searchRegion || 'US';
  const results = await Promise.all([
    ...queries.map((q) => fetchSearchTopicFallback(q, profile.freshness || 'year', region)),
    ...pinnedChannels.map((ch) => fetchPinnedChannelFallback(ch))
  ]);

  const candidates = [];
  const fetchErrors = [];
  for (const r of results) {
    if (r.videos?.length) candidates.push(...r.videos);
    if (r.error) fetchErrors.push(r.error);
  }

  return curateCandidates(profile, aiConfig, candidates, { fetchErrors });
}
