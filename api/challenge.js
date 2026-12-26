// Daily challenge for Khata Cricket: one attempt per device per day, the same target for everyone.
// One JSON document per device per day in Redis. The slices are shuffled at the moment of the tap, so a ball is one request.
import { randomBytes } from 'node:crypto';
import { CAS, Oops, SEG, clean, ready, redis, shuffled } from './room.js';

const BALLS = 12, WICKETS = 3;
const TTL = 3 * 86400;     // an attempt is forgotten three days after its last ball, a top 10 one day later
const STARTS = 120;        // new attempts per IP per hour (a mobile carrier puts many phones behind one IP)
const DAY = 864e5, DHAKA = 6 * 36e5;
// Reached by this share of attempts (20 million simulated): 23 45%, 24 41%, 25 37%, 26 34%, 27 30%. Never the same two days running.
const TARGETS = [25, 23, 26, 24, 27, 25, 24, 26, 23, 25, 27, 24, 26];

const dayNo = () => Math.floor((Date.now() + DHAKA) / DAY);
const name = n => new Date(n * DAY).toISOString().slice(0, 10);
const target = n => TARGETS[n % TARGETS.length];
const key = (day, id) => `kc:day:${day}:${id}`;

// What the player may see: neither the device id nor the member of the top 10 is in the document's answer
const view = s => ({ day: s.day, target: s.target, name: s.name, hist: s.hist, last: s.last, done: s.done });

/* ---- top 10: one sorted set per day. The member is 8 random characters + the name to show, and never leaves the server ---- */
const SHOW = 10, KEEP = 5000;   // places kept per day: whoever is further back gets no place
const topKey = n => `kc:top:${name(n)}`, ANON = 'খেলোয়াড়';
// Lowest number first: more runs (9 bits), fewer wickets (2), fewer taps (7), earlier finish (29, ms since the day began). 47 bits, a double holds 53
const rate = (s, d) => ((511 - Math.min(s.sc, 511)) * 4 + Math.min(s.wk, 3)) * 2 ** 36 + Math.min(s.hist.length, 127) * 2 ** 29 + Math.max(0, Math.min(Date.now() + DHAKA - d * DAY, 2 ** 29 - 1));
const rows = flat => { // [member, number, member, number...] -> [name, runs, wickets]
  const out = [];
  for (let i = 0; i < flat.length; i += 2) { const q = Math.floor(flat[i + 1] / 2 ** 36); out.push([flat[i].slice(8), 511 - Math.floor(q / 4), q % 4]); }
  return out;
};
// The last ball: the finished attempt and its place in the top 10 are saved together or not at all
const LAST = `local c=redis.call('GET',KEYS[1]) if not c then return 0 end if cjson.decode(c).v~=tonumber(ARGV[1]) then return -1 end
redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]) redis.call('ZADD',KEYS[2],ARGV[4],ARGV[5])
local t,r=redis.call('ZRANGE',KEYS[2],0,ARGV[6]-1,'WITHSCORES'),redis.call('ZRANK',KEYS[2],ARGV[5])
if #t==2 then redis.call('EXPIRE',KEYS[2],ARGV[7]) end
if r>=tonumber(ARGV[8]) then redis.call('ZREMRANGEBYRANK',KEYS[2],ARGV[8],-1) r=false end
return {t,r}`;
// The list now, with the place of member m if there is one, and yesterday's best
async function board(d, m) {
  const [top, prev] = await redis(['ZRANGE', topKey(d), 0, SHOW - 1, 'WITHSCORES'], ['ZRANGE', topKey(d - 1), 0, 0, 'WITHSCORES']);
  const out = { top: rows(top), champ: rows(prev)[0] || null };
  if (m) {
    let at = top.indexOf(m) / 2;
    if (at < 0) [at] = await redis(['ZRANK', topKey(d), m]);
    out.rank = at === null ? null : at + 1;
  }
  return out;
}

// Names are shown to everybody: no invisible characters, links or plainly obscene words
const LINK = /(?:https?:|www\.)\S*|[^\s/]+[.。](?:com|net|org|info|xyz|io|co|bd|me|app|dev|site|online|shop|top|club|live|link|ly|gg|tv|cc|biz|store|vip|win|bet|ru|tk)(?![\p{L}\p{M}\p{N}])\S*/giu;
const each = w => [...w.normalize('NFKC')].map(c => c + '+').join(''); // fuck also finds fuuuck
// Anywhere in a name, only as a whole word (with these Bangla endings), only as the whole name. Beware of Shital, Assad, Dickson, Chodhury, ধোনি, Bal Krishna, চোদ্দ, দুর্ধর্ষ
const PART = 'fuck asshole bullshit bitch pussy whore nigger khanki khanky madarchod motherchod bainchod banchod behenchod bhenchod bokachod chudmarani chutmarani চুদ খানকি খানকী চুতমারানি ভোদা ধর্ষণ ধর্ষক'.split(' ').map(each).join('|');
const WORD = 'ass shit dick cunt cock penis vagina boobs tits slut bastard porn sex sexy xxx rape rapist fuk fck chod choda chodi chodna chuda chudi chudir choot chut magi magir bhoda voda gandu putki kutta kuttar haramjada haramzada harami baler মাগি মাগী গুদ ধোন পুটকি চুত চুতিয়া বালের কুত্তা শুয়োর শুওর হারামি হারামজাদা বেশ্যা রেন্ডি ল্যাওড়া লেওড়া সেক্স পর্ন'.split(' ').map(each).join('|');
const RUDE = new RegExp(`${PART}|চোদ(?!্দ)|(?<!\\S)(?:${WORD})(?:র|ের)?(?!\\S)|^(?:${each('bal')}|${each('baal')}|${each('বাল')})$`, 'u');
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', '@': 'a', $: 's', '!': 'i' };
function rude(s) {
  const t = s.toLowerCase().replace(/[\u200c\u200d]/g, '');
  return [t.replace(/\p{N}+/gu, ' '), t.replace(/[01345@$!]/g, c => LEET[c])].some(x => {
    const w = x.replace(/[^\p{L}\p{M}]+/gu, ' ').trim();
    return RUDE.test(w) || RUDE.test(w.replace(/(?<!\S)(\S) (?=\S(?!\S))/gu, '$1')); // f u c k
  });
}
// Every invisible character, except the joiners that Bangla spelling needs (র‍্যা, ক্‌ষ)
const HIDDEN = /(?!(?<=র)\u200d(?=্য))(?!(?<=্)[\u200c\u200d](?=[ক-হ]))[\p{Cc}\p{Cf}\p{Co}\u034f\u115f\u1160\u2800\u3164\uffa0]/gu;
const MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff]/g; // piles of accents reach into the next rows
export function nick(raw) { // (24: NFKC writes ড় and য় as two characters)
  const s = String(raw ?? '').normalize('NFKC').replace(/\s/g, ' ').replace(HIDDEN, '').replace(MARKS, '');
  const t = s.replace(LINK, ' ').replace(/ +/g, ' ').trim().slice(0, 24).replace(/\p{Cs}/gu, '').trim();
  return !/[\p{L}\p{N}\p{S}]/u.test(t) || rude(t) ? ANON : t;
}

function play(s, b) {
  const ord = shuffled(), at = ((b.ang % 360) + 360) % 360, n = SEG.length, i = ord[Math.round(at / (360 / n)) % n], g = SEG[i];
  s.hist.push(i);
  if (!g.x) s.bl++;
  if (g.w) s.wk++; else s.sc += g.r;
  s.last = { i, ord, ang: at, dist: Math.max(40, Math.min(190, b.dist)) };
  s.done = s.bl >= BALLS || s.wk >= WICKETS;
}

// A day that can still be played or looked at, as a number
function dayOf(day) {
  const today = dayNo(), d = Date.parse(day) / DAY;
  if (typeof day !== 'string' || !Number.isInteger(d) || name(d) !== day) throw new Oops('bad');
  if (d > today || (today - d) * 86400 > TTL) throw new Oops('day', 409);
  return d;
}
const device = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);

// The list for somebody who has finished, with their own place
async function mine(b) {
  if (!device(b.id)) throw new Oops('bad');
  const d = dayOf(b.day), [raw] = await redis(['GET', key(b.day, b.id)]);
  return { board: await board(d, raw && JSON.parse(raw).m) };
}

async function ball(b, ip) {
  if (!device(b.id) || !Number.isInteger(b.n) || b.n < 1 || !Number.isFinite(b.ang) || !Number.isFinite(b.dist)) throw new Oops('bad');
  const today = dayNo(), d = dayOf(b.day), k = key(b.day, b.id);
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
    if (s.done) return { ...view(s), board: await board(d, s.m) };
    if (b.n !== s.hist.length + 1) return view(s);
    const from = s.v++;
    play(s, b);
    if (s.done) {
      s.m = randomBytes(6).toString('base64url') + nick(s.name);
      const [r] = await redis(['EVAL', LAST, 2, k, topKey(d), from, JSON.stringify(s), TTL, rate(s, d), s.m, SHOW, TTL + 86400, KEEP]);
      if (Array.isArray(r)) return { ...view(s), board: { top: rows(r[0]), rank: r[1] === null ? null : r[1] + 1 } };
      continue;
    }
    const [ok] = await redis(['EVAL', CAS, 1, k, from, JSON.stringify(s), TTL]);
    if (ok === 1) return view(s);
  }
  throw new Oops('busy', 503);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET' && req.query.top !== undefined) { // the top 10 of a day, the same for everybody: the CDN keeps it, Redis is asked every 20 seconds at most
      const out = await board(dayOf(req.query.top));
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=20, stale-while-revalidate=40');
      return res.status(200).json(out);
    }
    if (req.method === 'GET') { // today's challenge, without touching Redis
      const d = dayNo();
      return res.status(200).json({ ok: ready, day: name(d), target: target(d), balls: BALLS, wickets: WICKETS, next: DAY - (Date.now() + DHAKA) % DAY });
    }
    if (req.method !== 'POST') return res.status(405).json({ err: 'bad' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    if (b.a === 'top') return res.status(200).json(await mine(b));
    return res.status(200).json(await ball(b, String(req.headers['x-forwarded-for'] || 'x').split(',')[0].trim()));
  } catch (e) {
    if (e instanceof SyntaxError) return res.status(400).json({ err: 'bad' });
    if (e instanceof Oops) return res.status(e.status).json({ err: e.code });
    console.error(e);
    return res.status(500).json({ err: 'server' });
  }
}
