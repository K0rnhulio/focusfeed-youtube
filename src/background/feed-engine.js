/**
 * Background Feed Engine: fetches fresh, unpersonalized YouTube videos for the
 * active Focus Profile (using credentials: 'omit' so your YouTube account
 * search/watch history is never altered), scores them with the Smart Hybrid
 * Engine (+ optional AI Curator), diversifies results, and caches them locally.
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

// YouTube search `sp` filters (Type: Video + upload window)
const FRESHNESS_SP = {
  any: 'EgIQAQ%3D%3D',   // Videos only
  year: 'EgQIBRAB',      // Past year + Videos
  month: 'EgQIBBAB',     // Past month + Videos
  week: 'EgQIAxAB'       // Past week + Videos
};

async function fetchYouTubePage(url) {
  const res = await fetch(url, {
    method: 'GET',
    credentials: 'omit', // Critical: zero cookies sent -> never alters user's YouTube history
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

async function fetchSearchTopic(queryObj, freshness, searchRegion = 'US') {
  const sp = FRESHNESS_SP[freshness] || FRESHNESS_SP.any;
  const glParam = searchRegion && searchRegion !== 'ANY' ? `&gl=${encodeURIComponent(searchRegion)}&hl=en` : '&hl=en';
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(
    queryObj.query
  )}&sp=${sp}${glParam}`;
  try {
    const html = await fetchYouTubePage(url);
    const { videos } = parseYouTubeHtml(html);
    return videos.map((v) => ({
      ...v,
      sourceTopic: queryObj.topic,
      sourceType: 'topic'
    }));
  } catch (err) {
    console.warn('[FocusFeed] Search fetch failed for', queryObj.query, err);
    return [];
  }
}

async function fetchPinnedChannel(channelRef) {
  const trimmed = (channelRef || '').trim();
  if (!trimmed) return [];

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
      return videos.slice(0, 12).map((v) => ({
        ...v,
        sourceTopic: 'Pinned Channel',
        sourceType: 'pinned'
      }));
    }

    // Fallback for plain channel name (e.g., "Alex Hormozi"): search and keep matching channel
    const html = await fetchYouTubePage(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(trimmed)}&sp=${FRESHNESS_SP.any}`
    );
    const { videos } = parseYouTubeHtml(html);
    return videos
      .filter((v) => isChannelMatch(v, [trimmed]))
      .slice(0, 10)
      .map((v) => ({
        ...v,
        sourceTopic: 'Pinned Channel',
        sourceType: 'pinned'
      }));
  } catch (err) {
    console.warn('[FocusFeed] Pinned channel fetch failed for', trimmed, err);
    return [];
  }
}

/**
 * Interleaves scored videos so the feed mixes topics & channels nicely
 * instead of clustering 8 videos from the same channel or same query together.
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
      adj -= chCount * 14; // gently spread channels out

      const primaryTopic = candidate.matchedTopics?.[0] || candidate.sourceTopic || '';
      if (primaryTopic && recentTopics.slice(-2).includes(primaryTopic)) {
        adj -= 9; // gently rotate topics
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
 * Generates or returns a cached Focus Feed for the given profile.
 */
export async function getOrGenerateFeed(profile, aiConfig, { forceRefresh = false } = {}) {
  if (!profile) {
    return { videos: [], totalFetched: 0, filteredOut: 0, fetchedAt: Date.now(), aiWarning: null, usedAi: false };
  }

  const signature = computeProfileSignature(profile, aiConfig);
  if (!forceRefresh) {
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
  }

  const queries = buildSearchQueriesForProfile(profile);
  const pinnedChannels = (profile.pinnedChannels || []).slice(0, 8);

  if (queries.length === 0 && pinnedChannels.length === 0) {
    const empty = {
      signature,
      profileId: profile.id,
      videos: [],
      totalFetched: 0,
      filteredOut: 0,
      fetchedAt: Date.now(),
      aiWarning: null,
      usedAi: false,
      fromCache: false
    };
    return empty;
  }

  // Fetch topics + pinned channels concurrently
  const region = profile.searchRegion || 'US';
  const tasks = [
    ...queries.map((q) => fetchSearchTopic(q, profile.freshness || 'year', region)),
    ...pinnedChannels.map((ch) => fetchPinnedChannel(ch))
  ];

  const batches = await Promise.all(tasks);

  // Deduplicate by videoId while merging all sourceTopics (so topic chips never lose shared videos)
  const byId = new Map();
  for (const batch of batches) {
    for (const video of batch) {
      const existing = byId.get(video.videoId);
      if (!existing) {
        byId.set(video.videoId, {
          ...video,
          sourceTopics: video.sourceTopic ? [video.sourceTopic] : []
        });
      } else {
        const mergedTopics = new Set(existing.sourceTopics || []);
        if (video.sourceTopic) mergedTopics.add(video.sourceTopic);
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
  }

  const allCandidates = [...byId.values()];
  const vocab = buildProfileVocabulary(profile);

  // Stage 1: Fast local hybrid scoring & hard filters (blocklists, Shorts, duration)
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

  // Sort by local score before optional AI pass so AI evaluates the strongest candidates
  locallyApproved.sort((a, b) => b.finalScore - a.finalScore);

  // Stage 2: Optional AI Relevance Curation
  let aiWarning = null;
  let usedAi = false;
  let finalVideos = locallyApproved;

  if (aiConfig?.enabled && locallyApproved.length > 0) {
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
          // Video wasn't in the first 45 sent to AI; keep if strong local match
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
        // Safety net: if AI threshold eliminated every single candidate, keep top scored ones with a clear note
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
    fromCache: false
  };

  await setCachedFeed(profile.id, feedData);
  return feedData;
}
