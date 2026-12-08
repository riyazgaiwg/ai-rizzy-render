import { createPublicKey, verify, randomBytes } from 'node:crypto';
// AI Rizzy backend. Routes: /api/me, /api/login, /api/logout, /api/ask, /api/redeem (submit UTR), /api/admin
const HOUR = 36e5, DAY = 864e5;
const PLAN = { free: 5, pro: 10, price: 10, days: 30 };
const MODELS = {
  gemini: { label: 'Gemini', key: 'GEMINI_API_KEY', env: 'GEMINI_MODEL', def: 'gemini-4-hydrogen', fb: 'gemini-3.5-flash-lite' },
  meta: { label: 'Groq GPT-OSS', key: 'GROQ_API_KEY', env: 'GROQ_MODEL', def: 'openai/gpt-oss-120b', fb: 'openai/gpt-oss-20b' },
};
// Gemini slot can also be served by a free OpenRouter key (Gemma 4) if Google blocks the server location
const has = (env, id) => !!(env[MODELS[id].key] || (id === 'gemini' && env.OPENROUTER_API_KEY));
const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = a => (Array.isArray(a) ? a : [])
  .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
  .slice(-8).map(m => ({ role: m.role, content: m.content.slice(0, 8000) }));

async function raw(id, name, key, msgs) {
  let r, j;
  if (id === 'gemini') {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: { maxOutputTokens: 4096, ...(name.startsWith('gemini-4') ? { thinkingConfig: { thinkingLevel: 'low' } } : {}) } }),
      signal: AbortSignal.timeout(28000),
    });
  } else if (id === 'or') {
    r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: name, messages: msgs, max_tokens: 3000 }), signal: AbortSignal.timeout(28000),
    });
  } else {
    r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: name, messages: msgs, max_tokens: 3000, ...(name.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}) }), signal: AbortSignal.timeout(28000),
    });
  }
  try { j = await r.json(); } catch { j = {}; }
  if (!r.ok) { const e = new Error(j.error?.message || 'HTTP ' + r.status); e.status = r.status; throw e; }
  let t;
  if (id === 'gemini') {
    if (j.promptFeedback?.blockReason) return "I can't help with that one. Please try rephrasing your question.";
    t = (j.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
  } else t = (j.choices?.[0]?.message?.content || '').trim();
  if (!t) { const e = new Error('empty reply'); e.status = 502; throw e; }
  return t;
}

// Tries the main model, retries once if busy, then falls back to a backup model
async function callModel(id, msgs, env) {
  const m = MODELS[id], key = env[m.key];
  let last = new Error('not configured'), first = null;
  if (key) {
    const names = [...new Set([env[m.env] || m.def, m.fb])];
    outer: for (const name of names) {
      for (let a = 0; a < 2; a++) {
        try { return await raw(id, name, key, msgs); }
        catch (e) {
          last = e; first = first || e; console.error(id, name, e.status, e.message);
          if (e.status === 401) break outer;
          const retry = !e.status || e.status === 429 || e.status >= 500;
          if (retry && a === 0) { await sleep(800); continue; }
          break;
        }
      }
    }
  }
  if (id === 'gemini' && env.OPENROUTER_API_KEY) {
    try { return await raw('or', env.OPENROUTER_MODEL || 'google/gemma-4-31b-it:free', env.OPENROUTER_API_KEY, msgs); }
    catch (e) { last = e; first = first || e; console.error('openrouter', e.status, e.message); }
  }
  throw first || last;
}

function friendly(label, e) {
  const m = String(e?.message || '').toLowerCase();
  if (m.includes('location')) return `${label} is blocked from this server's location. The site owner needs to move the server region or add the OpenRouter backup key.`;
  if (e?.status === 429) return `${label} has reached its free limit for now. Please try again in a few minutes.`;
  if (e?.status === 401 || m.includes('api key')) return `${label} is not set up correctly (API key problem). The site owner needs to check the key.`;
  if (e?.status === 404) return `${label} model is no longer available. The site owner needs to update the model name.`;
  return `${label} is busy right now. Please try again in a moment.`;
}


// ---------- Google sign-in (ID token checked against Google's public keys) ----------
let jwks = { keys: [], at: 0 };
async function getKeys(force) {
  if (!force && jwks.keys.length && Date.now() - jwks.at < HOUR) return jwks.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs', { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  jwks = { keys: j.keys || [], at: Date.now() };
  return jwks.keys;
}
async function verifyGoogle(token, clientId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('bad token');
  const [h, p, sig] = parts;
  const head = JSON.parse(Buffer.from(h, 'base64url').toString());
  const pay = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (head.alg !== 'RS256') throw new Error('bad alg');
  let jwk = (await getKeys()).find(k => k.kid === head.kid);
  if (!jwk) jwk = (await getKeys(true)).find(k => k.kid === head.kid);
  if (!jwk) throw new Error('unknown key');
  const ok = verify('RSA-SHA256', Buffer.from(h + '.' + p), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('bad signature');
  const verified = pay.email_verified === true || pay.email_verified === 'true';
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(pay.iss) || pay.aud !== clientId || !(pay.exp * 1000 > Date.now()) || !verified || !pay.sub) throw new Error('invalid token');
  return pay;
}
async function getUser(request, env) {
  const t = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)rz_s=([0-9a-f]{64})/)?.[1];
  if (!t) return null;
  const u = await env.RL.get('s:' + t, 'json');
  return u ? { ...u, token: t } : null;
}
const COOKIE = 'Path=/; HttpOnly; Secure; SameSite=Lax';

// ---------- plans, limits, payments ----------
async function status(env, uid) {
  const now = Date.now();
  let plan = 'free', exp = 0, payment = null;
  const s = await env.RL.get('sub:' + uid, 'json');
  if (s) { const r = await env.RL.get('utr:' + s.utr, 'json'); if (r && r.sub === uid && r.status === 'active' && r.exp > now) { plan = 'pro'; exp = r.exp; } }
  const p = await env.RL.get('pend:' + uid, 'json');
  if (p) { const r = await env.RL.get('utr:' + p.utr, 'json'); if (r && (r.status === 'pending' || r.status === 'rejected')) payment = r.status; }
  let u = await env.RL.get('u:' + uid, 'json');
  if (!u || now - u.s >= HOUR) u = { c: 0, s: now };
  return { plan, exp, payment, u, limit: plan === 'pro' ? PLAN.pro : PLAN.free };
}
function pub(st, env, user) {
  return {
    loggedIn: true, user: { id: user.id, name: user.name, email: user.email, picture: user.picture },
    plan: st.plan, exp: st.exp, payment: st.payment, limit: st.limit, used: Math.min(st.u.c, st.limit), remaining: Math.max(0, st.limit - st.u.c),
    resetMin: st.u.c > 0 ? Math.max(1, Math.ceil((st.u.s + HOUR - Date.now()) / 60000)) : 0,
    price: PLAN.price, providers: Object.fromEntries(Object.keys(MODELS).map(k => [k, has(env, k)])),
  };
}
const saveU = (env, uid, u) => env.RL.put('u:' + uid, JSON.stringify(u), { expirationTtl: 3700 });
const putUtr = (env, utr, r) => env.RL.put('utr:' + utr, JSON.stringify(r), { metadata: { at: r.at, exp: r.exp, status: r.status, email: r.email } });

async function diag(env) {
  const out = [];
  for (const id of Object.keys(MODELS)) {
    const m = MODELS[id], key = env[m.key];
    if (!key) { out.push({ id, ok: false, message: 'No key found. Check the variable name ' + m.key + '.' }); continue; }
    for (const name of new Set([env[m.env] || m.def, m.fb])) {
      try { const t = await raw(id, name, key, [{ role: 'user', content: 'Say hi in 3 words.' }]); out.push({ id, model: name, ok: true, message: t.slice(0, 80) }); }
      catch (e) { out.push({ id, model: name, ok: false, status: e.status || 'timeout', message: String(e.message).slice(0, 300) }); }
    }
  }
  if (env.OPENROUTER_API_KEY) {
    const name = env.OPENROUTER_MODEL || 'google/gemma-4-31b-it:free';
    try { const t = await raw('or', name, env.OPENROUTER_API_KEY, [{ role: 'user', content: 'Say hi in 3 words.' }]); out.push({ id: 'openrouter backup', model: name, ok: true, message: t.slice(0, 80) }); }
    catch (e) { out.push({ id: 'openrouter backup', model: name, ok: false, status: e.status || 'timeout', message: String(e.message).slice(0, 300) }); }
  }
  return out;
}

async function admin(request, env) {
  if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return J({ message: 'Wrong admin key.' }, 401);
  if (new URL(request.url).searchParams.has('diag')) return J({ results: await diag(env) });
  if (request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const utr = String(b.utr || '');
    const r = await env.RL.get('utr:' + utr, 'json');
    if (!r) return J({ message: 'Not found.' }, 404);
    if (b.action === 'accept') {
      if (r.status !== 'active') {
        let base = Date.now();
        const s = await env.RL.get('sub:' + r.sub, 'json');
        if (s && s.utr !== utr) { const cur = await env.RL.get('utr:' + s.utr, 'json'); if (cur && cur.status === 'active' && cur.exp > base) base = cur.exp; }
        r.status = 'active'; r.exp = base + PLAN.days * DAY;
        await env.RL.put('sub:' + r.sub, JSON.stringify({ utr }));
      }
    } else if (b.action === 'reject') r.status = 'rejected';
    else if (b.action === 'revoke') r.status = 'revoked';
    else return J({ message: 'Unknown action.' }, 400);
    await putUtr(env, utr, r);
    return J({ ok: true });
  }
  const l = await env.RL.list({ prefix: 'utr:', limit: 500 });
  const users = await env.RL.list({ prefix: 'usr:', limit: 20000, keysOnly: true });
  const rows = l.keys.map(k => ({ utr: k.name.slice(4), ...(k.metadata || {}) })).sort((a, b) => (b.at || 0) - (a.at || 0));
  return J({ rows, users: users.keys.length, pending: rows.filter(r => r.status === 'pending').length });
}

export async function onRequest({ request, env, params }) {
  try {
    const route = [].concat(params.path || []).join('/');
    const url = new URL(request.url);
    const post = request.method === 'POST';
    if (post) {
      const o = request.headers.get('Origin');
      if (o && new URL(o).host !== url.host) return J({ message: 'Not allowed.' }, 403);
    }
    if (!env.RL) return J({ setup: false, message: 'The site is not fully set up yet (storage is missing).' }, 503);
    if (route === 'admin') return await admin(request, env);
    const user = await getUser(request, env);

    if (route === 'me' && !post) {
      if (!user) return J({ loggedIn: false, clientId: env.GOOGLE_CLIENT_ID || '' });
      return J(pub(await status(env, user.id), env, user));
    }
    if (route === 'login' && post) {
      if (!env.GOOGLE_CLIENT_ID) return J({ message: 'Google sign-in is not set up yet.' }, 503);
      const b = await request.json().catch(() => ({}));
      let pay;
      try { pay = await verifyGoogle(b.credential, env.GOOGLE_CLIENT_ID); }
      catch (e) { console.error('login', e.message); return J({ message: 'Google sign-in could not be verified. Please try again.' }, 401); }
      const token = randomBytes(32).toString('hex');
      const u = { id: pay.sub, email: pay.email, name: pay.name || pay.email, picture: pay.picture || '' };
      await env.RL.put('s:' + token, JSON.stringify(u), { expirationTtl: 30 * 86400 });
      await env.RL.put('usr:' + u.id, JSON.stringify({ email: u.email, name: u.name, last: Date.now() }));
      return J(pub(await status(env, u.id), env, u), 200, { 'Set-Cookie': `rz_s=${token}; ${COOKIE}; Max-Age=${30 * 86400}` });
    }
    if (route === 'logout' && post) {
      if (user && env.RL.del) await env.RL.del('s:' + user.token);
      return J({ ok: true }, 200, { 'Set-Cookie': `rz_s=; ${COOKIE}; Max-Age=0` });
    }
    if (!user) return J({ loggedIn: false, message: 'Please sign in to continue.' }, 401);
    const uid = user.id;

    if (route === 'redeem' && post) {
      const b = await request.json().catch(() => ({}));
      const utr = String(b.utr || '').replace(/\s/g, '');
      if (!/^\d{12}$/.test(utr)) return J({ message: 'The UTR must be exactly 12 digits. You can find it in your UPI app under the payment details.' }, 400);
      const ak = 'rd:' + uid, tries = parseInt((await env.RL.get(ak)) || '0', 10);
      if (tries >= 5) return J({ message: 'Too many attempts today. Please try again tomorrow.' }, 429);
      await env.RL.put(ak, String(tries + 1), { expirationTtl: DAY / 1000 });
      const r = await env.RL.get('utr:' + utr, 'json');
      if (r) {
        if (r.sub !== uid) return J({ message: 'This UTR has already been submitted by another account.' }, 409);
        if (r.status === 'rejected' || r.status === 'revoked') return J({ message: 'This payment could not be verified. Please contact the site owner.' }, 403);
      } else {
        const p = await env.RL.get('pend:' + uid, 'json');
        const pr = p && await env.RL.get('utr:' + p.utr, 'json');
        if (pr && pr.status === 'pending') return J({ message: 'You already have a payment waiting for approval.' }, 409);
        await putUtr(env, utr, { sub: uid, email: user.email, at: Date.now(), exp: 0, status: 'pending' });
        await env.RL.put('pend:' + uid, JSON.stringify({ utr }));
      }
      return J({ me: pub(await status(env, uid), env, user) });
    }

    if (route === 'ask' && post) {
      const b = await request.json().catch(() => ({}));
      const q = String(b.q || '').trim().slice(0, 4000);
      if (!q) return J({ message: 'Please type a question first.' }, 400);
      const want = Array.isArray(b.models) ? b.models : Object.keys(MODELS);
      const ids = Object.keys(MODELS).filter(id => want.includes(id) && has(env, id));
      if (!ids.length) return J({ message: 'No AI model is available right now.' }, 503);
      const st = await status(env, uid);
      if (st.u.c >= st.limit) return J({ message: `You have used all ${st.limit} requests for this hour. It resets in ${pub(st, env, user).resetMin} min.`, me: pub(st, env, user) }, 429);
      st.u.c++; await saveU(env, uid, st.u);   // reserve first so parallel clicks cannot skip the limit
      const answers = {};
      await Promise.all(ids.map(async id => {
        const msgs = [...clean(b.history?.[id]), { role: 'user', content: q }];
        try { answers[id] = { text: await callModel(id, msgs, env) }; }
        catch (e) { answers[id] = { error: friendly(MODELS[id].label, e) }; }
      }));
      const ok = ids.filter(id => answers[id].text);
      if (!ok.length) { st.u.c = Math.max(0, st.u.c - 1); await saveU(env, uid, st.u); }  // failed questions are not counted
      let final;
      if (b.gangsta && ok.length) {
        const prompt = `Question: ${q}\n\nAnswers from different AI models:\n\n` + ok.map(id => `### ${MODELS[id].label}\n${answers[id].text.slice(0, 6000)}`).join('\n\n') +
          `\n\nWrite ONE clear, accurate final answer that combines the best parts. Fix any mistakes or disagreements. Reply with only the final answer.`;
        for (const id of ok) { try { final = { text: await callModel(id, [{ role: 'user', content: prompt }], env) }; break; } catch (e) { /* try next */ } }
        if (!final) final = { error: 'Could not write the combined answer this time. The separate answers are above.' };
      }
      return J({ answers, final, me: pub(st, env, user) });
    }
    return J({ message: 'Not found.' }, 404);
  } catch (e) {
    console.error(e);
    return J({ message: 'Something went wrong on our side. Please try again.' }, 500);
  }
}
