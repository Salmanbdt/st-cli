import { statSync, readFileSync } from 'node:fs';
export const MAX_MEDIA = 8 * 1024 * 1024;
export async function boundedBody(response, max = MAX_MEDIA) {
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel(); throw new Error('Media/response exceeds size limit'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
export function readMedia(path) {
  const st = statSync(path);
  if (!st.isFile() || st.size > MAX_MEDIA || st.size === 0) throw new Error('Media must be a nonempty file up to 8 MiB');
  return readFileSync(path);
}
export function imageData(buffer) {
  if (!buffer.length || buffer.length > MAX_MEDIA) throw new Error('Image exceeds 8 MiB limit or is empty');
  let mime;
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) mime = 'image/jpeg';
  else if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mime = 'image/png';
  else if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') mime = 'image/webp';
  else throw new Error('Use a JPEG, PNG or WebP image');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}
async function mediaRequest(config, path, body, { signal, fetchFn = fetch, json = false } = {}) {
  const timeout = AbortSignal.timeout(config.apiTimeoutMs);
  const response = await fetchFn(`${config.baseUrl}${path}`, {
    method: 'POST', redirect: 'error',
    headers: { ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(body) : body,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok) throw new Error(`Media provider HTTP ${response.status}; check audio model/endpoint support`);
  return boundedBody(response);
}
const AUDIO_TYPES = { ogg: 'audio/ogg', oga: 'audio/ogg', mp3: 'audio/mpeg', mp4: 'audio/mp4', m4a: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm', flac: 'audio/flac' };
function audioType(filename) {
  const ext = filename.toLowerCase().split('.').at(-1);
  if (!AUDIO_TYPES[ext]) throw new Error('Supported audio extensions: ogg, oga, mp3, mp4, m4a, wav, webm, flac');
  return { ext, type: AUDIO_TYPES[ext] };
}
async function deepgramRequest(config, url, body, contentType, { signal, fetchFn = fetch } = {}) {
  const timeout = AbortSignal.timeout(Math.max(config.apiTimeoutMs || 90000, 60000));
  const response = await fetchFn(url, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Token ${config.media.deepgramApiKey}`, 'Content-Type': contentType },
    body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok) throw new Error(`Deepgram HTTP ${response.status}; check DEEPGRAM_API_KEY and model`);
  return boundedBody(response);
}
// Voice layer: Deepgram by default (Nova-3 Bengali STT), independent of the
// chat model, so Telegram voice input works even when the agent model has
// no audio support. Falls back to an OpenAI-compatible transcription model
// only when media.provider is "openai".
export async function transcribe(config, buffer, filename = 'voice.ogg', options = {}) {
  if (!buffer.length || buffer.length > MAX_MEDIA) throw new Error('Audio must be nonempty and up to 8 MiB');
  const { ext, type } = audioType(filename);
  if (config.media.provider !== 'openai') {
    if (!config.media.deepgramApiKey) throw new Error('Voice input needs DEEPGRAM_API_KEY in the .env beside config.json (Deepgram Nova-3 Bengali STT)');
    const params = new URLSearchParams({ model: config.media.sttModel || 'nova-3', smart_format: 'true', punctuate: 'true' });
    if (config.media.sttLanguage) params.set('language', config.media.sttLanguage);
    const data = JSON.parse((await deepgramRequest(config, `https://api.deepgram.com/v1/listen?${params}`, buffer, type, options)).toString('utf8'));
    const text = data?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    if (typeof text !== 'string' || !text.trim()) throw new Error('Deepgram returned an empty transcription');
    return text.trim();
  }
  if (!config.media.transcriptionModel) throw new Error('Set media.transcriptionModel to enable recorded voice input');
  const form = new FormData();
  form.append('model', config.media.transcriptionModel);
  form.append('file', new Blob([buffer], { type }), `voice.${ext}`);
  const data = JSON.parse((await mediaRequest(config, '/audio/transcriptions', form, options)).toString('utf8'));
  if (typeof data.text !== 'string' || !data.text.trim()) throw new Error('Invalid or empty transcription');
  return data.text;
}
// TTS: Deepgram Flux Bengali voices (flux-afsana-bn default) via /v2/speak.
// Markdown/code is stripped before speaking; long replies are capped.
export function speakableText(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' কোড ব্লক ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/https?:\/\/\S+/g, 'লিংক')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1800);
}
export async function synthesize(config, text, options = {}) {
  const spoken = speakableText(text);
  if (!spoken) throw new Error('Nothing speakable in the reply');
  if (config.media.provider !== 'openai') {
    if (!config.media.deepgramApiKey) throw new Error('Voice replies need DEEPGRAM_API_KEY in the .env beside config.json (Deepgram Flux Bengali TTS)');
    const model = config.media.ttsModel || 'flux-afsana-bn';
    return deepgramRequest(config, `https://api.deepgram.com/v2/speak?model=${encodeURIComponent(model)}`,
      JSON.stringify({ text: spoken }), 'application/json', options);
  }
  if (!config.media.ttsModel) throw new Error('Set media.ttsModel to enable spoken replies');
  return mediaRequest(config, '/audio/speech', {
    model: config.media.ttsModel, voice: config.media.ttsVoice,
    input: spoken, response_format: 'mp3'
  }, { ...options, json: true });
}
