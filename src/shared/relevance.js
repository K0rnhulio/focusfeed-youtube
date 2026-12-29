/**
 * Smart Hybrid Local Relevance Engine (zero API keys required, works standalone
 * and also pairs with the optional AI Relevance Curator).
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'for', 'of', 'to', 'in', 'on', 'at', 'by',
  'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'into', 'how',
  'what', 'why', 'when', 'your', 'my', 'our', 'their', 'this', 'that', 'these',
  'those', 'about', 'best', 'top', 'new', 'using', 'make', 'get', 'more', 'vs',
  '&', '-', '|', '/'
]);

/**
 * Built-in domain synonym / semantic cluster dictionary so broad user interests
 * (like "Sales", "Digital Marketing", "D2C Brands") also recognize adjacent
 * high-signal practitioner terminology automatically.
 */
const SEMANTIC_CLUSTERS = {
  sales: [
    'closing', 'cold call', 'cold email', 'outbound', 'b2b', 'b2c', 'prospecting',
    'objection', 'discovery call', 'pipeline', 'sdr', 'ae', 'account executive',
    'negotiation', 'pitch', 'deal', 'revenue', 'sales script', 'follow up', 'crm',
    'high ticket', 'consultative', 'offer'
  ],
  'digital marketing': [
    'performance marketing', 'meta ads', 'facebook ads', 'google ads', 'tiktok ads',
    'seo', 'copywriting', 'funnel', 'landing page', 'conversion', 'cro', 'roas',
    'cac', 'ltv', 'email marketing', 'klaviyo', 'retention', 'paid social',
    'media buying', 'ad creative', 'ugc', 'lead generation', 'growth marketing',
    'marketing strategy', 'content marketing', 'analytics', 'attribution'
  ],
  marketing: [
    'branding', 'positioning', 'copywriting', 'ads', 'funnel', 'growth',
    'acquisition', 'retention', 'conversion', 'campaign', 'audience', 'messaging',
    'go to market', 'gtm', 'demand gen'
  ],
  d2c: [
    'direct to consumer', 'dtc', 'shopify', 'ecommerce', 'e-commerce', 'brand',
    'aov', 'roas', 'ltv', 'cac', 'retention', 'packaging', 'supply chain',
    'product launch', 'meta ads', 'ugc', 'klaviyo', 'store', 'founder', 'cpg',
    'consumer brand', 'merchandising', 'subscription'
  ],
  dtc: [
    'd2c', 'direct to consumer', 'shopify', 'ecommerce', 'consumer brand',
    'aov', 'roas', 'ltv', 'cac', 'klaviyo', 'meta ads'
  ],
  ecommerce: [
    'shopify', 'd2c', 'dtc', 'cro', 'aov', 'conversion rate', 'online store',
    'product page', 'checkout', 'retention', 'meta ads', 'google shopping'
  ],
  ai: [
    'llm', 'agent', 'agents', 'prompt', 'rag', 'transformer', 'machine learning',
    'neural', 'openai', 'gemini', 'claude', 'fine tuning', 'inference', 'mcp'
  ],
  fitness: [
    'hypertrophy', 'workout', 'training', 'muscle', 'strength', 'protein',
    'macros', 'calories', 'cardio', 'mobility', 'recovery', 'squat', 'bench', 'deadlift'
  ],
  finance: [
    'investing', 'valuation', 'cash flow', 'balance sheet', 'stocks', 'etf',
    'compounding', 'accounting', 'unit economics', 'margin', 'ebitda'
  ]
};

export function normalizeText(str) {
  return (str || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s@+]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenize(str) {
  return normalizeText(str)
    .split(' ')
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

/**
 * Normalizes a channel identifier (e.g. "@AlexHormozi", "https://youtube.com/@AlexHormozi", "Alex Hormozi")
 * into comparable forms.
 */
export function normalizeChannelRef(ref) {
  const raw = (ref || '').trim();
  if (!raw) return '';
  const handleMatch = raw.match(/@([a-zA-Z0-9._-]+)/);
  if (handleMatch) return `@${handleMatch[1].toLowerCase()}`;
  return normalizeText(raw);
}

export function isChannelMatch(video, channelList = []) {
  if (!channelList || channelList.length === 0) return false;
  const vName = normalizeText(video.channelName || '');
  const vUrl = (video.channelUrl || '').toLowerCase();
  const vHandleMatch = vUrl.match(/@([a-zA-Z0-9._-]+)/);
  const vHandle = vHandleMatch ? `@${vHandleMatch[1].toLowerCase()}` : '';

  for (const raw of channelList) {
    const target = normalizeChannelRef(raw);
    if (!target) continue;
    if (target.startsWith('@')) {
      if (vHandle && vHandle === target) return true;
      if (vUrl.includes(target)) return true;
      // Fallback: compare handle without @ against collapsed channel name
      const stripped = target.slice(1).replace(/[^a-z0-9]/g, '');
      const collapsedName = vName.replace(/\s+/g, '');
      if (stripped.length >= 3 && collapsedName.includes(stripped)) return true;
    } else {
      if (vName === target || vName.includes(target)) return true;
    }
  }
  return false;
}

/**
 * Builds an expanded matching vocabulary from a Focus Profile's topics & goal.
 */
export function buildProfileVocabulary(profile) {
  const exactPhrases = [];
  const topicKeywords = new Set();
  const expandedTerms = new Set();
  const goalKeywords = new Set();

  for (const topic of profile.topics || []) {
    const norm = normalizeText(topic);
    if (!norm) continue;
    exactPhrases.push({ phrase: norm, label: topic });

    // Also split compound topics on "&", ",", "and"
    const subParts = topic.split(/[&,/|]+/).map((s) => normalizeText(s)).filter(Boolean);
    for (const sp of subParts) {
      if (sp.length >= 2) exactPhrases.push({ phrase: sp, label: topic });
    }

    const tokens = tokenize(topic);
    for (const t of tokens) topicKeywords.add(t);

    // Pull in semantic clusters if any cluster key matches the topic
    for (const [clusterKey, synonyms] of Object.entries(SEMANTIC_CLUSTERS)) {
      if (norm.includes(clusterKey) || tokens.includes(clusterKey)) {
        for (const syn of synonyms) expandedTerms.add(syn);
      }
    }
  }

  for (const w of tokenize(profile.goal || '')) {
    if (w.length >= 3) goalKeywords.add(w);
  }

  const blockedPhrases = (profile.blockedKeywords || [])
    .map((k) => normalizeText(k))
    .filter(Boolean);

  return {
    exactPhrases,
    topicKeywords: [...topicKeywords],
    expandedTerms: [...expandedTerms],
    goalKeywords: [...goalKeywords],
    blockedPhrases
  };
}

function containsWholePhrase(haystack, phrase) {
  if (!phrase || !haystack) return false;
  // Pad with spaces so short terms like "ad" or "d2c" match whole tokens, not inside unrelated words
  return ` ${haystack} `.includes(` ${phrase} `);
}

/**
 * Indic / South Asian Unicode script ranges (Devanagari, Bengali, Gurmukhi,
 * Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Sinhala, Urdu/Arabic).
 */
const INDIC_SCRIPT_RE = /[\u0900-\u0DFF\u0600-\u06FF]/;

/**
 * Broad non-Latin script detector for English-only mode (CJK, Cyrillic, Arabic, Indic, Thai, Hangul).
 */
const NON_LATIN_SCRIPT_RE = /[\u0400-\u04FF\u0600-\u06FF\u0900-\u0DFF\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;

/**
 * High-precision India-market & Hinglish indicators (single match is decisive).
 */
const INDIAN_STRONG_PHRASES = [
  'india', 'indian', 'indias', 'bharat', 'desi',
  'hindi', 'hinglish', 'tamil', 'telugu', 'kannada', 'malayalam', 'marathi', 'gujarati', 'bengali', 'punjabi', 'urdu',
  'shark tank india', 'make in india', 'digital india', 'startup india',
  'lakh', 'lakhs', 'crore', 'crores', 'rupee', 'rupees', 'inr',
  'delhi', 'new delhi', 'mumbai', 'bangalore', 'bengaluru', 'hyderabad', 'pune', 'chennai', 'kolkata',
  'noida', 'gurgaon', 'gurugram', 'jaipur', 'ahmedabad', 'surat', 'indore', 'lucknow', 'chandigarh',
  'flipkart', 'meesho', 'myntra', 'nykaa', 'zepto', 'blinkit', 'zomato', 'swiggy', 'razorpay', 'paytm',
  'mamaearth', 'lenskart', 'jiomart', 'indiamart', 'ajio', 'snapdeal', 'phonepe', 'shiprocket', 'delhivery',
  'upi', 'msme', 'gst', 'kirana', 'dhandha', 'vyapar', 'rozgar', 'naukri',
  'kaise', 'kamaye', 'kamayen', 'kamai', 'paisa', 'paise', 'sikhe', 'seekhe', 'seekho', 'sikho',
  'banaye', 'banayen', 'shuru', 'karein', 'karna', 'bechne', 'becho', 'bechna', 'grahak', 'dukaan',
  'samjhe', 'jaaniye', 'janiye', 'dekhiye', 'bataya', 'bataiye', 'kya hai', 'kese', 'kyu', 'kyon',
  'hindi me', 'hindi mein', 'in hindi', 'aasan', 'tarika', 'tareeka', 'jankari', 'jaankari',
  'wscube', 'wscubetech', 'apna college', 'codewithharry', 'think school', 'ankur warikoo',
  'vivek bindra', 'sandeep maheshwari', 'raj shamani', 'ranveer allahbadia', 'beerbiceps',
  'pushkar raj thakur', 'sonu sharma', 'harshvardhan jain', 'abhishek kar', 'pranjal kamra',
  'labour law advisor', 'finology', 'asset yogi', 'dr vivek bindra', 'nitish rajput',
  'akash deep', 'umar tazkeer', 'digital prateek', 'sorav jain', 'siddharth rajsekar',
  'ishaan sharma', 'ishan sharma', 'varun mayya', 'tanay pratap', 'harkirat', 'striver',
  'sahil khanna', 'him eesh madaan', 'himeesh madaan', 'booming bulls', 'ghaziabad',
  'wallah', 'wallahs', 'pw skills', 'physics wallah', 'marketing wallah',
  'simplilearn', 'edureka', 'intellipaat', 'great learning', 'upgrad', 'iide', 'scaler',
  'gyan', 'gyaan', 'guruji', 'bhaiya', 'pathshala', 'paathshala', 'shiksha', 'funda', 'fundas',
  'digital azadi', 'satish kushwaha', 'lakshay', 'aayush', 'vaibhav'
];

/**
 * Secondary Hinglish tokens — require >= 2 hits together to avoid any English false positives.
 */
const HINGLISH_SECONDARY_WORDS = [
  'kare', 'karo', 'kya', 'hai', 'hain', 'mein', 'nhi', 'nahi', 'aap', 'aapka', 'apna', 'apne',
  'wala', 'wale', 'wali', 'sabse', 'bahut', 'bohot', 'sirf', 'bina', 'liye', 'saath', 'sath',
  'kaise', 'kyunki', 'lekin', 'pehle', 'baad', 'zyada', 'jyada', 'accha', 'achha', 'khud',
  'log', 'logo', 'bada', 'chota', 'naya', 'naye', 'dosto', 'bhai', 'yaar', 'seekh', 'samajh'
];

/**
 * Detects whether a video is Indian-market, Indic-script, or Hinglish content.
 */
export function isIndianOrHinglishVideo(video) {
  const rawCombined = `${video.title || ''} ${video.channelName || ''} ${video.snippet || ''}`;

  // 1. Any Indic script or Indian Rupee symbol (₹)
  if (INDIC_SCRIPT_RE.test(rawCombined) || rawCombined.includes('₹')) {
    return { matched: true, reason: 'Indic script / INR currency' };
  }

  // Also check "Rs." / "Rs 500" Indian Rupee notation
  if (/\brs\.?\s*\d/i.test(rawCombined)) {
    return { matched: true, reason: 'INR pricing (Rs.)' };
  }

  // Check channel handle / URL for explicit India markers (e.g., @MarketingIndia, @SalesHindi)
  const handleNorm = (video.channelUrl || '').toLowerCase();
  if (/(india|hindi|bharat|desi|hinglish)/.test(handleNorm)) {
    return { matched: true, reason: 'Indian channel handle' };
  }

  const normAll = normalizeText(rawCombined);

  // 2. Strong India / Hinglish phrases (whole-word / phrase match)
  for (const phrase of INDIAN_STRONG_PHRASES) {
    if (containsWholePhrase(normAll, phrase)) {
      return { matched: true, reason: `Indian/Hinglish signal ("${phrase}")` };
    }
  }

  // 3. Secondary Hinglish density check (>= 2 Hinglish words in title/snippet)
  let hinglishHits = 0;
  for (const w of HINGLISH_SECONDARY_WORDS) {
    if (containsWholePhrase(normAll, w)) {
      hinglishHits++;
      if (hinglishHits >= 2) {
        return { matched: true, reason: 'Hinglish language detected' };
      }
    }
  }

  return { matched: false, reason: null };
}

export function hasNonLatinScript(video) {
  const raw = `${video.title || ''} ${video.channelName || ''}`;
  return NON_LATIN_SCRIPT_RE.test(raw);
}

const INDIA_COUNTRY_NAMES = new Set(['india', 'indien', 'inde', 'indie', 'bharat', 'in']);

/**
 * Checks whether a channel's official YouTube country is excluded by the profile.
 */
export function isExcludedChannelCountry(country, profile) {
  if (!country || !profile || profile.excludeIndianContent === false) return false;
  const norm = normalizeText(country);
  if (!norm || norm === 'unknown') return false;
  return INDIA_COUNTRY_NAMES.has(norm);
}

/**
 * Scores a single video against a Focus Profile.
 * Returns { allowed, score (0-100), matchedTopics, isPinnedChannel, blockReason }.
 */
export function scoreVideoAgainstProfile(video, profile, vocab = null) {
  if (!profile) {
    return { allowed: true, score: 100, matchedTopics: [], isPinnedChannel: false, blockReason: null };
  }

  const v = vocab || buildProfileVocabulary(profile);
  const normTitle = normalizeText(video.title || '');
  const normChannel = normalizeText(video.channelName || '');
  const normSnippet = normalizeText(video.snippet || '');
  const combined = `${normTitle} ${normChannel} ${normSnippet}`.trim();

  // 1. Hard block: Blocked Channel
  if (isChannelMatch(video, profile.blockedChannels)) {
    return { allowed: false, score: 0, matchedTopics: [], isPinnedChannel: false, blockReason: 'Blocked channel' };
  }

  // 1b. Hard block: Non-Latin script (when English-only is enabled)
  if (profile.englishOnly !== false && hasNonLatinScript(video)) {
    return { allowed: false, score: 0, matchedTopics: [], isPinnedChannel: false, blockReason: 'Non-English script' };
  }

  // 1c. Hard block: Channel located in India (official YouTube /about country)
  if (video.channelCountry && isExcludedChannelCountry(video.channelCountry, profile)) {
    return {
      allowed: false,
      score: 0,
      matchedTopics: [],
      isPinnedChannel: false,
      blockReason: `Channel located in ${video.channelCountry}`
    };
  }

  // 1d. Hard block: Indian / Hinglish / India-market content (when enabled)
  if (profile.excludeIndianContent !== false) {
    const indianCheck = isIndianOrHinglishVideo(video);
    if (indianCheck.matched) {
      return {
        allowed: false,
        score: 0,
        matchedTopics: [],
        isPinnedChannel: false,
        blockReason: indianCheck.reason
      };
    }
  }

  // 2. Hard block: Shorts (when enabled)
  if (profile.hideShorts && video.isShort) {
    return { allowed: false, score: 0, matchedTopics: [], isPinnedChannel: false, blockReason: 'Shorts hidden' };
  }

  // 3. Hard block: Duration bounds (only if durationSec is known)
  if (typeof video.durationSec === 'number' && video.durationSec > 0) {
    if (profile.minDurationSec > 0 && video.durationSec < profile.minDurationSec) {
      return {
        allowed: false,
        score: 0,
        matchedTopics: [],
        isPinnedChannel: false,
        blockReason: `Too short (< ${Math.round(profile.minDurationSec / 60)}m)`
      };
    }
    if (profile.maxDurationSec > 0 && video.durationSec > profile.maxDurationSec) {
      return {
        allowed: false,
        score: 0,
        matchedTopics: [],
        isPinnedChannel: false,
        blockReason: `Too long (> ${Math.round(profile.maxDurationSec / 60)}m)`
      };
    }
  }

  // 4. Hard block: Blocked keywords in title or channel (also catch retail-shopping haul traps for "sales")
  const titleAndChannel = `${normTitle} ${normChannel}`;
  for (const bad of v.blockedPhrases) {
    if (containsWholePhrase(titleAndChannel, bad)) {
      return {
        allowed: false,
        score: 0,
        matchedTopics: [],
        isPinnedChannel: false,
        blockReason: `Blocked keyword: "${bad}"`
      };
    }
  }

  // Catch retail shopping haul videos that abuse the word "sale / sales"
  if (
    containsWholePhrase(titleAndChannel, 'shop with me') ||
    containsWholePhrase(titleAndChannel, 'boxing day') ||
    containsWholePhrase(titleAndChannel, 'after christmas sale') ||
    containsWholePhrase(titleAndChannel, 'after christmas sales') ||
    containsWholePhrase(titleAndChannel, 'bank holiday') ||
    containsWholePhrase(titleAndChannel, 'shopping haul') ||
    containsWholePhrase(titleAndChannel, 'clearance sale')
  ) {
    return {
      allowed: false,
      score: 0,
      matchedTopics: [],
      isPinnedChannel: false,
      blockReason: 'Retail shopping haul'
    };
  }

  // 5. Pinned Favorite Channel boost
  const isPinned = isChannelMatch(video, profile.pinnedChannels);

  // 6. Topic phrase & keyword scoring
  let score = 0;
  const matchedTopicsSet = new Set();

  // Exact topic phrase matches (highest signal)
  for (const { phrase, label } of v.exactPhrases) {
    if (containsWholePhrase(normTitle, phrase)) {
      score += 46;
      matchedTopicsSet.add(label);
    } else if (containsWholePhrase(normChannel, phrase)) {
      score += 28;
      matchedTopicsSet.add(label);
    } else if (containsWholePhrase(normSnippet, phrase)) {
      score += 20;
      matchedTopicsSet.add(label);
    }
  }

  // Individual topic token matches
  let topicTokenHits = 0;
  for (const token of v.topicKeywords) {
    if (containsWholePhrase(normTitle, token)) {
      score += 18;
      topicTokenHits++;
    } else if (containsWholePhrase(combined, token)) {
      score += 9;
      topicTokenHits++;
    }
  }

  // Semantic cluster / practitioner terminology matches
  let semanticHits = 0;
  for (const term of v.expandedTerms) {
    if (containsWholePhrase(normTitle, term)) {
      score += 16;
      semanticHits++;
    } else if (containsWholePhrase(normSnippet, term)) {
      score += 8;
      semanticHits++;
    }
  }

  // Goal statement token matches (small nudge)
  let goalHits = 0;
  for (const gw of v.goalKeywords) {
    if (containsWholePhrase(normTitle, gw)) {
      goalHits++;
    }
  }
  score += Math.min(goalHits * 5, 15);

  // If fetched specifically for a topic query (tagged by feed-engine), give provenance credit
  // while still verifying content isn't off-topic noise
  if (video.sourceTopic && matchedTopicsSet.size === 0 && (topicTokenHits > 0 || semanticHits > 0)) {
    matchedTopicsSet.add(video.sourceTopic);
    score += 14;
  } else if (video.sourceTopic && matchedTopicsSet.size === 0) {
    // Came from a topic search directly, small baseline credit
    score += 10;
  }

  if (isPinned) {
    score = Math.max(score + 38, 82);
  }

  // Quality/signal adjustments: reward longer educational videos slightly, nudge fresh content
  if (typeof video.durationSec === 'number') {
    if (video.durationSec >= 480 && video.durationSec <= 3600) score += 6; // 8-60 min sweet spot
  }
  if (typeof video.ageDays === 'number' && video.ageDays <= 45) {
    score += 5;
  }

  // Slight clickbait penalty for ALL-CAPS shouting titles (>65% uppercase letters)
  const rawLetters = (video.title || '').replace(/[^a-zA-Z]/g, '');
  if (rawLetters.length >= 15) {
    const upperCount = (rawLetters.match(/[A-Z]/g) || []).length;
    if (upperCount / rawLetters.length > 0.72) {
      score -= 8;
    }
  }

  // Clamp 0..100
  score = Math.max(0, Math.min(100, Math.round(score)));

  // Strictness threshold
  let threshold = 22;
  if (profile.strictness === 'strict') threshold = 32;
  else if (profile.strictness === 'zen') threshold = 40;
  else if (profile.strictness === 'balanced') threshold = 18;

  // If profile has NO topics & NO pinned channels yet, allow everything not explicitly blocked
  const hasCriteria =
    (profile.topics && profile.topics.length > 0) ||
    (profile.pinnedChannels && profile.pinnedChannels.length > 0);

  const allowed = !hasCriteria || isPinned || score >= threshold;

  return {
    allowed,
    score,
    matchedTopics: [...matchedTopicsSet],
    isPinnedChannel: isPinned,
    blockReason: allowed ? null : `Off-topic (${score}% relevance)`
  };
}

/**
 * Generates clean, high-signal YouTube search queries from a Focus Profile's topics.
 */
export function buildSearchQueriesForProfile(profile) {
  const topics = (profile.topics || []).map((t) => t.trim()).filter(Boolean);
  const modifiers = (profile.queryModifiers || []).map((m) => m.trim()).filter(Boolean);
  const primaryQueries = [];
  const modifierQueries = [];

  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i];
    // Disambiguate bare "Sales" so YouTube doesn't return retail Christmas/holiday shopping sales
    let searchTopic = topic;
    if (/^sales$/i.test(searchTopic)) {
      searchTopic = 'B2B sales closing skills';
    }
    // Western YouTube overwhelmingly uses "DTC" while Indian YouTube uses "D2C"
    if (profile.excludeIndianContent !== false) {
      searchTopic = searchTopic
        .replace(/\bD2C\b/gi, 'DTC')
        .replace(/\bDTC\s*&\s*DTC\b/gi, 'DTC ecommerce');
    }
    const regionSuffix =
      profile.excludeIndianContent !== false ? ' -india -hindi -indian -wallah' : '';

    // Guarantee EVERY topic gets a primary query first (never cut off topic #6+)
    primaryQueries.push({ query: `${searchTopic}${regionSuffix}`, topic });

    // Queue high-signal modifier queries second so they fill remaining slots round-robin
    if (modifiers.length > 0) {
      const mod = modifiers[i % modifiers.length];
      if (!normalizeText(searchTopic).includes(normalizeText(mod))) {
        modifierQueries.push({ query: `${searchTopic} ${mod}${regionSuffix}`, topic });
      }
    }
  }

  // Always include every primary topic query, plus modifier queries up to 12 total
  const cap = Math.max(12, primaryQueries.length);
  return [...primaryQueries, ...modifierQueries].slice(0, cap);
}
