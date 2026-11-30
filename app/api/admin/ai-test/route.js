import { envOk, getAdmin } from '../../../../lib/server';
import { claude, provider, llmReady, probe, chainFor, maxAttempts } from '../../../../lib/anthropic';

export const maxDuration = 60;

// Sends a tiny request to each AI model and reports the provider's real answer. Costs a fraction of a cent.
export async function POST(req) {
  if (!envOk()) return Response.json({ error: 'Server keys are missing.' }, { status: 500 });
  if (!(await getAdmin(req))) return Response.json({ error: 'Not allowed.' }, { status: 403 });
  const out = { provider: provider(), key_present: llmReady(), key_info: null, tests: [] };
  if (!out.key_present) return Response.json(out);

  if (out.provider === 'openrouter') {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` }, signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      const d = j.data || {};
      out.key_info = r.ok ? { limit: d.limit, usage: d.usage, limit_remaining: d.limit_remaining, is_free_tier: d.is_free_tier } : { error: j.error?.message || `HTTP ${r.status}` };
      try { // account balance (may not be available for every key type)
        const c = await fetch('https://openrouter.ai/api/v1/credits', { headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` }, signal: AbortSignal.timeout(10000) });
        const cj = await c.json();
        if (c.ok && cj.data) out.key_info = { ...out.key_info, total_credits: cj.data.total_credits, total_usage: cj.data.total_usage, balance: Number(cj.data.total_credits) - Number(cj.data.total_usage) };
      } catch {}
    } catch (e) { out.key_info = { error: String(e.message).slice(0, 120) }; }
  }
  if (out.provider === 'openrouter') {
    out.max_attempts = maxAttempts();
    out.chain = [...new Set([...chainFor('claude-sonnet-5-5'), ...chainFor('claude-haiku-5-5')])];
    for (const m of out.chain) { // ask every model in the switching list directly
      const t0 = Date.now();
      try { await probe(m, 10, 15000); out.tests.push({ model: m, max: 10, ok: true, ms: Date.now() - t0 }); }
      catch (e) { out.tests.push({ model: m, max: 10, ok: false, ms: Date.now() - t0, error: String(e.message).slice(0, 300) }); }
    }
    const t0 = Date.now(); // then a realistic long request, with automatic switching
    try {
      const j = await claude({ model: 'claude-sonnet-5-5', system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], max_tokens: 3000, timeoutMs: 30000 });
      out.tests.push({ model: `AUTOMATIC SWITCHING (answered by ${j.model})`, max: 3000, ok: true, ms: Date.now() - t0 });
    } catch (e) { out.tests.push({ model: 'AUTOMATIC SWITCHING', max: 3000, ok: false, ms: Date.now() - t0, error: String(e.raw || e.message).slice(0, 400) }); }
    return Response.json(out);
  }
  // The last test asks for a long answer, like a real strategy. Providers reserve the worst-case cost first, so a low balance fails here.
  for (const [model, max] of [['claude-haiku-5-5', 10], ['claude-sonnet-5-5', 10], ['claude-sonnet-5-5', 3000]]) {
    const t0 = Date.now();
    try {
      const j = await claude({ model, system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], max_tokens: max, timeoutMs: 20000 });
      out.tests.push({ model, max, ok: true, ms: Date.now() - t0, reply: j.content.filter((b) => b.type === 'text').map((b) => b.text).join('').slice(0, 40) });
    } catch (e) { out.tests.push({ model, max, ok: false, ms: Date.now() - t0, error: String(e.raw || e.message).slice(0, 300) }); }
  }
  return Response.json(out);
}
