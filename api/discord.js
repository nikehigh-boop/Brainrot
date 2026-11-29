// Reads the STB channels your Discord server follows, through your own bot (REST only, no gateway).
//   GET ?status=1            -> which feed channels the bot can see            (admin token)
//   GET ?ch=info-leaks&n=30  -> recent posts from one channel, simplified      (admin token)
//   GET ?sync=1              -> parse new Admin Machine posts into feed rolls  (QStash schedule or admin token)
// Needs DISCORD_BOT_TOKEN. The bot only needs View Channels + Read Message History and the Message Content intent.
import { Receiver } from '@upstash/qstash';
import { redis } from '../lib/redis.js';
import { env } from '../lib/env.js';
import { isAdmin } from '../lib/admin.js';
import { scheduleRolls } from '../lib/schedule.js';
import { sendPersonal, rollPick } from '../lib/push.js';
import { COMMANDS, CMDV, dex } from '../lib/bot.js';
import { readSheet } from '../lib/sheet.js';
import { runHealth } from '../lib/health.js';

const API = 'https://discord.com/api/v10';
export const FEEDS = ['admin-machine', 'info-leaks', 'map-updates', 'brainrot-leaks', 'brainrot-updates', 'lirili-leaks', 'ballerina-events', 'announcements', 'data-sheet', 'general', 'assets'];

async function dget(path) {
  const token = env('DISCORD_BOT_TOKEN');
  if (!token) throw Object.assign(new Error('DISCORD_BOT_TOKEN is not set'), { code: 503 });
  const r = await fetch(API + path, { headers: { Authorization: `Bot ${token}`, 'User-Agent': 'BrainrotDex (https://brainrotdex.vercel.app, 1.0)' } });
  if (r.status === 429) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(`Discord rate limit, retry in ${j.retry_after || '?'}s`), { code: 429 }); }
  if (!r.ok) throw Object.assign(new Error(`Discord ${r.status} on ${path.split('?')[0]}`), { code: r.status });
  return r.json();
}

let lastGuilds = null;
// Feed channel ids by name, found in the servers the bot is in (cached 1 hour).
async function channels(fresh) {
  if (!fresh && redis) { const c = await redis.get('discord:channels'); if (c) return c; }
  const map = {};
  lastGuilds = [];
  for (const g of await dget('/users/@me/guilds')) {
    const list = await dget(`/guilds/${g.id}/channels`);
    lastGuilds.push({ name: g.name, channels: list.filter((c) => [0, 5].includes(c.type)).map((c) => c.name) });
    for (const ch of list) {
      if (![0, 5].includes(ch.type)) continue; // text or announcement
      const name = String(ch.name || '').toLowerCase();
      const key = FEEDS.find((f) => name.includes(f));
      if (key && !map[key]) map[key] = { id: ch.id, name: ch.name, guild: g.name };
    }
  }
  if (redis) await redis.set('discord:channels', map, { ex: 3600 });
  return map;
}

const iso = (t) => new Date(+t * 1000).toISOString();
const plain = (s) => String(s || '')
  .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, t) => iso(t))
  .replace(/<a?:(\w+):\d+>/g, ':$1:')
  .replace(/<@!?\d+>|<@&\d+>|<#\d+>/g, '')
  .trim();

function simplify(m) {
  const src = m.message_snapshots && m.message_snapshots[0] ? m.message_snapshots[0].message : m;
  return {
    id: m.id, at: m.timestamp, author: m.author && (m.author.global_name || m.author.username),
    content: plain(src.content),
    embeds: (src.embeds || []).map((e) => ({
      title: plain(e.title), description: plain(e.description),
      fields: (e.fields || []).map((f) => ({ name: plain(f.name), value: plain(f.value) })),
      footer: plain(e.footer && e.footer.text), image: (e.image && e.image.url) || undefined,
    })),
    attachments: (src.attachments || []).map((a) => a.url),
  };
}

// ---- Admin Machine posts -> rolls ----
const TRAITS = ['Lightning', 'Frozen', 'Fireworks', 'Cupid', 'Wave', 'Glitch', 'Tung', 'Carps', 'Bats', 'Forest', 'Pumpkin', 'Birthday', 'Ghost', 'Skibidi'];
const TRAIT_ALIAS = { tungtrait: 'Tung', randomwave: 'Wave', skibiditoilet: 'Skibidi', skibiditrait: 'Skibidi', firework: 'Fireworks', bat: 'Bats' };
function traitName(e) {
  const k = e.toLowerCase();
  if (TRAIT_ALIAS[k]) return TRAIT_ALIAS[k];
  return TRAITS.find((t) => t.toLowerCase() === k || t.toLowerCase() === k.replace(/trait$/, '')) || null;
}
export function parseRoll(text) {
  const t = String(text || '');
  const ts = t.match(/<t:(\d+)(?::[a-zA-Z])?>/);
  const ev = t.match(/(?:^|\n)\W*([A-Za-z][A-Za-z ]{1,24}?) Event\b/);
  if (!ts || !ev) return null;
  const traits = [...t.matchAll(/<a?:(\w+):\d+>/g)].map((m) => traitName(m[1])).filter(Boolean);
  const boostLine = t.split('\n').find((l) => /(Luck|Cash|Gem|Conveyor|Multiplier|Money)/i.test(l.replace(/<a?:\w+:\d+>/g, '')) && /\d/.test(l.replace(/<a?:\w+:\d+>|<t:\d+(?::\w)?>/g, '')));
  const boost = boostLine ? boostLine.replace(/<a?:\w+:\d+>/g, '').replace(/[*_`]/g, '').trim().replace(/(\d)x\b/gi, '$1×') : '';
  const sp = t.replace(/[*_`]/g, '').match(/after\s+(?:(\d+)\s*m)?\s*(\d+)\s*s/i);
  return { at: iso(ts[1]).replace('.000Z', 'Z'), event: ev[1].replace(/[*_`]/g, '').trim(), boost, traits: [...new Set(traits)], spawn: sp ? (+(sp[1] || 0)) * 60 + (+sp[2]) : null };
}
function rollsFrom(m) {
  const src = m.message_snapshots && m.message_snapshots[0] ? m.message_snapshots[0].message : m;
  const blocks = [];
  for (const e of src.embeds || []) blocks.push([e.title, e.description, ...(e.fields || []).map((f) => `${f.name}\n${f.value}`), e.footer && e.footer.text].filter(Boolean).join('\n'));
  if (!blocks.length && src.content) blocks.push(src.content);
  return blocks.map(parseRoll).filter(Boolean);
}

async function sync(origin) {
  const map = await channels();
  const ch = map['admin-machine'];
  if (!ch) return { ok: false, reason: 'no admin-machine channel found in the bot’s servers' };
  const msgs = await dget(`/channels/${ch.id}/messages?limit=6`);
  const NAMES = { 'dia de muertos': 'Día de Muertos' };
  const feed0 = (await redis.get('feed:live')) || {};
  const hrs = (feed0.live && feed0.live.admin && feed0.live.admin.hours) || [4, 10, 16, 22];
  // Only keep rolls on the game's fixed UTC slots (STB Hub's bot sometimes posts an hour off around clock changes).
  const found = msgs.flatMap(rollsFrom)
    .map((r) => ({ ...r, event: NAMES[r.event.toLowerCase()] || r.event }))
    .filter((r) => { const d = new Date(r.at); return hrs.includes(d.getUTCHours()) && d.getUTCMinutes() === 30; });
  // Archive every roll seen (the feed only keeps the last 12) for the public roll stats.
  try {
    const hist = {};
    for (const r of found) hist['r|' + r.at] = JSON.stringify({ event: r.event, boost: r.boost, traits: r.traits, spawn: r.spawn });
    if (Object.keys(hist).length) await redis.hset('hist:schedule', hist);
  } catch {}
  const feed = (await redis.get('feed:live')) || {};
  const live = feed.live || { admin: { hours: [4, 10, 16, 22], minute: 30, rolls: [] } };
  live.admin = live.admin || { hours: [4, 10, 16, 22], minute: 30, rolls: [] };
  const onSlot = (r) => { const d = new Date(r.at); return live.admin.hours.includes(d.getUTCHours()); };
  const before = (live.admin.rolls || []).length;
  const byAt = new Map((live.admin.rolls || []).filter(onSlot).map((r) => [r.at, { ...r, event: NAMES[String(r.event).toLowerCase()] || r.event }]));
  let changed = before - byAt.size;
  const fresh = found.filter((r) => !byAt.has(r.at) && Date.parse(r.at) > Date.now());
  for (const r of found) {
    const old = byAt.get(r.at);
    const merged = { ...(old || {}), ...r, traits: r.traits.length ? r.traits : (old ? old.traits : []) };
    if (JSON.stringify(old) !== JSON.stringify(merged)) { byAt.set(r.at, merged); changed++; }
  }
  if (changed) {
    live.admin.rolls = [...byAt.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-12);
    live.updated = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date()) + ' ET';
    await redis.set('feed:live', { ...feed, live });
  }
  let mine = null;
  if (fresh.length) { try { mine = []; for (const r of fresh) mine.push(await sendPersonal(rollPick(r), origin)); } catch (e) { mine = String(e.message || e); } }
  const schedule = changed ? await scheduleRolls(live.admin.rolls, origin).catch((e) => ({ error: String(e.message || e) })) : null;
  await redis.set('discord:lastSync', { at: new Date().toISOString(), found: found.length, changed });
  let commands = null; try { commands = await setupCommands(origin); } catch (e) { commands = String(e.message || e); }
  // STB Hub's leak sheet: odds tables, multipliers, prices. Refreshed every 6 hours (no AI, no images).
  let sheet = null;
  try {
    const cur = await redis.get('sheet:tables');
    if (!cur || !cur.at || Date.now() - Date.parse(cur.at) > 6 * 36e5) {
      if (await redis.set('sheet:lock', 1, { nx: true, ex: 900 })) { const t = await readSheet(); await redis.set('sheet:tables', t); sheet = { updated: t.updated, brainrots: t.brainrots.length }; }
    }
  } catch (e) { sheet = String(e.message || e).slice(0, 200); }
  try { await dex(); } catch {} // keep the slash commands' Dex cache warm (Discord wants a reply within 3 s)
  // Backup for the daily Vercel cron: queue a Gameflip price refresh through QStash when prices are over a day old.
  try {
    const gf = await redis.get('mkt:gf');
    const token = env('QSTASH_TOKEN');
    if (token && (!gf || !gf.asof || Date.now() - Date.parse(gf.asof) > 26 * 36e5) && (await redis.set('mkt:gf:queued', 1, { nx: true, ex: 3 * 3600 }))) {
      const base = (env('QSTASH_URL') || 'https://qstash.upstash.io').replace(/\/$/, '');
      await fetch(`${base}/v2/publish/${origin}/api/market?sync=gameflip`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Upstash-Method': 'GET', 'Upstash-Retries': '1' } });
    }
  } catch {}
  return { ok: true, found: found.length, changed, schedule, mine, commands, sheet };
}

// One-time (per command version) setup of the public slash commands and the interactions endpoint.
async function dsend(method, path, body) {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bot ${env('DISCORD_BOT_TOKEN')}`, 'Content-Type': 'application/json', 'User-Agent': 'BrainrotDex (https://brainrotdex.vercel.app, 1.0)' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, j };
}
export async function setupCommands(origin, force) {
  if (!force && String(await redis.get('discord:cmdv')) === CMDV) return { skipped: true };
  if (!force && !(await redis.set('discord:cmdlock', 1, { nx: true, ex: 1800 }))) return { skipped: 'locked' };
  const me = await dget('/applications/@me');
  const cmds = await dsend('PUT', `/applications/${me.id}/commands`, COMMANDS);
  let app = await dsend('PATCH', '/applications/@me', { interactions_endpoint_url: `${origin}/api/interactions`,
    integration_types_config: { 0: { oauth2_install_params: { scopes: ['applications.commands', 'bot'], permissions: '0' } }, 1: { oauth2_install_params: { scopes: ['applications.commands'], permissions: '0' } } } });
  if (!app.ok) app = await dsend('PATCH', '/applications/@me', { interactions_endpoint_url: `${origin}/api/interactions` });
  const out = { at: new Date().toISOString(), commands: cmds.ok ? (cmds.j || []).length : { status: cmds.status, err: cmds.j }, endpoint: app.ok ? 'set' : { status: app.status, err: app.j }, public: me.bot_public };
  await redis.set('discord:cmdSetup', out);
  if (cmds.ok && app.ok) await redis.set('discord:cmdv', CMDV);
  return out;
}

async function qstashOk(req) {
  const cur = env('QSTASH_CURRENT_SIGNING_KEY'), nxt = env('QSTASH_NEXT_SIGNING_KEY');
  const sig = req.headers['upstash-signature'];
  if (!cur || !nxt || !sig) return false;
  const body = typeof req.body === 'string' ? req.body : req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : '';
  try { return await new Receiver({ currentSigningKey: cur, nextSigningKey: nxt }).verify({ signature: sig, body }); } catch { return false; }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!redis) return res.status(503).json({ error: 'storage not configured' });
  const admin = isAdmin(req.headers.authorization);
  const q = req.query || {};
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const origin = `${proto}://${req.headers.host}`;
  try {
    if (q.sync) {
      if (!admin && !(await qstashOk(req))) return res.status(401).json({ error: 'unauthorized' });
      let out;
      try { out = await sync(origin); } catch (e) { out = { ok: false, error: String(e.message || e).slice(0, 300) }; }
      try { if (out.ok === false) await redis.set('discord:lastErr', { at: new Date().toISOString(), msg: out.error || out.reason }); } catch {}
      try { out.health = await runHealth(origin); } catch (e) { out.health = String(e.message || e).slice(0, 200); }
      return res.status(out.error ? 500 : 200).json(out);
    }
    if (q.bot) {
      res.setHeader('Cache-Control', 'public, s-maxage=600');
      const id = (await redis.get('discord:appId')) || (await dget('/applications/@me').then((m) => (redis.set('discord:appId', m.id), m.id)).catch(() => null));
      return res.status(200).json({ ready: String(await redis.get('discord:cmdv')) === CMDV, setup: await redis.get('discord:cmdSetup'), lastSync: await redis.get('discord:lastSync'),
        addToServer: id ? `https://discord.com/oauth2/authorize?client_id=${id}&scope=applications.commands+bot&permissions=0` : null,
        addToApps: id ? `https://discord.com/oauth2/authorize?client_id=${id}&integration_type=1&scope=applications.commands` : null });
    }
    if (!admin) return res.status(401).json({ error: 'unauthorized' });
    if (q.schedule && req.method === 'POST') {
      // Upsert a QStash schedule that calls ?sync=1 every 10 minutes.
      const token = env('QSTASH_TOKEN');
      if (!token) return res.status(503).json({ error: 'qstash not connected' });
      const base = (env('QSTASH_URL') || 'https://qstash.upstash.io').replace(/\/$/, '');
      const r = await fetch(`${base}/v2/schedules/${origin}/api/discord?sync=1`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Upstash-Cron': String(q.cron || '*/10 * * * *'), 'Upstash-Schedule-Id': 'discord-sync', 'Upstash-Retries': '0', 'Upstash-Method': 'POST' } });
      return res.status(r.ok ? 200 : 502).json({ ok: r.ok, qstash: await r.json().catch(() => null) });
    }
    if (q.brand && req.method === 'POST') {
      // One-time: give the bot and its app the Brainrot Dex icon.
      if (!env('DISCORD_BOT_TOKEN')) return res.status(503).json({ error: 'DISCORD_BOT_TOKEN is not set' });
      const img = await fetch(`${origin}/icon-512.png`);
      if (!img.ok) return res.status(502).json({ error: 'icon not found' });
      const uri = 'data:image/png;base64,' + Buffer.from(await img.arrayBuffer()).toString('base64');
      const ban = await fetch(`${origin}/discord-bot-banner.png`);
      const banUri = ban.ok ? 'data:image/png;base64,' + Buffer.from(await ban.arrayBuffer()).toString('base64') : null;
      const out = {};
      for (const [k, path, body] of [['avatar', '/users/@me', banUri ? { avatar: uri, banner: banUri } : { avatar: uri }], ['appIcon', '/applications/@me', { icon: uri }]]) {
        const r = await fetch(API + path, { method: 'PATCH', headers: { Authorization: `Bot ${env('DISCORD_BOT_TOKEN')}`, 'Content-Type': 'application/json', 'User-Agent': 'BrainrotDex (https://brainrotdex.vercel.app, 1.0)' }, body: JSON.stringify(body) });
        out[k] = r.ok ? 'ok' : `${r.status} ${(await r.text()).slice(0, 160)}`;
      }
      return res.status(200).json(out);
    }
    if (q.status) {
      const map = await channels(true);
      const me = await dget('/users/@me');
      return res.status(200).json({ bot: me.username, invite: `https://discord.com/oauth2/authorize?client_id=${me.id}&scope=bot&permissions=66560`, guilds: lastGuilds, channels: map, missing: FEEDS.filter((f) => !map[f]), lastSync: await redis.get('discord:lastSync') });
    }
    if (q.ch) {
      const map = await channels();
      const ch = map[String(q.ch)];
      if (!ch) return res.status(404).json({ error: `no ${q.ch} channel`, available: Object.keys(map) });
      const n = Math.max(1, Math.min(100, parseInt(q.n, 10) || 30));
      const msgs = await dget(`/channels/${ch.id}/messages?limit=${n}`);
      return res.status(200).json({ channel: ch, messages: q.raw ? msgs : msgs.map(simplify) });
    }
    return res.status(400).json({ error: 'use ?status=1, ?ch=<name> or ?sync=1' });
  } catch (e) {
    return res.status(e.code && e.code >= 400 && e.code < 600 ? e.code : 500).json({ error: String(e.message || e) });
  }
}
