/**
 * Optional AI Relevance Curator & AI Profile Generator.
 * Supports Google Gemini API, OpenAI API, and Ollama / OpenAI-compatible endpoints.
 */

import { getAiCache, setAiCache } from '../shared/storage.js';

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

function extractJsonObject(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip markdown code fences if present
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

async function callLlmJson(aiConfig, systemPrompt, userPrompt) {
  const provider = aiConfig.provider || 'gemini';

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
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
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

  const goalKey = hashStr(`${profile.id}|${profile.name}|${profile.goal}|${(profile.topics || []).join(',')}`);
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

  const batch = uncached.slice(0, 45);
  const systemPrompt =
    'You are a strict YouTube feed curator. Evaluate each video against the user focus profile and return ONLY valid JSON of the form {"results":[{"id":"videoId","score":0,"reason":"max 6 words"}]}. Score 0-100: 85-100 = directly actionable, high-signal match; 65-84 = solid match; 40-64 = tangential or shallow; 0-39 = off-topic, entertainment, clickbait, or unrelated.';

  const payload = {
    focusProfile: {
      name: profile.name,
      goal: profile.goal || `Strictly videos about: ${(profile.topics || []).join(', ')}`,
      topics: profile.topics || [],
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

    const now = Date.now();
    for (const item of list) {
      if (!item || !item.id) continue;
      const numScore = Math.max(0, Math.min(100, Math.round(Number(item.score) || 0)));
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
  const result = await callLlmJson(
    aiConfig,
    'Return ONLY valid JSON: {"ok":true,"message":"Connected"}',
    'Respond with ok=true.'
  );
  return { ok: true, message: result?.message || 'Connected successfully!' };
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
