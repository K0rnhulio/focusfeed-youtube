/**
 * Default Focus Profiles, starter templates, and schema definitions for FocusFeed.
 */

export const SCHEMA_VERSION = 1;

export const DEFAULT_BLOCKED_KEYWORDS = [
  'prank',
  'drama',
  'gossip',
  'reaction',
  'reacts to',
  'vlog',
  'mukbang',
  'roast',
  'exposed',
  'beef',
  'celebrity',
  'gaming',
  'gameplay',
  'minecraft',
  'fortnite',
  'tiktok compilation',
  'funny moments',
  'try not to laugh',
  'asmr',
  'shop with me',
  'shopping haul',
  'try on haul',
  'thrift haul',
  'christmas sale',
  'christmas sales',
  'boxing day sale',
  'bank holiday sale',
  'clearance sale',
  'black friday haul'
];

export const DEFAULT_AI_CONFIG = {
  enabled: false,
  provider: 'vertex', // 'vertex' | 'gemini' | 'openai' | 'ollama' | 'custom'
  vertexAuthMode: 'api_key', // 'api_key' | 'service_account' | 'bearer_token'
  vertexProjectId: '',
  vertexLocation: 'global', // 'global' | 'us-central1' | 'europe-west4' | 'asia-southeast1' | ...
  vertexServiceAccountJson: '',
  apiKey: '', // API key (Vertex Express / Gemini / OpenAI) or OAuth Bearer token for vertex bearer_token mode
  model: 'gemini-3-flash-preview',
  baseUrl: '',
  minAiScore: 62
};

export const VERTEX_MODEL_PRESETS = [
  { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview (Fast & sharp — Recommended)' },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview (Flagship reasoning & strictness)' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite (Ultra-fast, lowest cost)' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Legacy / regional)' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Legacy / regional)' }
];

export const PROFILE_TEMPLATES = [
  {
    id: 'sales-d2c-marketing',
    name: 'Sales, Digital Marketing & D2C',
    emoji: '🚀',
    color: '#ef4444',
    goal:
      'I am focusing on sales, digital marketing, and building/scaling D2C brands. Show me actionable frameworks, ad breakdowns, conversion optimization, cold outreach, copywriting, and real brand case studies. Hide entertainment, clickbait, politics, gaming, and unrelated content.',
    topics: [
      'B2B & High-Ticket Sales',
      'Digital Marketing',
      'DTC & D2C Brands',
      'Meta Ads & Performance Marketing',
      'Ecommerce Growth & CRO',
      'Cold Outreach & Closing'
    ],
    queryModifiers: ['strategy', 'case study', 'breakdown', 'framework'],
    pinnedChannels: [
      // Users can edit/add/remove any @handle or channel name
    ],
    blockedKeywords: [...DEFAULT_BLOCKED_KEYWORDS, 'crypto', 'forex', 'day trading', 'dropshipping scam'],
    blockedChannels: [],
    strictness: 'strict', // 'balanced' | 'strict' | 'zen'
    freshness: 'year', // 'any' | 'year' | 'month' | 'week'
    searchRegion: 'US', // 'US' | 'GB' | 'CA' | 'AU' | 'ANY'
    englishOnly: true,
    excludeIndianContent: true,
    minDurationSec: 120, // skip shorts / ultra-short clips
    maxDurationSec: 0, // 0 = unlimited
    hideShorts: true,
    hideComments: false,
    hideEndScreens: true,
    sidebarMode: 'filter_and_fill' // 'filter_and_fill' | 'filter_only' | 'hide_all'
  },
  {
    id: 'deep-tech-ai',
    name: 'AI Engineering & Software',
    emoji: '⚡',
    color: '#6366f1',
    goal:
      'Practical software engineering, AI agents, LLM architecture, system design, and shipping products. No hype news recaps or clickbait.',
    topics: [
      'AI Engineering',
      'System Design',
      'LLM Agents',
      'TypeScript & Web Architecture',
      'Startup Engineering'
    ],
    queryModifiers: ['deep dive', 'architecture', 'tutorial', 'explained'],
    pinnedChannels: [],
    blockedKeywords: [...DEFAULT_BLOCKED_KEYWORDS, 'ai will destroy', 'replaced by ai'],
    blockedChannels: [],
    strictness: 'strict',
    freshness: 'year',
    searchRegion: 'US',
    englishOnly: true,
    excludeIndianContent: true,
    minDurationSec: 180,
    maxDurationSec: 0,
    hideShorts: true,
    hideComments: false,
    hideEndScreens: true,
    sidebarMode: 'filter_and_fill'
  },
  {
    id: 'fitness-nutrition',
    name: 'Fitness, Training & Nutrition',
    emoji: '🏋️',
    color: '#10b981',
    goal:
      'Evidence-based hypertrophy training, mobility, strength programming, and practical nutrition. No fitness influencer drama.',
    topics: [
      'Hypertrophy Training',
      'Evidence Based Fitness',
      'High Protein Nutrition',
      'Strength Programming',
      'Mobility & Recovery'
    ],
    queryModifiers: ['science', 'guide', 'workout', 'technique'],
    pinnedChannels: [],
    blockedKeywords: [...DEFAULT_BLOCKED_KEYWORDS, 'natty or not', 'steroids drama'],
    blockedChannels: [],
    strictness: 'strict',
    freshness: 'any',
    searchRegion: 'US',
    englishOnly: true,
    excludeIndianContent: true,
    minDurationSec: 120,
    maxDurationSec: 0,
    hideShorts: true,
    hideComments: false,
    hideEndScreens: true,
    sidebarMode: 'filter_and_fill'
  }
];

export function createBlankProfile(overrides = {}) {
  const id = overrides.id || `profile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    name: overrides.name || 'New Focus Profile',
    emoji: overrides.emoji || '🎯',
    color: overrides.color || '#f97316',
    goal: overrides.goal || '',
    topics: Array.isArray(overrides.topics) ? overrides.topics : [],
    queryModifiers: Array.isArray(overrides.queryModifiers)
      ? overrides.queryModifiers
      : ['strategy', 'guide', 'breakdown'],
    pinnedChannels: Array.isArray(overrides.pinnedChannels) ? overrides.pinnedChannels : [],
    blockedKeywords: Array.isArray(overrides.blockedKeywords)
      ? overrides.blockedKeywords
      : [...DEFAULT_BLOCKED_KEYWORDS],
    blockedChannels: Array.isArray(overrides.blockedChannels) ? overrides.blockedChannels : [],
    strictness: overrides.strictness || 'strict',
    freshness: overrides.freshness || 'year',
    searchRegion: overrides.searchRegion || 'US',
    englishOnly: overrides.englishOnly !== undefined ? overrides.englishOnly : true,
    excludeIndianContent:
      overrides.excludeIndianContent !== undefined ? overrides.excludeIndianContent : true,
    minDurationSec: typeof overrides.minDurationSec === 'number' ? overrides.minDurationSec : 120,
    maxDurationSec: typeof overrides.maxDurationSec === 'number' ? overrides.maxDurationSec : 0,
    hideShorts: overrides.hideShorts !== undefined ? overrides.hideShorts : true,
    hideComments: overrides.hideComments !== undefined ? overrides.hideComments : false,
    hideEndScreens: overrides.hideEndScreens !== undefined ? overrides.hideEndScreens : true,
    sidebarMode: overrides.sidebarMode || 'filter_and_fill'
  };
}

export function getInitialState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: true,
    activeProfileId: PROFILE_TEMPLATES[0].id,
    profiles: [structuredClone(PROFILE_TEMPLATES[0])],
    ai: { ...DEFAULT_AI_CONFIG },
    queue: [],
    stats: {
      date: new Date().toISOString().slice(0, 10),
      blockedToday: 0,
      blockedTotal: 0
    }
  };
}
