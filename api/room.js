// Online rooms for Khata Cricket. State lives in Redis (Upstash REST), one JSON document per room.
import { randomBytes, randomInt } from 'node:crypto';

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
export const ready = !!(URL_ && TOKEN);
const TTL = 6 * 3600;      // a room is forgotten six hours after its last move
const SEEN = 20;           // seconds before a silent player counts as offline

// Same order as SEG in index.html: r = runs, w = wicket, x = wide
export const SEG = [
  { r: 1 }, { r: 4 }, { r: 0 }, { w: 1 }, { r: 2 }, { r: 6 }, { r: 1 }, { w: 1 }, { r: 3 },
  { r: 4 }, { r: 0 }, { w: 1 }, { r: 2 }, { r: 6 }, { r: 1 }, { w: 1 }, { r: 4 }, { r: 1, x: 1 }];

// Power shot, once per over: the same slices with doubled runs. In history 18-35 = power version of slice i-18
const POW = SEG.map(g => (g.w ? g : { ...g, r: g.r * 2 }));
function powUsed(hist) { // in the over that is running now
  let n = 0, u = false;
  for (const i of hist) { if (i >= SEG.length) u = true; if (!SEG[i % SEG.length].x && ++n % 6 === 0) u = false; }
  return u;
}

// Save only if nobody else moved in between
export const CAS = `local c=redis.call('GET',KEYS[1]) if not c then return 0 end if cjson.decode(c).v~=tonumber(ARGV[1]) then return -1 end redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]) return 1`;

export async function redis(...cmds) {
  const r = await fetch(`${URL_}/pipeline`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).map(x => { if (x.error) throw new Error(x.error); return x.result; });
}
export class Oops extends Error { constructor(code, status = 400) { super(code); this.code = code; this.status = status; } }

const key = c => `kc:room:${c}`, seen = (c, t) => `kc:seen:${c}:${t.slice(0, 12)}`;
// (a cut may leave half an emoji, which Redis' JSON reader refuses)
export const clean = s => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16).replace(/\p{Cs}/gu, '');
const token = () => randomBytes(16).toString('hex');
// by = who calls the coin, win = who won it; whoever bats first ends up as player 0
const match = by => ({ inn: 0, sc: [0, 0], wk: [0, 0], bl: [0, 0], hist: [[], []], done: false, phase: 'toss', toss: { by, call: null, coin: null, win: null }, ord: null, last: null, log: [], hot: false });

// can = whose page knows the power shot. A page opened before it existed could not draw one, so it needs both
const canPow = s => !!(s.can && s.can[0] && s.can[1]);

// What a player may see: never the tokens, and never the slices while they are covered
function view(s, me) {
  const { tok, ord, can, ...open } = s;
  return { ...open, me, full: !!tok[1], ok: canPow(s), ord: s.phase === 'spun' ? null : ord };
}
export function shuffled() {
  const a = SEG.map((_, i) => i);
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function play(s, me, b) {
  if (b.a === 'leave') { s.gone = true; return true; }
  if (s.gone) throw new Oops('gone', 410);
  if (b.a === 'rematch') {
    if (!s.done) return false;
    Object.assign(s, match(s.game % 2), { game: s.game + 1 });
    return true;
  }
  if (!s.tok[1]) throw new Oops('alone', 409);
  if (b.a === 'call') {
    const t = s.toss;
    if (s.phase !== 'toss' || t.coin) return false;
    if (me !== t.by) throw new Oops('turn', 409);
    if (b.side !== 'head' && b.side !== 'tail') throw new Oops('bad');
    t.call = b.side; t.coin = randomInt(2) ? 'head' : 'tail';
    t.win = t.coin === t.call ? me : 1 - me;
    return true;
  }
  if (b.a === 'choose') {
    const t = s.toss;
    if (s.phase !== 'toss' || !t.coin) return false;
    if (me !== t.win) throw new Oops('turn', 409);
    t.bat = !!b.bat; t.name = s.names[me];
    if ((t.bat ? me : 1 - me) === 1) { s.names.reverse(); s.tok.reverse(); s.can?.reverse(); t.win = 1 - t.win; t.by = 1 - t.by; }
    s.phase = 'idle';
    return true;
  }
  if (s.phase === 'toss' || s.done || me !== s.inn) throw new Oops('turn', 409);
  if (b.a === 'spin') {
    if (s.phase !== 'idle') return false;
    if (b.n !== undefined && b.n !== s.hist[0].length + s.hist[1].length) return false; // a late retry of an earlier spin
    const hot = b.pow === true;
    if (hot && (powUsed(s.hist[me]) || !canPow(s))) throw new Oops('pow', 409);
    s.hot = hot; s.ord = shuffled(); s.phase = 'spun';
    return true;
  }
  if (b.a === 'pick') {
    if (s.phase !== 'spun') return false;
    const ang = Number(b.ang), dist = Number(b.dist);
    if (!Number.isFinite(ang) || !Number.isFinite(dist)) throw new Oops('bad');
    const at = ((ang % 360) + 360) % 360, n = SEG.length, k = s.ord[Math.round(at / (360 / n)) % n], g = (s.hot ? POW : SEG)[k], i = k + (s.hot ? n : 0), t = s.inn;
    s.hist[t].push(i);
    if (!g.x) s.bl[t]++;
    if (g.w) s.wk[t]++; else s.sc[t] += g.r;
    s.last = { i, by: t, ang: at, dist: Math.max(40, Math.min(190, dist)) };
    // the last few balls with the slices they were played on, so the watching phone can show each one even if the next spin has begun
    s.log = [...(s.log || []), { ...s.last, ord: s.ord, n: s.hist[0].length + s.hist[1].length }].slice(-4);
    s.phase = 'idle'; s.hot = false;
    if (t === 0 && s.wk[0] >= s.lim) s.inn = 1;
    else if (t === 1 && (s.wk[1] >= s.lim || s.sc[1] > s.sc[0])) s.done = true;
    return true;
  }
  throw new Oops('bad');
}

async function act(b, ip) {
  if (b.a === 'create') {
    const [n] = await redis(['INCR', `kc:rl:${ip}`], ['EXPIRE', `kc:rl:${ip}`, 60]);
    if (n > 8) throw new Oops('slow', 429);
    const s = { v: 1, game: 1, lim: Math.max(1, Math.min(10, Math.round(Number(b.lim)) || 3)), names: [clean(b.name) || 'খেলোয়াড় ১', ''], tok: [token(), ''], can: [b.pw ? 1 : 0, 0], ...match(1) };
    for (let k = 0; k < 6; k++) {
      s.code = String(randomInt(10000, 100000));
      const [ok] = await redis(['SET', key(s.code), JSON.stringify(s), 'NX', 'EX', TTL]);
      if (ok) return { tok: s.tok[0], room: view(s, 0) };
    }
    throw new Oops('busy', 503);
  }
  const code = String(b.c ?? '');
  if (!/^\d{5}$/.test(code)) throw new Oops('none', 404);
  for (let k = 0; k < 4; k++) {
    const [raw] = await redis(['GET', key(code)]);
    if (!raw) throw new Oops('none', 404);
    const s = JSON.parse(raw), from = s.v;
    let tok = String(b.t ?? ''), me = tok ? s.tok.indexOf(tok) : -1;
    if (b.a === 'join') {
      if (me < 0) {
        if (tok) throw new Oops('none', 404);
        if (s.gone) throw new Oops('gone', 410);
        if (s.tok[1]) throw new Oops('full', 409);
        tok = s.tok[1] = token(); me = 1; s.names[1] = clean(b.name) || 'খেলোয়াড় ২'; (s.can ||= [0, 0])[1] = b.pw ? 1 : 0;
      } else if (b.pw && !s.gone && !s.can?.[me]) (s.can ||= [0, 0])[me] = 1; // an old page was refreshed
      else return { tok, room: view(s, me) };
    } else {
      if (me < 0) throw new Oops('none', 404);
      if (!play(s, me, b)) return { room: view(s, s.tok.indexOf(tok)) };
    }
    s.v++;
    const [ok] = await redis(['EVAL', CAS, 1, key(code), from, JSON.stringify(s), TTL]);
    if (ok === 1) return { tok, room: view(s, s.tok.indexOf(tok)) };
  }
  throw new Oops('busy', 503);
}

async function look(q) {
  const code = String(q.c ?? ''), tok = String(q.t ?? '');
  if (q.who && /^\d{5}$/.test(code)) { // who sent this invitation?
    const [r] = await redis(['GET', key(code)]);
    if (!r) throw new Oops('none', 404);
    const s = JSON.parse(r);
    if (s.gone) throw new Oops('gone', 410);
    if (s.tok[1]) throw new Oops('full', 409);
    return { host: s.names[0], lim: s.lim };
  }
  if (!/^\d{5}$/.test(code) || !/^[0-9a-f]{32}$/.test(tok)) throw new Oops('none', 404);
  const [raw] = await redis(['GET', key(code)], ...(q.p ? [['SET', seen(code, tok), 1, 'EX', SEEN]] : []));
  if (!raw) throw new Oops('none', 404);
  const s = JSON.parse(raw), me = s.tok.indexOf(tok);
  if (me < 0) throw new Oops('none', 404);
  const out = {};
  if (q.p && s.tok[1 - me]) out.on = !!(await redis(['EXISTS', seen(code, s.tok[1 - me])]))[0];
  if (Number(q.v) !== s.v) out.room = view(s, me);
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      if (req.query.ping) return res.status(200).json({ ok: ready });
      return res.status(200).json(await look(req.query));
    }
    if (req.method !== 'POST') return res.status(405).json({ err: 'bad' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    return res.status(200).json(await act(b, String(req.headers['x-forwarded-for'] || 'x').split(',')[0].trim()));
  } catch (e) {
    if (e instanceof Oops) return res.status(e.status).json({ err: e.code });
    console.error(e);
    return res.status(500).json({ err: 'server' });
  }
}
