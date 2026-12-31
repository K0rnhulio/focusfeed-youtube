/**
 * AI Relevance Curator & AI Profile Generator.
 * Supports:
 *  - Google Vertex AI (Express API Key, GCP Service Account JSON with auto OAuth2 JWT, or OAuth Bearer Token)
 *    - Works with Gemini models (global & regional endpoints) AND Vertex Model Garden OpenAI-compatible models (publisher/model)
 *  - Google AI Studio (Gemini API)
 *  - OpenAI API
 *  - Ollama (Local) & Custom OpenAI-compatible endpoints
 */

import { getAiCache, setAiCache } from '../shared/storage.js';

// In-memory OAuth2 access token cache for GCP Service Accounts (auto-refreshed before expiry)
const serviceAccountTokenCache = new Map();

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function strToBase64Url(str) {
  return bytesToBase64Url(new TextEncoder().encode(str));
}

function pemToArrayBuffer(pem) {
  const b64 = String(pem || '')
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Mints an RS256-signed JWT assertion for Google Cloud OAuth2 using Web Crypto API.
 */
export async function createServiceAccountJwt(sa, nowSec = Math.floor(Date.now() / 1000)) {
  if (!sa?.client_email || !sa?.private_key) {
    throw new Error('Service Account JSON must contain "client_email" and "private_key".');
  }
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = strToBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = strToBase64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600
    })
  );
  const signingInput = `${header}.${payload}`;
  const keyBuf = pemToArrayBuffer(sa.private_key);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBuf,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const sig = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${signingInput}.${sig}`;
}

async function getServiceAccountAccessToken(serviceAccountJson) {
  let sa;
  try {
    sa = typeof serviceAccountJson === 'string' ? JSON.parse(serviceAccountJson) : serviceAccountJson;
  } catch {
    throw new Error('Invalid GCP Service Account JSON.');
  }

  const cacheKey = `${sa.client_email}:${sa.private_key_id || ''}`;
  const cached = serviceAccountTokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 120_000) {
    return { token: cached.token, projectId: sa.project_id || '' };
  }

  const jwt = await createServiceAccountJwt(sa);
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google OAuth2 token exchange failed (${res.status}): ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  if (!data?.access_token) {
    throw new Error('Google OAuth2 response did not include an access_token.');
  }

  const ttlMs = (Number(data.expires_in) || 3600) * 1000;
  serviceAccountTokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + ttlMs
  });

  return { token: data.access_token, projectId: sa.project_id || '' };
}

/**
 * Computes the exact Vertex AI REST endpoint for Express API Key, Global, Regional,
 * or Model Garden OpenAI-compatible partner models (e.g. `meta/llama-3.3-70b-instruct-maas`).
 */
export function buildVertexEndpoint({ authMode, projectId, location, model }) {
  const cleanModel = (model || 'gemini-3-flash-preview').trim();
  const cleanLocation = (location || 'global').trim() || 'global';
  const cleanProject = (projectId || '').trim();
  const host =
    cleanLocation === 'global'
      ? 'https://aiplatform.googleapis.com'
      : `https://${cleanLocation}-aiplatform.googleapis.com`;

  // Vertex AI Express Mode (API key on project-less global publisher endpoint)
  if (authMode === 'api_key' && (!cleanProject || !cleanModel.includes('/'))) {
    const modelName = cleanModel.includes('/') ? cleanModel.split('/').pop() : cleanModel;
    return {
      mode: 'gemini',
      url: `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(
        modelName
      )}:generateContent`
    };
  }

  if (!cleanProject) {
    throw new Error(
      'Vertex AI Project ID is required (or switch Auth Mode to "Vertex AI API Key (Express)").'
    );
  }

  // Partner / OpenAI-compatible Model Garden model (e.g. "meta/llama-3.3-70b-instruct-maas", "deepseek-ai/...")
  if (cleanModel.includes('/') && !cleanModel.startsWith('google/')) {
    return {
      mode: 'openai_compat',
      modelId: cleanModel,
      url: `${host}/v1beta1/projects/${encodeURIComponent(
        cleanProject
      )}/locations/${encodeURIComponent(cleanLocation)}/endpoints/openapi/chat/completions`
    };
  }

  // Native Google Gemini model on Vertex AI (global or regional)
  const geminiModel = cleanModel.startsWith('google/') ? cleanModel.slice('google/'.length) : cleanModel;
  return {
    mode: 'gemini',
    url: `${host}/v1/projects/${encodeURIComponent(cleanProject)}/locations/${encodeURIComponent(
      cleanLocation
    )}/publishers/google/models/${encodeURIComponent(geminiModel)}:generateContent`
  };
}

function extractJsonObject(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      try {
        return JSON.parse(fence[1].trim());
      } catch {
        // continue
      }
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function fetchWithTimeout(url, options, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function buildGeminiGenerationConfig(model) {
  const cfg = {
    temperature: 0.15,
    responseMimeType: 'application/json'
  };
  const m = (model || '').toLowerCase();
  // Gemini 3 / 3.1 default thinking can take 20-45s on batches; minimal thinking drops latency to ~2-5s
  if (m.includes('gemini-3') && !m.includes('pro')) {
    cfg.thinkingConfig = { thinkingLevel: 'minimal' };
  } else if (m.includes('gemini-3') && m.includes('pro')) {
    cfg.thinkingConfig = { thinkingLevel: 'low' };
  }
  return cfg;
}

async function callVertexJson(aiConfig, systemPrompt, userPrompt) {
  const rawKey = (aiConfig.apiKey || '').trim().replace(/^["']|["']$/g, '');
  let authMode = aiConfig.vertexAuthMode || 'api_key';

  // Auto-correct common 401 mistake: Vertex AI Express API keys ("AQ....") or Google API keys ("AIza...")
  // MUST be sent via x-goog-api-key, NEVER as "Authorization: Bearer ..." (which always returns HTTP 401).
  if (authMode === 'bearer_token' && /^(AQ\.|AIza)/i.test(rawKey)) {
    authMode = 'api_key';
  }
  if (authMode === 'service_account' && !(aiConfig.vertexServiceAccountJson || '').trim() && /^(AQ\.|AIza)/i.test(rawKey)) {
    authMode = 'api_key';
  }

  let projectId = (aiConfig.vertexProjectId || '').trim();
  const location = (aiConfig.vertexLocation || 'global').trim() || 'global';
  const model = (aiConfig.model || 'gemini-3-flash-preview').trim();

  const headers = { 'Content-Type': 'application/json' };
  let queryKeyParam = '';

  if (authMode === 'service_account') {
    if (!(aiConfig.vertexServiceAccountJson || '').trim()) {
      throw new Error('Paste or upload your GCP Service Account JSON key (or switch Auth Mode to Vertex AI API Key).');
    }
    const auth = await getServiceAccountAccessToken(aiConfig.vertexServiceAccountJson);
    headers.Authorization = `Bearer ${auth.token}`;
    if (!projectId && auth.projectId) projectId = auth.projectId;
  } else if (authMode === 'bearer_token') {
    const token = rawKey.replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('Vertex AI OAuth Bearer token is missing.');
    headers.Authorization = `Bearer ${token}`;
  } else {
    // Vertex AI Express API Key
    if (!rawKey) throw new Error('Vertex AI API key is missing.');
    headers['x-goog-api-key'] = rawKey;
    queryKeyParam = `?key=${encodeURIComponent(rawKey)}`;
  }

  const endpoint = buildVertexEndpoint({ authMode, projectId, location, model });
  const targetUrl = queryKeyParam ? `${endpoint.url}${queryKeyParam}` : endpoint.url;

  if (endpoint.mode === 'openai_compat') {
    const res = await fetchWithTimeout(
      targetUrl,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: endpoint.modelId,
          temperature: 0.15,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ]
        })
      },
      20000
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Vertex AI Model Garden error (${res.status}): ${errText.slice(0, 220)}`);
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || '';
    const parsed = extractJsonObject(text);
    if (!parsed) throw new Error('Could not parse JSON from Vertex AI response.');
    return parsed;
  }

  // Native Vertex AI Gemini generateContent payload
  const res = await fetchWithTimeout(
    targetUrl,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        systemInstruction: { role: 'system', parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: buildGeminiGenerationConfig(model)
      })
    },
    20000
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (res.status === 401) {
      throw new Error(
        `Vertex AI 401 Unauthorized — verify Auth Mode is "Vertex AI API Key (Express / Global)" for AQ. keys, or refresh your OAuth token. Details: ${errText.slice(0, 140)}`
      );
    }
    throw new Error(`Vertex AI error (${res.status}): ${errText.slice(0, 220)}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text =
    parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim() ||
    parts[0]?.text ||
    '';
  const parsed = extractJsonObject(text);
  if (!parsed) throw new Error('Could not parse JSON from Vertex AI response.');
  return parsed;
}

async function callLlmJson(aiConfig, systemPrompt, userPrompt) {
  const provider = aiConfig.provider || 'vertex';
  const rawKey = (aiConfig.apiKey || '').trim().replace(/^["']|["']$/g, '');

  // Vertex AI Express API keys ("AQ....") only work on Vertex AI, never on AI Studio or OpenAI
  if (provider === 'vertex' || rawKey.startsWith('AQ.')) {
    return callVertexJson(
      {
        ...aiConfig,
        provider: 'vertex',
        vertexAuthMode: rawKey.startsWith('AQ.') ? 'api_key' : aiConfig.vertexAuthMode || 'api_key',
        apiKey: rawKey
      },
      systemPrompt,
      userPrompt
    );
  }

  if (provider === 'gemini') {
    const apiKey = (aiConfig.apiKey || '').trim();
    if (!apiKey) throw new Error('Gemini API key is missing.');
    const model = (aiConfig.model || 'gemini-2.5-flash').trim();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.15,
          responseMimeType: 'application/json'
        }
      })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 180)}`);
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text =
      parts
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim() ||
      parts[0]?.text ||
      '';
    const parsed = extractJsonObject(text);
    if (!parsed) throw new Error('Could not parse JSON from Gemini response.');
    return parsed;
  }

  // OpenAI, Ollama, or Custom OpenAI-compatible
  let endpoint = 'https://api.openai.com/v1/chat/completions';
  if (provider === 'ollama') {
    const base = (aiConfig.baseUrl || 'http://localhost:11434').replace(/\/+$/, '');
    endpoint = base.endsWith('/v1/chat/completions') ? base : `${base}/v1/chat/completions`;
  } else if (provider === 'custom') {
    const base = (aiConfig.baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('Custom API base URL is missing.');
    endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  }

  const headers = { 'Content-Type': 'application/json' };
  const apiKey = (aiConfig.apiKey || '').trim();
  if (provider === 'openai' && !apiKey) {
    throw new Error('OpenAI API key is missing.');
  }
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const model = (
    aiConfig.model || (provider === 'ollama' ? 'llama3.2' : 'gpt-4o-mini')
  ).trim();

  const body = {
    model,
    temperature: 0.15,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (provider === 'openai') {
    body.response_format = { type: 'json_object' };
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI API error (${res.status}): ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || '';
  const parsed = extractJsonObject(text);
  if (!parsed) throw new Error('Could not parse JSON from AI response.');
  return parsed;
}

/**
 * Scores a list of candidate videos with the configured AI provider, using local cache.
 */
export async function scoreVideosWithAi(videos, profile, aiConfig) {
  if (!aiConfig?.enabled || !videos || videos.length === 0) {
    return { scores: {}, warning: null, usedAi: false };
  }

  const goalKey = hashStr(
    `${profile.id}|${profile.name}|${profile.goal}|${(profile.topics || []).join(',')}|${aiConfig.provider}|${aiConfig.model}`
  );
  const cache = await getAiCache();
  const scores = {};
  const uncached = [];

  for (const v of videos) {
    const cacheKey = `${goalKey}:${v.videoId}`;
    const hit = cache[cacheKey];
    if (hit && typeof hit.score === 'number') {
      scores[v.videoId] = hit;
    } else {
      uncached.push(v);
    }
  }

  if (uncached.length === 0) {
    return { scores, warning: null, usedAi: true };
  }

  const regionRules = [];
  if (profile.englishOnly !== false) {
    regionRules.push('Strictly English-language videos only (score 0 for non-English titles/channels).');
  }
  if (profile.excludeIndianContent !== false) {
    regionRules.push(
      'Strictly EXCLUDE any Indian-market, Indian-creator, Hindi, Hinglish, or India-focused content (score 0 immediately).'
    );
  }

  const batch = uncached.slice(0, 30);
  const systemPrompt =
    `You are a strict YouTube feed curator. Evaluate each video against the user focus profile and return ONLY valid JSON of the form {"results":[{"id":"videoId","score":85,"reason":"max 5 words"}]}. IMPORTANT: score MUST be an integer from 0 to 100 (NOT 0 to 10). 85-100 = directly actionable high-signal match; 65-84 = solid match; 40-64 = tangential; 0-39 = off-topic, entertainment, clickbait, or unrelated. ${regionRules.join(' ')}`.trim();

  const payload = {
    focusProfile: {
      name: profile.name,
      goal: profile.goal || `Strictly videos about: ${(profile.topics || []).join(', ')}`,
      topics: profile.topics || [],
      targetRegion: profile.searchRegion || 'US',
      englishOnly: profile.englishOnly !== false,
      excludeIndianContent: profile.excludeIndianContent !== false,
      blockedKeywords: (profile.blockedKeywords || []).slice(0, 20)
    },
    videos: batch.map((v) => ({
      id: v.videoId,
      title: v.title,
      channel: v.channelName,
      duration: v.durationText,
      snippet: (v.snippet || '').slice(0, 140)
    }))
  };

  try {
    const response = await callLlmJson(
      aiConfig,
      systemPrompt,
      `Score every video in this JSON payload strictly:\n${JSON.stringify(payload)}`
    );

    const list = Array.isArray(response.results)
      ? response.results
      : Array.isArray(response.videos)
      ? response.videos
      : [];

    // Guard against models that output 0-10 scores instead of 0-100
    const numericScores = list
      .map((item) => Number(item?.score))
      .filter((n) => Number.isFinite(n) && n > 0);
    const maxObserved = numericScores.length > 0 ? Math.max(...numericScores) : 0;
    const scaleFactor = maxObserved > 0 && maxObserved <= 10 ? 10 : 1;

    const now = Date.now();
    for (const item of list) {
      if (!item || !item.id) continue;
      const rawNum = Number(item.score) || 0;
      const numScore = Math.max(0, Math.min(100, Math.round(rawNum * scaleFactor)));
      const entry = {
        score: numScore,
        reason: String(item.reason || '').slice(0, 60),
        ts: now
      };
      scores[item.id] = entry;
      cache[`${goalKey}:${item.id}`] = entry;
    }

    await setAiCache(cache);
    return { scores, warning: null, usedAi: true };
  } catch (err) {
    return {
      scores,
      warning: err?.message || 'AI curation failed; fell back to local smart scoring.',
      usedAi: false
    };
  }
}

export async function testAiConnection(aiConfig) {
  const started = Date.now();
  const result = await callLlmJson(
    aiConfig,
    'Return ONLY valid JSON: {"ok":true,"message":"Connected"}',
    'Respond with ok=true.'
  );
  const elapsed = Date.now() - started;
  const label =
    aiConfig.provider === 'vertex'
      ? `Vertex AI (${aiConfig.model || 'gemini-2.5-flash'} • ${aiConfig.vertexLocation || 'global'})`
      : `${aiConfig.provider} (${aiConfig.model || 'default'})`;
  return {
    ok: true,
    message: `${result?.message || 'Connected'} — ${label} in ${elapsed}ms`
  };
}

export async function generateProfileFromGoal(userGoal, aiConfig) {
  const systemPrompt =
    'You design focused YouTube interest profiles. Return ONLY valid JSON with keys: name (short string), emoji (single emoji), goal (2 concise sentences defining what to include and exclude), topics (array of 5-7 specific searchable YouTube topics), queryModifiers (array of 3-4 words like "strategy", "case study", "breakdown", "tutorial"), blockedKeywords (array of 6-10 distraction/clickbait keywords to exclude).';

  const result = await callLlmJson(
    aiConfig,
    systemPrompt,
    `Create a strict YouTube Focus Profile for this goal:\n"${userGoal}"`
  );

  return {
    name: String(result.name || 'Custom Focus Profile').slice(0, 48),
    emoji: String(result.emoji || '🎯').slice(0, 4),
    goal: String(result.goal || userGoal),
    topics: Array.isArray(result.topics) ? result.topics.map(String).filter(Boolean).slice(0, 10) : [],
    queryModifiers: Array.isArray(result.queryModifiers)
      ? result.queryModifiers.map(String).filter(Boolean).slice(0, 6)
      : ['strategy', 'breakdown', 'case study'],
    blockedKeywords: Array.isArray(result.blockedKeywords)
      ? result.blockedKeywords.map(String).filter(Boolean).slice(0, 15)
      : []
  };
}
