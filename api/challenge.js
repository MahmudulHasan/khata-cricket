// Daily challenge for Khata Cricket: one attempt per device per day, the same target for everyone.
// One JSON document per device per day in Redis. The slices are shuffled at the moment of the tap, so a ball is one request.
import { CAS, Oops, SEG, clean, ready, redis, shuffled } from './room.js';

const BALLS = 12, WICKETS = 3;
const TTL = 3 * 86400;     // an attempt is forgotten three days after its last ball
const STARTS = 120;        // new attempts per IP per hour (a mobile carrier puts many phones behind one IP)
const DAY = 864e5, DHAKA = 6 * 36e5;
// Reached by this share of attempts (20 million simulated): 23 45%, 24 41%, 25 37%, 26 34%, 27 30%. Never the same two days running.
const TARGETS = [25, 23, 26, 24, 27, 25, 24, 26, 23, 25, 27, 24, 26];

const dayNo = () => Math.floor((Date.now() + DHAKA) / DAY);
const name = n => new Date(n * DAY).toISOString().slice(0, 10);
const target = n => TARGETS[n % TARGETS.length];
const key = (day, id) => `kc:day:${day}:${id}`;

// What the player may see: the device id is never in the document's answer
const view = s => ({ day: s.day, target: s.target, name: s.name, hist: s.hist, last: s.last, done: s.done });

// Runs once, right after the last ball of an attempt is saved. Whatever it returns is added to the answer for that ball.
// The daily top 10 goes here: s.day, s.name, s.sc (runs), s.wk, s.bl, s.target.
async function finished(s, id) {
  return {};
}

function play(s, b) {
  const ord = shuffled(), at = ((b.ang % 360) + 360) % 360, n = SEG.length, i = ord[Math.round(at / (360 / n)) % n], g = SEG[i];
  s.hist.push(i);
  if (!g.x) s.bl++;
  if (g.w) s.wk++; else s.sc += g.r;
  s.last = { i, ord, ang: at, dist: Math.max(40, Math.min(190, b.dist)) };
  s.done = s.bl >= BALLS || s.wk >= WICKETS;
}

async function ball(b, ip) {
  const today = dayNo(), d = Date.parse(b.day) / DAY;
  if (typeof b.id !== 'string' || !/^[0-9a-f]{32}$/.test(b.id) || !Number.isInteger(b.n) || b.n < 1 || !Number.isFinite(b.ang) || !Number.isFinite(b.dist)) throw new Oops('bad');
  if (!Number.isInteger(d) || name(d) !== b.day) throw new Oops('bad');
  if (d > today || (today - d) * 86400 > TTL) throw new Oops('day', 409);
  const k = key(b.day, b.id);
  for (let tries = 0; tries < 4; tries++) {
    const [raw] = await redis(['GET', k]);
    if (!raw) { // the first ball of a new attempt
      if (b.n > 1) throw new Oops('lost', 410);
      if (d !== today) throw new Oops('day', 409);
      const who = clean(b.name);
      if (!who) throw new Oops('name');
      const rl = `kc:day-rl:${ip}:${Math.floor(Date.now() / 36e5)}`, [n] = await redis(['INCR', rl], ['EXPIRE', rl, 3600]);
      if (n > STARTS) throw new Oops('slow', 429);
      const s = { v: 1, day: b.day, target: target(d), name: who, hist: [], sc: 0, wk: 0, bl: 0, last: null, done: false };
      play(s, b);
      const [ok] = await redis(['SET', k, JSON.stringify(s), 'NX', 'EX', TTL]);
      if (ok) return view(s);
      continue;
    }
    const s = JSON.parse(raw);
    // Already counted (lost answer, double tap, second tab), finished, or out of step: say where the attempt stands, play nothing
    if (s.done || b.n !== s.hist.length + 1) return view(s);
    const from = s.v++;
    play(s, b);
    const [ok] = await redis(['EVAL', CAS, 1, k, from, JSON.stringify(s), TTL]);
    if (ok === 1) return s.done ? { ...view(s), ...(await finished(s, b.id).catch(e => { console.error(e); return {}; })) } : view(s);
  }
  throw new Oops('busy', 503);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') { // today's challenge, without touching Redis
      const d = dayNo();
      return res.status(200).json({ ok: ready, day: name(d), target: target(d), balls: BALLS, wickets: WICKETS, next: DAY - (Date.now() + DHAKA) % DAY });
    }
    if (req.method !== 'POST') return res.status(405).json({ err: 'bad' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    return res.status(200).json(await ball(b, String(req.headers['x-forwarded-for'] || 'x').split(',')[0].trim()));
  } catch (e) {
    if (e instanceof SyntaxError) return res.status(400).json({ err: 'bad' });
    if (e instanceof Oops) return res.status(e.status).json({ err: e.code });
    console.error(e);
    return res.status(500).json({ err: 'server' });
  }
}
