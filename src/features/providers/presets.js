// Built-in provider presets (owner order 2026-12-28): one-tap endpoints for
// the free lanes we already hold. Keys are NEVER hardcoded here — the form
// prefills from the named environment variable when set, otherwise the user
// pastes the key in the wizard (stored only in private config, 0600).
export const PROVIDER_PRESETS = Object.freeze([
  { id: 'databricks', name: 'Databricks Qwen122', baseUrl: 'https://dbc-1b571ff9-b03a.cloud.databricks.com/serving-endpoints', model: 'databricks-qwen35-122b-a10b', models: ['databricks-qwen35-122b-a10b','databricks-llama-4-maverick','databricks-gpt-oss-120b','databricks-gpt-oss-20b','databricks-qwen3-next-80b-a3b-instruct','databricks-gemma-3-12b','databricks-meta-llama-3-3-70b-instruct'], envKey: 'DATABRICKS_TOKEN', note: 'Qwen3.5 122B · trial credit · also Maverick/GPT-OSS via /model' },
  { id: 'agnes', name: 'Agnes', baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-3.0-flash', envKey: 'AGNES_API_KEY', note: 'Free text lane' },
  { id: 'megaseek', name: 'MegaSeek', baseUrl: 'https://api.megaseek.dev/v1', model: 'deepseek-v4.1-flash', envKey: 'MEGASEEK_API_KEY', note: 'DeepSeek V4.1 Flash · /models may 403, chat works' },
  { id: 'dl-new', name: 'dl.new', baseUrl: 'https://api.dl.new/v1', model: 'deepseek/deepseek-v4.1-flash-1214', envKey: 'DL_NEW_API_KEY', note: 'Free 10M tokens/week' },
  { id: 'sensenova', name: 'SenseNova', baseUrl: 'https://token.sensenova.ai/v1', model: 'sensenova-6.9-flash', models: ['sensenova-6.9-flash','sensenova-6.8-flash','sensenova-6.8-flash-lite'], envKey: 'SENSENOVA_API_KEY', note: 'Bengali-capable Flash' },
  { id: 'cohere', name: 'Cohere', baseUrl: 'https://api.cohere.com/compatibility/v1', model: 'command-a-03-2025', envKey: 'COHERE_API_KEY', note: 'Trial 1,000 calls/month' },
  { id: 'vaaya', name: 'Vaaya', baseUrl: 'https://vaaya.ai/api/llm/v1', model: 'vaaya/free', envKey: 'VAAYA_API_KEY', note: 'Free 200k tokens/day' },
  { id: 'orcarouter', name: 'OrcaRouter', baseUrl: 'https://api.orcarouter.ai/v1', model: 'deepseek-v4.1-flash-1214-free', models: ['deepseek-v4.1-flash-1214-free','orcarouter/free','glm-5.3-flash-free'], envKey: 'ORCAROUTER_API_KEY', note: 'Free models · 200 req/day' },
  { id: 'malibu', name: 'Malibu', baseUrl: 'https://api.malibu.tech/v1', model: 'glm-5.3-flash-uncensored', envKey: 'MALIBU_API_KEY', note: 'Free 1M tokens/day · community queue' },
  { id: 'agentrouter', name: 'AgentRouter', baseUrl: 'https://agentrouter.org/v1', model: 'deepseek-v4.1-flash', envKey: 'AGENTROUTER_API_KEY', note: 'Balance lane · English input, Bengali reply' }
].map(p => Object.freeze(p)));
export function presetById(id) { return PROVIDER_PRESETS.find(p => p.id === id) || null; }

export function knownModelsFor(baseUrl='') {
  // Exact endpoint (or a sub-path of it) only. Prefix matching both ways
  // returned Databricks models for '' and AgentRouter models for 'https://a'.
  const b=String(baseUrl||'').trim().replace(/\/+$/,'');
  if(!b) return [];
  const hit=PROVIDER_PRESETS.find(p=>b===p.baseUrl||b.startsWith(p.baseUrl+'/'));
  if(!hit) return [];
  return [...new Set([hit.model, ...(hit.models||[])])];
}
