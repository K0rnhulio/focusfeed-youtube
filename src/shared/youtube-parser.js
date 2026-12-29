/**
 * Resilient parser for YouTube HTML (`ytInitialData`) supporting both
 * `videoRenderer`, `gridVideoRenderer`, and 2025/2026 `lockupViewModel`.
 */

/**
 * Extracts `ytInitialData` JSON object from raw YouTube HTML.
 * Uses brace-balanced scanning so it never breaks on inline scripts containing `};`.
 */
export function extractYtInitialData(html) {
  if (!html || typeof html !== 'string') return null;

  const markers = [
    'var ytInitialData =',
    'window["ytInitialData"] =',
    'ytInitialData ='
  ];

  let startIdx = -1;
  for (const marker of markers) {
    const idx = html.indexOf(marker);
    if (idx !== -1) {
      startIdx = html.indexOf('{', idx + marker.length);
      if (startIdx !== -1) break;
    }
  }
  if (startIdx === -1) return null;

  // Scan balanced JSON object respecting strings and escapes
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const jsonStr = html.slice(startIdx, i + 1);
        try {
          return JSON.parse(jsonStr);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Parses duration strings like "25:58", "1:04:12", "0:45" into seconds.
 * Returns null if unknown/live/shorts badge.
 */
export function parseDurationToSeconds(text) {
  if (!text || typeof text !== 'string') return null;
  const cleaned = text.trim().toUpperCase();
  if (!cleaned || cleaned === 'LIVE' || cleaned === 'SHORTS' || cleaned === 'UPCOMING') {
    return null;
  }
  const parts = cleaned.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

/**
 * Parses relative published time like "3 days ago", "8d ago", "2 weeks ago", "1y ago"
 * into approximate age in days for sorting/freshness boosting.
 */
export function parseAgeInDays(publishedText) {
  if (!publishedText || typeof publishedText !== 'string') return 365;
  const t = publishedText.toLowerCase();
  const match = t.match(/(\d+)\s*(months?|mo|minutes?|mins?|seconds?|secs?|hours?|hrs?|weeks?|wks?|years?|yrs?|days?|s|m|h|d|w|y)\b/);
  if (!match) return 365;
  const num = Number(match[1]);
  const unit = match[2];
  if (unit.startsWith('mo')) return num * 30;
  if (unit.startsWith('s') || unit.startsWith('mi') || unit === 'm') return 0.05;
  if (unit.startsWith('h')) return num / 24;
  if (unit.startsWith('d')) return num;
  if (unit.startsWith('w')) return num * 7;
  if (unit.startsWith('y')) return num * 365;
  return 365;
}

/**
 * Parses view counts like "372K views", "1.2M", "4,521 views" into a numeric count.
 */
export function parseViewCount(viewText) {
  if (!viewText || typeof viewText !== 'string') return 0;
  const cleaned = viewText.toLowerCase().replace(/views?/g, '').replace(/,/g, '').trim();
  const match = cleaned.match(/([\d.]+)\s*([kmb])?/);
  if (!match) return 0;
  const base = parseFloat(match[1]);
  if (!Number.isFinite(base)) return 0;
  const suffix = match[2];
  if (suffix === 'k') return Math.round(base * 1_000);
  if (suffix === 'm') return Math.round(base * 1_000_000);
  if (suffix === 'b') return Math.round(base * 1_000_000_000);
  return Math.round(base);
}

function readText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (typeof node.content === 'string') return node.content;
  if (Array.isArray(node.runs)) {
    return node.runs.map((r) => r.text || '').join('');
  }
  return '';
}

function pickBestThumbnail(thumbnails, videoId) {
  if (Array.isArray(thumbnails) && thumbnails.length > 0) {
    // Prefer 720px or largest available
    const sorted = [...thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0));
    const url = sorted[0]?.url;
    if (url) return url.startsWith('//') ? `https:${url}` : url;
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

function normalizeVideoRenderer(vr, fallbackChannel = null) {
  const videoId = vr?.videoId;
  if (!videoId || typeof videoId !== 'string') return null;

  const title = readText(vr.title).trim();
  if (!title) return null;

  // Detect Shorts / Live
  const navUrl = vr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url || '';
  const isShort =
    navUrl.includes('/shorts/') ||
    (vr.thumbnailOverlays || []).some(
      (o) => o.thumbnailOverlayTimeStatusRenderer?.style === 'SHORTS'
    );

  const isLive =
    (vr.badges || []).some((b) =>
      (b.metadataBadgeRenderer?.label || '').toUpperCase().includes('LIVE')
    ) ||
    (vr.thumbnailOverlays || []).some(
      (o) => o.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE'
    );

  const durationText =
    readText(vr.lengthText) ||
    readText(
      (vr.thumbnailOverlays || []).find((o) => o.thumbnailOverlayTimeStatusRenderer)
        ?.thumbnailOverlayTimeStatusRenderer?.text
    ) ||
    '';

  const ownerRun = vr.ownerText?.runs?.[0] || vr.longBylineText?.runs?.[0] || vr.shortBylineText?.runs?.[0];
  const channelName =
    ownerRun?.text ||
    readText(vr.ownerText) ||
    readText(vr.longBylineText) ||
    fallbackChannel?.name ||
    'Unknown Channel';

  const channelUrl =
    ownerRun?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ||
    fallbackChannel?.url ||
    '';

  const channelId =
    ownerRun?.navigationEndpoint?.browseEndpoint?.browseId ||
    fallbackChannel?.channelId ||
    '';

  const channelAvatar =
    vr.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer?.thumbnail?.thumbnails?.[0]?.url ||
    fallbackChannel?.avatar ||
    '';

  const viewsText =
    readText(vr.shortViewCountText) ||
    readText(vr.viewCountText) ||
    '';

  const publishedText = readText(vr.publishedTimeText) || '';

  const snippet =
    (vr.detailedMetadataSnippets || [])
      .map((s) => readText(s.snippetText))
      .join(' ')
      .trim() ||
    readText(vr.descriptionSnippet) ||
    '';

  const durationSec = parseDurationToSeconds(durationText);

  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title,
    channelName: channelName.trim(),
    channelId,
    channelUrl: channelUrl.startsWith('http')
      ? channelUrl
      : channelUrl
      ? `https://www.youtube.com${channelUrl.startsWith('/') ? '' : '/'}${channelUrl}`
      : '',
    channelAvatar,
    thumbnail: pickBestThumbnail(vr.thumbnail?.thumbnails, videoId),
    durationText: durationText.trim(),
    durationSec,
    viewsText: viewsText.trim(),
    viewsCount: parseViewCount(viewsText),
    publishedText: publishedText.trim(),
    ageDays: parseAgeInDays(publishedText),
    snippet,
    isShort: isShort || (durationSec !== null && durationSec <= 61),
    isLive
  };
}

function normalizeLockupViewModel(lvm, fallbackChannel = null) {
  if (!lvm || typeof lvm !== 'object') return null;
  if (lvm.contentType && lvm.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null;

  const videoId = lvm.contentId;
  if (!videoId || typeof videoId !== 'string' || videoId.length < 6) return null;

  const meta = lvm.metadata?.lockupMetadataViewModel;
  const title = readText(meta?.title).trim();
  if (!title) return null;

  // Duration badge from thumbnail overlays
  let durationText = '';
  let isLive = false;
  let isShort = false;
  const overlays = lvm.contentImage?.thumbnailViewModel?.overlays || [];
  for (const ov of overlays) {
    const badges = ov.thumbnailBottomOverlayViewModel?.badges || [];
    for (const b of badges) {
      const text = b.thumbnailBadgeViewModel?.text || '';
      if (text) {
        durationText = text;
        if (text.toUpperCase() === 'LIVE') isLive = true;
        if (text.toUpperCase() === 'SHORTS') isShort = true;
      }
    }
  }

  // Extract metadata parts (channel, views, published)
  const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
  const parts = [];
  for (const row of rows) {
    for (const part of row.metadataParts || []) {
      const txt = readText(part.text).trim();
      if (txt) parts.push({ text: txt, aria: part.accessibilityLabel || '' });
    }
  }

  let channelName = fallbackChannel?.name || '';
  let viewsText = '';
  let publishedText = '';

  for (const p of parts) {
    const lower = `${p.text} ${p.aria}`.toLowerCase();
    if (lower.includes('view')) {
      viewsText = p.text;
    } else if (lower.includes('ago') || lower.includes('streamed') || lower.includes('premiered')) {
      publishedText = p.text;
    } else if (!channelName) {
      channelName = p.text;
    }
  }

  const sources = lvm.contentImage?.thumbnailViewModel?.image?.sources || [];
  const durationSec = parseDurationToSeconds(durationText);

  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title,
    channelName: (channelName || 'Unknown Channel').trim(),
    channelUrl: fallbackChannel?.url || '',
    channelAvatar: fallbackChannel?.avatar || '',
    thumbnail: pickBestThumbnail(sources, videoId),
    durationText: durationText.trim(),
    durationSec,
    viewsText: viewsText.trim(),
    viewsCount: parseViewCount(viewsText),
    publishedText: publishedText.trim(),
    ageDays: parseAgeInDays(publishedText),
    snippet: '',
    isShort: isShort || (durationSec !== null && durationSec <= 61),
    isLive
  };
}

/**
 * Walks an entire `ytInitialData` tree and extracts normalized unique video objects.
 */
export function extractVideosFromInitialData(data, fallbackChannel = null) {
  if (!data || typeof data !== 'object') return [];

  const channelMeta = data.metadata?.channelMetadataRenderer;
  const resolvedFallback = fallbackChannel || (channelMeta
    ? {
        name: channelMeta.title || '',
        url: channelMeta.vanityChannelUrl || channelMeta.channelUrl || '',
        avatar: channelMeta.avatar?.thumbnails?.[0]?.url || ''
      }
    : null);

  const seen = new Set();
  const videos = [];

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    if (node.videoRenderer) {
      const v = normalizeVideoRenderer(node.videoRenderer, resolvedFallback);
      if (v && !seen.has(v.videoId)) {
        seen.add(v.videoId);
        videos.push(v);
      }
    } else if (node.gridVideoRenderer) {
      const v = normalizeVideoRenderer(node.gridVideoRenderer, resolvedFallback);
      if (v && !seen.has(v.videoId)) {
        seen.add(v.videoId);
        videos.push(v);
      }
    } else if (node.lockupViewModel) {
      const v = normalizeLockupViewModel(node.lockupViewModel, resolvedFallback);
      if (v && !seen.has(v.videoId)) {
        seen.add(v.videoId);
        videos.push(v);
      }
    }

    for (const key of Object.keys(node)) {
      // Skip ads and Shorts shelves
      if (
        key === 'adSlotRenderer' ||
        key === 'promotedSparklesWebRenderer' ||
        key === 'reelShelfRenderer' ||
        key === 'reelItemRenderer' ||
        key === 'shortsLockupViewModel'
      ) {
        continue;
      }
      walk(node[key]);
    }
  }

  walk(data);
  return videos;
}

/**
 * Convenience function: parse raw YouTube HTML into normalized video objects.
 */
export function parseYouTubeHtml(html, fallbackChannel = null) {
  const data = extractYtInitialData(html);
  if (!data) return { channel: null, videos: [] };
  const channelMeta = data.metadata?.channelMetadataRenderer;
  const channel = channelMeta
    ? {
        name: channelMeta.title || '',
        url: channelMeta.vanityChannelUrl || channelMeta.channelUrl || '',
        avatar: channelMeta.avatar?.thumbnails?.[0]?.url || ''
      }
    : null;
  const videos = extractVideosFromInitialData(data, fallbackChannel || channel);
  return { channel, videos };
}

/**
 * Extracts a YouTube channel's official Country / Location from its `/about?hl=en` HTML.
 * Returns e.g. "India", "United States", "United Kingdom", or null if unset.
 */
export function extractChannelCountryFromHtml(html) {
  if (!html || typeof html !== 'string') return null;

  // Prefer structured aboutChannelViewModel / channelAboutFullMetadataRenderer proximity
  const aboutIdx = html.indexOf('aboutChannelViewModel');
  const slice = aboutIdx !== -1 ? html.slice(aboutIdx, aboutIdx + 4000) : html;

  const m1 = slice.match(/"country"\s*:\s*"([^"\\]{2,60})"/);
  if (m1?.[1]) return m1[1].trim();

  const m2 = slice.match(/"country"\s*:\s*\{\s*"simpleText"\s*:\s*"([^"\\]{2,60})"/);
  if (m2?.[1]) return m2[1].trim();

  // Fallback across whole HTML if aboutChannelViewModel wasn't present
  if (aboutIdx !== -1) {
    const f1 = html.match(/"country"\s*:\s*"([^"\\]{2,60})"/);
    if (f1?.[1]) return f1[1].trim();
  }
  return null;
}
