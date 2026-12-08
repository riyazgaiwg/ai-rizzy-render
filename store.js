// Tiny storage layer on top of Upstash Redis (free, persistent). Works like Cloudflare KV.
export function makeStore(base, token) {
  const root = base.replace(/\/$/, '');
  const call = async (path, body) => {
    const r = await fetch(root + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error('store error: ' + (j.error || r.status));
    return j;
  };
  const cmd = async a => (await call('', a)).result;
  return {
    async get(k, t) {
      const v = await cmd(['GET', k]);
      if (v == null) return null;
      return t === 'json' ? JSON.parse(v) : v;
    },
    async del(k) { await cmd(['DEL', k]); },
    async put(k, v, o = {}) {
      const set = ['SET', k, String(v)];
      if (o.expirationTtl) set.push('EX', String(Math.ceil(o.expirationTtl)));
      const cmds = [set];
      if (o.metadata) cmds.push(['SET', 'm:' + k, JSON.stringify(o.metadata)]);
      const res = await call('/pipeline', cmds);
      if (Array.isArray(res) && res.some(x => x.error)) throw new Error('store error');
    },
    async list({ prefix = '', limit = 500, keysOnly = false } = {}) {
      let cur = '0', names = [];
      do {
        const [next, ks] = await cmd(['SCAN', cur, 'MATCH', prefix + '*', 'COUNT', '500']);
        cur = next; names.push(...ks);
      } while (cur !== '0' && names.length < limit);
      names = names.slice(0, limit);
      if (!names.length) return { keys: [] };
      if (keysOnly) return { keys: names.map(name => ({ name })) };
      const metas = await cmd(['MGET', ...names.map(k => 'm:' + k)]);
      return { keys: names.map((name, i) => ({ name, metadata: metas[i] ? JSON.parse(metas[i]) : undefined })) };
    },
  };
}
