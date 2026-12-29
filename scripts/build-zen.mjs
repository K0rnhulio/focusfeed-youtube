/**
 * Builds the Zen Browser / Firefox (Gecko MV3) unpacked extension in `dist/zen/`
 * and packages a clean forward-slash `.xpi` archive at `dist/focusfeed-zen.xpi`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const zenDir = path.join(distDir, 'zen');
const xpiPath = path.join(distDir, 'focusfeed-zen.xpi');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 1. Reset dist/zen
fs.rmSync(zenDir, { recursive: true, force: true });
fs.mkdirSync(zenDir, { recursive: true });

// 2. Copy shared assets & source
copyDir(path.join(rootDir, 'icons'), path.join(zenDir, 'icons'));
copyDir(path.join(rootDir, 'src'), path.join(zenDir, 'src'));

// 3. Generate classic-script global wrappers for relevance.js & youtube-parser.js
//    (avoids Gecko content-script dynamic ESM import issues)
const relevanceSrc = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'relevance.js'), 'utf8');
const strippedRelevance = relevanceSrc.replace(/^export\s+(?=(?:function|const|let|var)\s)/gm, '');
const relevanceGlobal = `// Auto-generated from src/shared/relevance.js for Zen Browser / Firefox content script compatibility\n(function () {\n${strippedRelevance}\n\nglobalThis.__FOCUSFEED_RELEVANCE__ = {\n  normalizeText,\n  tokenize,\n  normalizeChannelRef,\n  isChannelMatch,\n  isIndianOrHinglishVideo,\n  hasNonLatinScript,\n  isExcludedChannelCountry,\n  buildProfileVocabulary,\n  scoreVideoAgainstProfile,\n  buildSearchQueriesForProfile\n};\n})();\n`;

fs.writeFileSync(path.join(zenDir, 'src', 'shared', 'relevance-global.js'), relevanceGlobal, 'utf8');

const parserSrc = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'youtube-parser.js'), 'utf8');
const strippedParser = parserSrc.replace(/^export\s+(?=(?:function|const|let|var)\s)/gm, '');
const parserGlobal = `// Auto-generated from src/shared/youtube-parser.js for Zen Browser / Firefox content script compatibility\n(function () {\n${strippedParser}\n\nglobalThis.__FOCUSFEED_PARSER__ = {\n  extractYtInitialData,\n  parseDurationToSeconds,\n  parseAgeInDays,\n  parseViewCount,\n  extractVideosFromInitialData,\n  parseYouTubeHtml,\n  extractChannelCountryFromHtml\n};\n})();\n`;

fs.writeFileSync(path.join(zenDir, 'src', 'shared', 'youtube-parser-global.js'), parserGlobal, 'utf8');

// 4. Write Zen Browser / Firefox Gecko MV3 manifest.json
const chromeManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
const zenManifest = {
  manifest_version: 3,
  name: chromeManifest.name,
  version: chromeManifest.version,
  description: chromeManifest.description,
  icons: chromeManifest.icons,
  browser_specific_settings: {
    gecko: {
      id: 'focusfeed@youtubefeedupdater.local',
      strict_min_version: '128.0',
      data_collection_permissions: {
        required: ['none']
      }
    }
  },
  permissions: chromeManifest.permissions,
  host_permissions: chromeManifest.host_permissions,
  background: {
    scripts: ['src/background/service-worker.js'],
    type: 'module'
  },
  action: chromeManifest.action,
  options_ui: {
    page: chromeManifest.options_page,
    open_in_tab: true
  },
  content_scripts: [
    {
      matches: ['https://www.youtube.com/*'],
      js: [
        'src/shared/youtube-parser-global.js',
        'src/shared/relevance-global.js',
        'src/content/content.js'
      ],
      css: ['src/content/content.css'],
      run_at: 'document_start'
    }
  ],
  web_accessible_resources: chromeManifest.web_accessible_resources
};

fs.writeFileSync(
  path.join(zenDir, 'manifest.json'),
  JSON.stringify(zenManifest, null, 2) + '\n',
  'utf8'
);

// 5. Package .xpi using Python zipfile (guarantees POSIX forward-slash paths required by Firefox/Zen)
const pyCode = `
import os, sys, zipfile
src_dir, out_xpi = sys.argv[1], sys.argv[2]
if os.path.exists(out_xpi):
    os.remove(out_xpi)
with zipfile.ZipFile(out_xpi, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for root, _, files in os.walk(src_dir):
        for fname in sorted(files):
            full = os.path.join(root, fname)
            rel = os.path.relpath(full, src_dir).replace('\\\\', '/')
            zf.write(full, rel)
print(f'Packaged {out_xpi}')
`;

execFileSync('python', ['-c', pyCode, zenDir, xpiPath], { stdio: 'inherit' });
console.log(`Built Zen Browser unpacked extension at: ${zenDir}`);
