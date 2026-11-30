// Server-only: one helper for Claude, through Anthropic directly OR through OpenRouter.
// Switch with LLM_PROVIDER=anthropic|openrouter (default: anthropic if ANTHROPIC_API_KEY is set, else openrouter).
// Always returns Anthropic-style blocks: { content: [{type:'text',text}, {type:'tool_use',name,input}] }.
//
// On OpenRouter the app switches models automatically: if a model fails (no credit, busy, down, timeout, empty or
// unusable answer) it tries the next one, up to LLM_MAX_ATTEMPTS models, before it gives up with a clear message.
import { admin } from './server';

const OR_MODELS = { 'claude-haiku-5-5': 'anthropic/claude-haiku-5.5', 'claude-sonnet-5-5': 'anthropic/claude-sonnet-5.5' };
// Backup models used after the Claude models (change them with LLM_FALLBACKS="id1,id2,id3" in your environment)
const EXTRAS_DEFAULT = ['google/gemini-3.6-flash', 'openai/gpt-5.4-mini', 'google/gemini-3.1-flash-lite'];

export const provider = () => {
  const p = (process.env.LLM_PROVIDER || '').toLowerCase();
  if (p === 'openrouter' || p === 'anthropic') return p;
  return process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'openrouter';
};
export const llmReady = () =>
  provider() === 'anthropic' ? !!process.env.ANTHROPIC_API_KEY : !!process.env.OPENROUTER_API_KEY;

const extras = () => (process.env.LLM_FALLBACKS ? process.env.LLM_FALLBACKS.split(',').map((s) => s.trim()).filter(Boolean) : EXTRAS_DEFAULT);
export const maxAttempts = () => Math.min(8, Math.max(1, parseInt(process.env.LLM_MAX_ATTEMPTS) || 4));

// The ordered list of models to try for a request
export function chainFor(model) {
  const primary = OR_MODELS[model] || model;
  const haiku = OR_MODELS['claude-haiku-5-5'];
  const sonnet = OR_MODELS['claude-sonnet-5-5'];
  const list = /haiku/.test(primary) ? [primary, ...extras(), sonnet] : [primary, haiku, ...extras()];
  return [...new Set(list)];
}

const CREDIT_RE = /credit balance|insufficient credits|exceeds your available credits|maximum cost exceeds|payment required|add credits|insufficient funds/i;
const isCredit = (status, msg) => status === 402 || CREDIT_RE.test(String(msg || ''));
const kindOf = (f) => {
  const m = String(f?.message || '');
  if (isCredit(f?.status, m)) return 'the AI account is out of credit';
  if (f?.status === 429 || /rate.?limit|too many requests/i.test(m)) return 'the AI service is busy';
  if (/timeout|timed out|aborted/i.test(m)) return 'the request timed out';
  if (f?.status >= 500 || /overloaded|unavailable|no endpoints|not found|provider returned error/i.test(m) || f?.status === 404) return 'a model was unavailable';
  return 'a model returned an unusable answer';
};

async function putSetting(key, value) { try { await admin.from('app_settings').upsert({ key, value }); } catch {} }
async function recordEvent(ev) {
  try {
    const { data } = await admin.from('app_settings').select('value').eq('key', 'ai_events').maybeSingle();
    const list = Array.isArray(data?.value) ? data.value : [];
    await putSetting('ai_events', [{ at: new Date().toISOString(), ...ev }, ...list].slice(0, 20)); // admin sees the last 20 switches
  } catch {}
}

// Anthropic direct: friendly message for users, real message for the admin
async function providerError(status, message, prov) {
  const msg = String(message || 'request failed');
  if (isCredit(status, msg)) {
    await putSetting('provider_alert', { at: new Date().toISOString(), provider: prov, message: msg.slice(0, 300) });
    const e = new Error('the AI service is temporarily unavailable');
    e.code = 'PROVIDER_CREDITS';
    e.raw = msg;
    return e;
  }
  return new Error(msg);
}

// One OpenRouter request to one specific model
async function orOnce({ orModel, system, messages, max_tokens, tools, web, timeoutMs }) {
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json', 'X-Title': 'Pllulai Studio' },
    body: JSON.stringify({
      model: orModel, max_tokens,
      messages: [{ role: 'system', content: system }, ...messages],
      ...(web ? { plugins: [{ id: 'web', max_results: 6 }] } : {}),
      ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.choices) { const e = new Error(j.error?.message || `OpenRouter error (${r.status})`); e.status = r.status; throw e; }
  const msg = j.choices[0].message || {};
  const content = [];
  if (msg.content) content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : msg.content.map((c) => c.text || '').join('') });
  for (const tc of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function.arguments || '{}'); } catch {}
    content.push({ type: 'tool_use', name: tc.function.name, input });
  }
  if (!content.some((b) => (b.type === 'text' && b.text.trim()) || b.type === 'tool_use')) { const e = new Error('empty answer'); e.status = 200; throw e; }
  const sources = (msg.annotations || []).filter((a) => a.type === 'url_citation').map((a) => ({ title: a.url_citation?.title, url: a.url_citation?.url }));
  return { content, stop: j.choices[0].finish_reason, sources };
}

// Used by the admin "Test the AI connection" button: asks one model directly, with no switching
export const probe = (orModel, max_tokens = 10, timeoutMs = 15000) =>
  orOnce({ orModel, system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], max_tokens, timeoutMs });

export async function claude({ model, system, messages, max_tokens = 1000, tools, web = false, timeoutMs = 55000, validate }) {
  if (provider() === 'anthropic') {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens, system, messages, ...(web ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }] } : tools ? { tools } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json();
    if (!r.ok) throw await providerError(r.status, j.error?.message || 'Claude request failed', 'anthropic');
    j.sources = (j.content || []).filter((b) => b.type === 'web_search_tool_result' && Array.isArray(b.content)).flatMap((b) => b.content.map((c) => ({ title: c.title, url: c.url })));
    if (validate) validate(j);
    return j;
  }

  // OpenRouter with automatic model switching. timeoutMs is the total time for all attempts.
  const candidates = chainFor(model);
  const tries = Math.min(maxAttempts(), candidates.length);
  const t0 = Date.now();
  const failures = [];
  for (let i = 0; i < tries; i++) {
    const remaining = timeoutMs - (Date.now() - t0);
    if (remaining < 4000) break;
    const t = Math.floor(Math.min(remaining, Math.max(8000, remaining * 0.6))); // the first model gets most of the time; fast failures roll the time over
    try {
      const out = await orOnce({ orModel: candidates[i], system, messages, max_tokens, tools, web, timeoutMs: t });
      if (validate) validate(out);
      out.model = candidates[i];
      if (failures.length) await recordEvent({ used: candidates[i], failures });
      return out;
    } catch (e) {
      failures.push({ model: candidates[i], status: e.status, message: String(e.message).slice(0, 200) });
    }
  }
  await recordEvent({ used: null, failures });
  const credit = failures.find((f) => isCredit(f.status, f.message));
  if (credit) await putSetting('provider_alert', { at: new Date().toISOString(), provider: 'openrouter', message: credit.message });
  const err = new Error(`${failures.length} AI model${failures.length === 1 ? '' : 's'} tried, none worked (${kindOf(credit || failures[failures.length - 1])}). Please try again in a minute`);
  err.raw = failures.map((f) => `${f.model}: ${f.message}`).join(' | ');
  throw err;
}

function parseJSON(text) {
  const t = text.replace(/```json|```/g, '');
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('No JSON in the answer');
  try { return JSON.parse(m[0]); }
  catch { return JSON.parse(m[0].replace(/,\s*([}\]])/g, '$1')); } // remove trailing commas
}

// Asks for JSON only. On OpenRouter an unusable answer also moves on to the next model.
// On Anthropic it tries the strong model first, then a faster one. Total time stays under 55s.
const CHAIN = [['claude-sonnet-5-5', 36000], ['claude-haiku-5-5', 17000]];
export async function claudeJSON({ system, user, max_tokens, chain = CHAIN }) {
  const read = (j) => {
    const stop = j.stop_reason || j.stop;
    if (stop === 'max_tokens' || stop === 'length') throw new Error('the answer was cut off');
    return parseJSON(j.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  };
  const messages = [{ role: 'user', content: user }];
  if (provider() === 'openrouter') {
    let parsed;
    await claude({ model: chain[0][0], system, max_tokens, messages, timeoutMs: Math.min(54000, chain.reduce((a, c) => a + c[1], 0)), validate: (j) => { parsed = read(j); } });
    return parsed;
  }
  let lastErr;
  for (const [model, timeoutMs] of chain) {
    try { return read(await claude({ model, system, max_tokens, timeoutMs, messages })); }
    catch (e) { lastErr = e; console.error(`claudeJSON with ${model} failed:`, e.message); }
  }
  throw lastErr;
}
