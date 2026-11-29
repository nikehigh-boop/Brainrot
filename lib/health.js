// Health checks for the app's background jobs, with push alerts to the owner's phone when one breaks.
// Runs inside the 10-minute bot sync (QStash) and from a daily Vercel cron as a backup in case the sync itself stops.
// Each issue alerts at most once every 12 hours; when it clears, the next break alerts right away.
import webpush from 'web-push';
import { redis } from './redis.js';
import { vapid, subId } from './push.js';

const OWNER = 'owner:subs';
const H = 36e5;
const age = (iso) => (iso ? (Date.now() - Date.parse(iso)) / H : Infinity);
const ago = (h) => (h === Infinity ? 'never' : h < 1 ? `${Math.round(h * 60)} min ago` : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`);

export async function checkHealth() {
  const [last, err, sheet, gf, feed] = await Promise.all(['discord:lastSync', 'discord:lastErr', 'sheet:tables', 'mkt:gf', 'feed:live'].map((k) => redis.get(k)));
  const issues = [];
  const s = age(last && last.at);
  if (s > 0.5) issues.push({ id: 'sync', msg: `Bot sync last finished ${ago(s)}${err && err.msg ? ` (error: ${String(err.msg).slice(0, 80)})` : ''}. Admin Machine rolls and alerts are paused.` });
  const t = age(sheet && sheet.at);
  if (t > 24) issues.push({ id: 'sheet', msg: `STB Hub sheet last refreshed ${ago(t)}. Odds tables may be out of date.` });
  const g = age(gf && gf.asof);
  if (g > 30) issues.push({ id: 'prices', msg: `Gameflip prices last refreshed ${ago(g)}.` });
  const n = age(feed && (feed.postedAt || feed.liveAt));
  if (n > 24) issues.push({ id: 'news', msg: `Last feed post was ${ago(n)}. The scheduled news run may have stopped.` });
  const rolls = (feed && feed.live && feed.live.admin && feed.live.admin.rolls) || [];
  const next = rolls.map((r) => Date.parse(r.at)).filter((x) => x > Date.now() - H).length;
  if (!next) issues.push({ id: 'rolls', msg: 'No upcoming Admin Machine rolls in the feed. The STB Hub roll posts may have stopped coming in.' });
  return { ok: !issues.length, at: new Date().toISOString(), issues };
}

async function sendOwner(payload, origin) {
  const subs = (await redis.hgetall(OWNER)) || {};
  if (!Object.keys(subs).length) return 0;
  const v = await vapid();
  webpush.setVapidDetails(origin || 'https://brainrotdex.vercel.app', v.publicKey, v.privateKey);
  let sent = 0;
  for (const [id, s] of Object.entries(subs)) {
    try { await webpush.sendNotification(s.sub || s, JSON.stringify({ tag: 'bd-health', url: '/stats', ...payload }), { TTL: 6 * 3600, urgency: 'high' }); sent++; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await redis.hdel(OWNER, id); }
  }
  return sent;
}

export async function runHealth(origin) {
  const h = await checkHealth();
  const fresh = [];
  for (const i of h.issues) if (await redis.set(`health:sent:${i.id}`, 1, { nx: true, ex: 12 * 3600 })) fresh.push(i);
  const ids = new Set(h.issues.map((i) => i.id));
  for (const id of ['sync', 'sheet', 'prices', 'news', 'rolls']) if (!ids.has(id)) await redis.del(`health:sent:${id}`);
  let sent = 0;
  if (fresh.length) sent = await sendOwner({ title: fresh.length > 1 ? `Brainrot Dex: ${fresh.length} things need a look` : 'Brainrot Dex needs a look', body: fresh.map((i) => i.msg).join('\n') }, origin);
  await redis.set('health:last', h);
  return { ok: h.ok, issues: h.issues.map((i) => i.id), alerted: fresh.map((i) => i.id), sent };
}

export const saveOwner = (sub) => redis.hset(OWNER, { [subId(sub.endpoint)]: { sub, t: Date.now() } });
export const dropOwner = (endpoint) => redis.hdel(OWNER, subId(endpoint));
export const testOwner = (origin) => sendOwner({ title: 'Health alerts are on', body: 'This phone will get a notification if the bot sync, sheet, prices, news or roll feed stops working.' }, origin);
