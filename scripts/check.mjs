import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const failures = [];

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.name === '.git' || entry.name === 'node_modules') return [];
    return entry.isDirectory() ? walk(path) : [path];
  });
}

for (const file of walk(root).filter((path) => extname(path) === '.js')) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) failures.push(`${relative(root, file)}: ${result.stderr.trim()}`);
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
} catch (error) {
  failures.push(`manifest.json: ${error.message}`);
}

if (manifest) {
  if (manifest.manifest_version !== 3) failures.push('manifest.json must use Manifest V3.');
  if (manifest.host_permissions?.includes('<all_urls>')) failures.push('manifest.json must not request <all_urls>.');
  const contentMatches = manifest.content_scripts?.flatMap((script) => script.matches || []) || [];
  if (contentMatches.includes('<all_urls>')) failures.push('Content scripts must be scoped to supported sites.');
}

const serviceWorker = readFileSync(join(root, 'background/service-worker.js'), 'utf8');
const sidePanel = readFileSync(join(root, 'sidepanel/sidepanel.js'), 'utf8');
const providerManager = readFileSync(join(root, 'modules/provider-manager.js'), 'utf8');
const whisperWorker = readFileSync(join(root, 'offscreen/whisper-worker.js'), 'utf8');
const speechClient = readFileSync(join(root, 'modules/speech-s3-client.js'), 'utf8');
const offscreen = readFileSync(join(root, 'offscreen/offscreen.js'), 'utf8');
if (/chrome\.tabs\.query\(\{\}/.test(serviceWorker)) failures.push('Service worker must not broadcast to every tab.');
if (!serviceWorker.includes('chrome.tabCapture.getMediaStreamId')) failures.push('Service worker must create the stream ID for offscreen consumption.');
if (sidePanel.includes('innerHTML')) failures.push('Side panel must render untrusted text with DOM text nodes.');
if (!providerManager.includes("'aiProvider'")) failures.push('Provider manager must honor aiProvider.');
if (/MOCK_SPEECHES|TRANSCRIPT_RESULT/.test(whisperWorker)) failures.push('Whisper placeholder must not fabricate transcripts.');
if (!offscreen.includes('new MediaRecorder') || offscreen.includes('float32ToPcm16')) {
  failures.push('Speech S3 must send MediaRecorder Opus chunks, not raw PCM.');
}

function checkElementIds(scriptPath, htmlPath) {
  const script = readFileSync(join(root, scriptPath), 'utf8');
  const html = readFileSync(join(root, htmlPath), 'utf8');
  const ids = [...script.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]);
  for (const id of ids) {
    if (!new RegExp(`id=["']${id}["']`).test(html)) failures.push(`${scriptPath} expects missing #${id} in ${htmlPath}.`);
  }
}

checkElementIds('popup/popup.js', 'popup/popup.html');
checkElementIds('sidepanel/sidepanel.js', 'sidepanel/sidepanel.html');

// Unit-check provider priority with mocked Chrome/provider APIs.
const calls = [];
let providerConfig = {
  aiProvider: 'openai',
  apiKey: 'gemini-key',
  openaiApiKey: 'openai-key',
  openrouterApiKey: 'openrouter-key'
};
const providerContext = {
  console: { log() {}, warn() {}, error() {} },
  chrome: { storage: { local: { get: async () => providerConfig } } },
  GeminiCDP: { loadSession: async () => {}, hasSession: () => false, chat: async () => { calls.push('gemini_cdp'); return { success: true, response: 'cdp' }; } },
  GeminiClient: { translate: async () => { calls.push('gemini'); return 'gemini'; } },
  OpenAIProvider: { translate: async () => { calls.push('openai'); return 'openai'; } },
  OpenRouterProvider: { translate: async () => { calls.push('openrouter'); return 'openrouter'; } }
};
runInNewContext(providerManager, providerContext);
const selectedResult = await providerContext.GeminiManager.translate('xin chào', 'Vietnamese', 'English');
if (selectedResult !== 'openai' || calls.join(',') !== 'openai') {
  failures.push(`Selected provider priority failed: result=${selectedResult}, calls=${calls.join(',')}`);
}

// Unit-check the Speech S3 audio envelope: field 293101 → field 1 → Opus bytes.
const speechContext = { console: { log() {}, warn() {}, error() {} }, btoa, atob, TextEncoder, TextDecoder, Uint8Array, DataView };
runInNewContext(speechClient, speechContext);
const speechClientInstance = new speechContext.SpeechS3Client('AIza' + 'a'.repeat(35));
const testAudio = new Uint8Array([1, 2, 3, 4]);
const envelope = speechClientInstance._wrapAudioInProto(testAudio);
let offset = 0;
const readVarint = () => {
  let value = 0;
  let shift = 0;
  while (offset < envelope.length) {
    const byte = envelope[offset++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return value >>> 0;
    shift += 7;
  }
  throw new Error('truncated varint');
};
try {
  const outerTag = readVarint();
  const outerLength = readVarint();
  const innerStart = offset;
  const innerTag = readVarint();
  const audioLength = readVarint();
  const audioPayload = envelope.slice(offset, offset + audioLength);
  if ((outerTag >>> 3) !== 293101 || (outerTag & 7) !== 2 || outerLength !== envelope.length - innerStart ||
      (innerTag >>> 3) !== 1 || (innerTag & 7) !== 2 || audioLength !== testAudio.length ||
      !audioPayload.every((value, index) => value === testAudio[index])) {
    failures.push('Speech S3 audio envelope does not match the required protobuf shape.');
  }
} catch (error) {
  failures.push(`Speech S3 audio envelope test failed: ${error.message}`);
}

const encodeVarint = (input) => {
  let value = input >>> 0;
  const result = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value) byte |= 0x80;
    result.push(byte);
  } while (value);
  return new Uint8Array(result);
};
const concat = (...parts) => {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let position = 0;
  for (const part of parts) { result.set(part, position); position += part.length; }
  return result;
};
const bytesField = (field, value) => concat(encodeVarint((field << 3) | 2), encodeVarint(value.length), value);
const varintField = (field, value) => concat(encodeVarint(field << 3), encodeVarint(value));
try {
  const segment = bytesField(1, new TextEncoder().encode('hello transcript'));
  const alternative = bytesField(1, segment);
  const result = concat(varintField(1, 1), bytesField(4, alternative));
  const container = bytesField(1, result);
  const response = bytesField(1253625, container);
  const decoded = speechClientInstance._decodeStreamingResponse(response);
  if (decoded.length !== 1 || decoded[0].text !== 'hello transcript' || !decoded[0].isFinal) {
    failures.push('Speech S3 response parser does not decode a valid final transcript.');
  }
} catch (error) {
  failures.push(`Speech S3 response parser test failed: ${error.message}`);
}

for (const required of [
  'background/service-worker.js',
  'content/speech-key-bridge.js',
  'offscreen/offscreen.html',
  'sidepanel/sidepanel.html'
]) {
  if (!existsSync(join(root, required))) failures.push(`Missing required file: ${required}`);
}

if (failures.length) {
  console.error(failures.join('\n\n'));
  process.exit(1);
}

console.log('All JavaScript files parse and extension invariants pass.');
