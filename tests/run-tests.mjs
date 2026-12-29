import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { PROFILE_TEMPLATES } from '../src/shared/defaults.js';
import { buildVertexEndpoint, createServiceAccountJwt } from '../src/background/ai-curator.js';
import {
  extractYtInitialData,
  extractVideosFromInitialData,
  extractChannelCountryFromHtml,
  parseDurationToSeconds,
  parseAgeInDays,
  parseViewCount,
  parseYouTubeHtml
} from '../src/shared/youtube-parser.js';
import {
  buildProfileVocabulary,
  buildSearchQueriesForProfile,
  scoreVideoAgainstProfile,
  isExcludedChannelCountry
} from '../src/shared/relevance.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error('       ', err?.message || err);
    process.exitCode = 1;
  }
}

console.log('\nRunning FocusFeed verification suite...\n');

// 1. Manifest & file existence checks
await test('manifest.json is valid and all referenced files exist', () => {
  const manifestPath = path.join(rootDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);

  const requiredFiles = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_page,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])])
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(rootDir, rel);
    assert.ok(fs.existsSync(abs), `Missing manifest asset: ${rel}`);
  }
});

await test('Zen Browser build (dist/zen + dist/focusfeed-zen.xpi) is valid Gecko MV3', () => {
  const zenDir = path.join(rootDir, 'dist', 'zen');
  const zenManifest = JSON.parse(fs.readFileSync(path.join(zenDir, 'manifest.json'), 'utf8'));
  assert.equal(zenManifest.manifest_version, 3);
  assert.ok(zenManifest.browser_specific_settings?.gecko?.id);
  assert.deepEqual(zenManifest.background.scripts, ['src/background/service-worker.js']);
  assert.equal(zenManifest.background.type, 'module');
  assert.equal(zenManifest.background.service_worker, undefined);

  const zenFiles = [
    ...zenManifest.background.scripts,
    zenManifest.action.default_popup,
    zenManifest.options_ui.page,
    ...Object.values(zenManifest.icons),
    ...zenManifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])])
  ];
  for (const rel of zenFiles) {
    assert.ok(fs.existsSync(path.join(zenDir, rel)), `Missing Zen asset: ${rel}`);
  }

  // Validate every host_permission against Gecko's exact match pattern regex
  const geckoMatchRe = /^(https?|wss?|file|ftp|\*):\/\/(\*|\*\.[^*/]+|[^*/]+)\/.*$/;
  for (const perm of zenManifest.host_permissions || []) {
    assert.match(perm, geckoMatchRe, `Invalid Gecko host_permission match pattern: ${perm}`);
  }

  // Execute classic relevance-global.js & youtube-parser-global.js in an isolated sandbox
  const globalScript = fs.readFileSync(path.join(zenDir, 'src', 'shared', 'relevance-global.js'), 'utf8');
  const parserScript = fs.readFileSync(path.join(zenDir, 'src', 'shared', 'youtube-parser-global.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(globalScript, sandbox);
  vm.runInNewContext(parserScript, sandbox);
  assert.equal(typeof sandbox.__FOCUSFEED_RELEVANCE__?.scoreVideoAgainstProfile, 'function');
  assert.equal(typeof sandbox.__FOCUSFEED_RELEVANCE__?.buildProfileVocabulary, 'function');
  assert.equal(typeof sandbox.__FOCUSFEED_PARSER__?.extractVideosFromInitialData, 'function');
  assert.equal(typeof sandbox.__FOCUSFEED_PARSER__?.parseYouTubeHtml, 'function');

  // Verify .xpi exists and uses forward-slash paths with manifest.json at root
  const xpiPath = path.join(rootDir, 'dist', 'focusfeed-zen.xpi');
  assert.ok(fs.existsSync(xpiPath), 'Missing dist/focusfeed-zen.xpi');
  const entries = JSON.parse(
    execFileSync(
      'python',
      ['-c', 'import json, sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps(z.namelist()))', xpiPath],
      { encoding: 'utf8' }
    )
  );
  assert.ok(entries.includes('manifest.json'), '.xpi missing root manifest.json');
  assert.ok(entries.includes('src/shared/relevance-global.js'), '.xpi missing relevance-global.js');
  assert.ok(entries.includes('src/shared/youtube-parser-global.js'), '.xpi missing youtube-parser-global.js');
  assert.ok(entries.every((e) => !e.includes('\\')), '.xpi contains invalid Windows backslash paths');
});

// 2. Parser utility tests
await test('parseDurationToSeconds parses MM:SS, HH:MM:SS, and rejects LIVE/SHORTS', () => {
  assert.equal(parseDurationToSeconds('25:58'), 1558);
  assert.equal(parseDurationToSeconds('1:04:12'), 3852);
  assert.equal(parseDurationToSeconds('0:45'), 45);
  assert.equal(parseDurationToSeconds('LIVE'), null);
  assert.equal(parseDurationToSeconds('SHORTS'), null);
});

await test('parseViewCount and parseAgeInDays handle YouTube formats', () => {
  assert.equal(parseViewCount('372K views'), 372000);
  assert.equal(parseViewCount('1.5M'), 1500000);
  assert.equal(parseViewCount('4,521 views'), 4521);
  assert.equal(parseAgeInDays('8d ago'), 8);
  assert.equal(parseAgeInDays('2 weeks ago'), 14);
  assert.equal(parseAgeInDays('3 months ago'), 90);
});

await test('extractYtInitialData parses balanced JSON even with inline }; inside strings', () => {
  const fakeHtml = `
    <html><script>
      var ytInitialData = {"title":"hello }; world","contents":{"videoRenderer":{"videoId":"abc123XYZ01","title":{"simpleText":"D2C Meta Ads Breakdown"},"ownerText":{"runs":[{"text":"Growth Lab"}]},"lengthText":{"simpleText":"18:30"}}}};
    </script></html>
  `;
  const data = extractYtInitialData(fakeHtml);
  assert.ok(data);
  const { videos } = parseYouTubeHtml(fakeHtml);
  assert.equal(videos.length, 1);
  assert.equal(videos[0].videoId, 'abc123XYZ01');
  assert.equal(videos[0].durationSec, 1110);
  assert.equal(videos[0].isShort, false);
});

// 3. Relevance scoring tests (Sales, Digital Marketing & D2C profile)
await test('Sales & D2C profile approves high-signal relevant videos and blocks off-topic distractions', () => {
  const profile = structuredClone(PROFILE_TEMPLATES[0]);
  profile.pinnedChannels = ['@AlexHormozi'];
  profile.blockedChannels = ['DramaCentral'];
  const vocab = buildProfileVocabulary(profile);

  const goodD2C = scoreVideoAgainstProfile(
    {
      videoId: 'v1',
      title: 'How This D2C Brand Scaled Meta Ads From $10K to $500K/mo (Full Funnel Breakdown)',
      channelName: 'Ecommerce Playbook',
      durationSec: 1240,
      snippet: 'Deep dive into ROAS, UGC creatives, and landing page conversion rate optimization.',
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(goodD2C.allowed, true);
  assert.ok(goodD2C.score >= 70, `Expected high score, got ${goodD2C.score}`);

  const goodSales = scoreVideoAgainstProfile(
    {
      videoId: 'v2',
      title: 'B2B Cold Calling Discovery Framework: Handling Price Objections',
      channelName: 'SaaS Sales Pro',
      durationSec: 900,
      snippet: 'Learn outbound sales closing techniques.',
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(goodSales.allowed, true);
  assert.ok(goodSales.score >= 60, `Expected solid sales score, got ${goodSales.score}`);

  const pinnedVideo = scoreVideoAgainstProfile(
    {
      videoId: 'v3',
      title: 'Why Most People Never Reach Their Potential',
      channelName: 'Alex Hormozi',
      channelUrl: 'https://www.youtube.com/@AlexHormozi',
      durationSec: 1100,
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(pinnedVideo.allowed, true);
  assert.equal(pinnedVideo.isPinnedChannel, true);

  const offTopicGaming = scoreVideoAgainstProfile(
    {
      videoId: 'v4',
      title: '100 Days Surviving in Hardcore Minecraft With Friends',
      channelName: 'BlockyGamer',
      durationSec: 1800,
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(offTopicGaming.allowed, false);

  const offTopicRandom = scoreVideoAgainstProfile(
    {
      videoId: 'v5',
      title: 'Street Food Tour in Tokyo - Best Ramen Spots 2026',
      channelName: 'Foodie Travels',
      durationSec: 1100,
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(offTopicRandom.allowed, false);

  const blockedShort = scoreVideoAgainstProfile(
    {
      videoId: 'v6',
      title: 'Best Sales Tip in 30 Seconds',
      channelName: 'QuickClips',
      durationSec: 32,
      isShort: true
    },
    profile,
    vocab
  );
  assert.equal(blockedShort.allowed, false);

  const blockedCh = scoreVideoAgainstProfile(
    {
      videoId: 'v7',
      title: 'D2C Brand Marketing Strategy Breakdown',
      channelName: 'DramaCentral',
      durationSec: 900,
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(blockedCh.allowed, false);
});

await test('buildSearchQueriesForProfile guarantees every topic gets a query (never drops topic #6+)', () => {
  const profile = PROFILE_TEMPLATES[0];
  const queries = buildSearchQueriesForProfile(profile);
  assert.ok(queries.length >= profile.topics.length && queries.length <= 12);
  for (const topic of profile.topics) {
    assert.ok(
      queries.some((q) => q.topic === topic),
      `Expected a query for topic "${topic}"`
    );
  }
  assert.ok(queries.some((q) => q.query.toLowerCase().includes('cold outreach')));
  assert.ok(queries.some((q) => q.query.toLowerCase().includes('dtc')));
  assert.ok(queries.every((q) => q.query.includes('-india -hindi -indian -wallah')));
});

await test('Vertex AI endpoint builder supports Express API Key, Global, Regional, and Model Garden OpenAI endpoints', () => {
  const express = buildVertexEndpoint({
    authMode: 'api_key',
    projectId: '',
    location: 'global',
    model: 'gemini-2.5-pro'
  });
  assert.equal(express.mode, 'gemini');
  assert.equal(
    express.url,
    'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent'
  );

  const globalProj = buildVertexEndpoint({
    authMode: 'service_account',
    projectId: 'my-proj',
    location: 'global',
    model: 'gemini-3-pro-preview'
  });
  assert.equal(globalProj.mode, 'gemini');
  assert.equal(
    globalProj.url,
    'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-3-pro-preview:generateContent'
  );

  const regional = buildVertexEndpoint({
    authMode: 'service_account',
    projectId: 'my-proj',
    location: 'us-central1',
    model: 'gemini-2.5-flash'
  });
  assert.equal(regional.mode, 'gemini');
  assert.equal(
    regional.url,
    'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent'
  );

  const partner = buildVertexEndpoint({
    authMode: 'service_account',
    projectId: 'my-proj',
    location: 'us-central1',
    model: 'meta/llama-3.3-70b-instruct-maas'
  });
  assert.equal(partner.mode, 'openai_compat');
  assert.equal(
    partner.url,
    'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/my-proj/locations/us-central1/endpoints/openapi/chat/completions'
  );
});

await test('Vertex AI Service Account RS256 JWT signer creates cryptographically valid Google OAuth2 assertions', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  const jwt = await createServiceAccountJwt(
    {
      client_email: 'focusfeed-test@my-proj.iam.gserviceaccount.com',
      private_key: privateKey,
      token_uri: 'https://oauth2.googleapis.com/token'
    },
    1700000000
  );

  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'RS256');
  assert.equal(claims.iss, 'focusfeed-test@my-proj.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/cloud-platform');
  assert.equal(claims.exp - claims.iat, 3600);

  const verified = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    publicKey,
    Buffer.from(parts[2], 'base64url')
  );
  assert.equal(verified, true);
});

await test('Indian, Hinglish, and Indic-script videos are strictly excluded when excludeIndianContent is enabled', () => {
  const profile = structuredClone(PROFILE_TEMPLATES[0]);
  const vocab = buildProfileVocabulary(profile);

  const cases = [
    {
      videoId: 'in1',
      title: 'How India’s Top D2C Brands Do Digital Marketing | 100 Crore Case Study',
      channelName: 'Ad & Biz Insider',
      durationSec: 1200,
      isShort: false
    },
    {
      videoId: 'in2',
      title: 'Digital Marketing Kaise Sikhe 2026 | Full Course in Hindi',
      channelName: 'WsCube Tech',
      durationSec: 1800,
      isShort: false
    },
    {
      videoId: 'in3',
      title: 'D2C Brand Shuru Karna Hai? Meta Ads Se 10 Lakh Sales',
      channelName: 'Ecom Growth',
      durationSec: 900,
      isShort: false
    },
    {
      videoId: 'in4',
      title: 'सेल्स और डिजिटल मार्केटिंग कैसे सीखें',
      channelName: 'Business Coach',
      durationSec: 900,
      isShort: false
    },
    {
      videoId: 'in5',
      title: 'How Zepto & Mamaearth Built ₹500Cr D2C Brands in Mumbai',
      channelName: 'Startup Stories',
      durationSec: 1100,
      isShort: false
    },
    {
      videoId: 'in6',
      title: 'Performance Marketing with AI in 2027 | Meta Ads for Beginners',
      channelName: 'Digital Marketing Wallah',
      durationSec: 3600,
      isShort: false
    },
    {
      videoId: 'haul1',
      title: 'NEXT & M&S AFTER CHRISTMAS SALES TODAY! Bank Holiday Monday Shop With Me',
      channelName: 'BigPrettyMe1',
      durationSec: 2446,
      isShort: false
    }
  ];

  for (const c of cases) {
    const res = scoreVideoAgainstProfile(c, profile, vocab);
    assert.equal(res.allowed, false, `Expected "${c.title}" to be blocked`);
  }

  // Ensure normal US/UK English D2C/Sales videos still pass cleanly
  const western = scoreVideoAgainstProfile(
    {
      videoId: 'us1',
      title: 'How Gymshark & Ridge Scaled DTC Meta Ads Past $100M/yr (Full Breakdown)',
      channelName: 'DTC Growth Lab',
      durationSec: 1320,
      snippet: 'Paid social creative testing, landing page CRO, and retention email flows.',
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(western.allowed, true);
  assert.ok(western.score >= 70);

  // Official YouTube channel country check (India / Indien blocked even on 100% English title!)
  assert.equal(isExcludedChannelCountry('India', profile), true);
  assert.equal(isExcludedChannelCountry('Indien', profile), true);
  assert.equal(isExcludedChannelCountry('United States', profile), false);
  assert.equal(isExcludedChannelCountry('United Kingdom', profile), false);

  const hiddenIndiaChannel = scoreVideoAgainstProfile(
    {
      videoId: 'in_country_1',
      title: 'How To Scale DTC Meta Ads Creative Testing in 2026',
      channelName: 'GrainLeap',
      channelCountry: 'India',
      durationSec: 1200,
      isShort: false
    },
    profile,
    vocab
  );
  assert.equal(hiddenIndiaChannel.allowed, false);
  assert.match(hiddenIndiaChannel.blockReason, /India/i);
});

await test('Live channel country check detects official YouTube /about country (India vs UK/US)', async () => {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Accept-Language': 'en-US,en;q=0.9'
  };
  const [inRes, ukRes] = await Promise.all([
    fetch('https://www.youtube.com/@GrainLeap/about?hl=en', { headers }),
    fetch('https://www.youtube.com/@MagnetMonster/about?hl=en', { headers })
  ]);
  const inCountry = extractChannelCountryFromHtml(await inRes.text());
  const ukCountry = extractChannelCountryFromHtml(await ukRes.text());
  assert.equal(inCountry, 'India');
  assert.equal(ukCountry, 'United Kingdom');
  assert.equal(isExcludedChannelCountry(inCountry, PROFILE_TEMPLATES[0]), true);
  assert.equal(isExcludedChannelCountry(ukCountry, PROFILE_TEMPLATES[0]), false);
});

// 4. Live YouTube smoke test (verifies both search videoRenderer & channel lockupViewModel)
await test('Live smoke test: parses real YouTube search & channel videos and scores against Sales/D2C profile', async () => {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  const [innerRes, channelRes] = await Promise.all([
    fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://www.youtube.com' },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20261201.00.00', hl: 'en', gl: 'US' } },
        query: 'DTC ecommerce brands digital marketing strategy -india -hindi -indian -wallah',
        params: 'EgQIBRAB'
      })
    }),
    fetch('https://www.youtube.com/@AlexHormozi/videos', { headers })
  ]);

  assert.equal(innerRes.status, 200);
  assert.equal(channelRes.status, 200);

  const searchVideos = extractVideosFromInitialData(await innerRes.json());
  const channelParsed = parseYouTubeHtml(await channelRes.text());

  assert.ok(searchVideos.length >= 8, `Expected >= 8 InnerTube search videos, got ${searchVideos.length}`);
  assert.ok(channelParsed.videos.length >= 8, `Expected >= 8 channel videos (lockupViewModel), got ${channelParsed.videos.length}`);

  const profile = PROFILE_TEMPLATES[0];
  const vocab = buildProfileVocabulary(profile);
  const approved = searchVideos.filter((v) => scoreVideoAgainstProfile(v, profile, vocab).allowed);
  assert.ok(approved.length >= 5, `Expected >= 5 approved Sales/D2C videos, got ${approved.length}`);
  console.log(`        -> Parsed ${searchVideos.length} InnerTube US videos (${approved.length} approved, ${searchVideos.length - approved.length} filtered), ${channelParsed.videos.length} channel videos (${channelParsed.channel?.name})`);
  console.log('        -> Sample approved titles:', approved.slice(0, 5).map((v) => `${v.title} [${v.channelName}]`));
});

console.log(`\nCompleted: ${passed} tests passed.\n`);
