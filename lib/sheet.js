// Reads STB Hub's public "Steal the Brainrot - Leaks" Google Sheet (CSV exports) and turns it into the app's odds tables.
// Pure data: no images (the strict image rule still applies to new brainrots, which are only reported here).
const ID = '13zEUK0GyLtpD_CyBVpSuxe62LbLN_2K0aIGcjUssjkY';
const TABS = { all: 1330778928, admin: 798571326, wheel: 682976902, guaranteed: 410549995, types: 176734738, traits: 622913194 };
export const SHEET_URL = `https://docs.google.com/spreadsheets/d/${ID}/htmlview`;

function parseCSV(t) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const fl = (x) => { const v = parseFloat(String(x ?? '').replace('%', '').replace(/^x/i, '').trim()); return Number.isFinite(v) ? v : null; };
const cell = (r, j) => String((r && r[j]) || '').trim();
function col(R, nc, vc, start, skip = []) {
  const out = [];
  for (let i = start; i < R.length; i++) { const n = cell(R[i], nc), v = fl(cell(R[i], vc)); if (n && v != null && !skip.includes(n)) out.push([n, v]); }
  return out;
}
const money = (v) => { v = String(v).replace(/[$,\s]/g, ''); const m = v.match(/^([\d.]+)(K|M|B|T|Qa|Qi)?$/); if (!m) return null; return +m[1] * ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12, Qa: 1e15, Qi: 1e18 }[m[2]] || 1); };
const RAR = { common: 'common', rare: 'rare', epic: 'epic', legendary: 'legendary', mythic: 'mythic', 'brainrot god': 'god', secret: 'secret', eternal: 'eternal', absolute: 'absolute', goat: 'goat' };

export async function readSheet() {
  const get = async (gid) => { const r = await fetch(`https://docs.google.com/spreadsheets/d/${ID}/export?format=csv&gid=${gid}`, { redirect: 'follow' }); if (!r.ok) throw new Error(`sheet tab ${gid}: ${r.status}`); return parseCSV(await r.text()); };
  const [ALL, A, W, G, T, TR] = await Promise.all([TABS.all, TABS.admin, TABS.wheel, TABS.guaranteed, TABS.types, TABS.traits].map(get));
  const updated = (ALL.flat().find((x) => /Last updated/i.test(x)) || '').replace(/.*Last updated\s*:\s*/i, '').trim();

  // Admin Machine: brainrot pool (cols 2/4), events (6/8), boosts (10/12), trait counts (6/8) and traits (10/12) further down
  const first = A.findIndex((r) => cell(r, 2) === 'Brainrot Name');
  const tci = A.findIndex((r) => cell(r, 6) === 'Trait Count');
  if (first < 0 || tci < 0) throw new Error('admin tab layout changed');
  const admin = {
    note: "Rolls one brainrot (level 200–300), one event, one boost and 4–10 traits. Odds from STB Hub's leak sheet.",
    brainrots: col(A, 2, 4, first + 1),
    events: col(A, 6, 8, first).filter(([n]) => !/^\d+$/.test(n) && n !== 'Trait Count').slice(0, 20).filter((x, i, a) => a.findIndex((y) => y[0] === x[0]) === i),
    boosts: col(A, 10, 12, first).filter(([n]) => /^(\+\d+ Luck Level|\d+x )/.test(n)).map(([n, v]) => [n.replace(/(\d)x /, '$1× '), v]),
    traitCounts: col(A, 6, 8, tci + 1).filter(([n]) => /^\d+$/.test(n)).map(([n, v]) => [+n, v]),
    traits: col(A, 10, 12, tci + 1).filter(([n]) => n !== 'Traits'),
  };
  admin.events = admin.events.filter(([n]) => !admin.traitCounts.length || !/^\d+$/.test(n));

  const wheel = []; for (const r of W) { const c = r.map((x) => x.trim()).filter(Boolean); if (c.length >= 2 && fl(c[1]) != null && c[0] !== 'Name') wheel.push([c[0].replace(/\*\*/g, ''), fl(c[1])]); }

  const gi = G.findIndex((r) => /^LUCK TIER/.test(cell(r, 2)));
  const guaranteed = gi < 0 ? [] : [2, 6, 10].map((nc) => [cell(G[gi], nc).replace(/LUCK TIER/i, 'Luck tier').replace(/ TO /i, '–'), col(G, nc, nc + 2, gi + 1, ['Brainrot Name'])]).filter(([t, L]) => t && L.length);
  const guaranteedNote = (G.flat().find((x) => /chance it's an Eternal/i.test(x)) || '').trim();

  const hi = T.findIndex((r) => cell(r, 1) === 'Type');
  const H = {}; (T[hi] || []).forEach((x, j) => { if (j >= 3 && x.trim()) H[j] = x.trim(); });
  const mult = {}; Object.entries(H).forEach(([j, t]) => { const v = fl(cell(T[hi + 1], +j)); if (v) mult[t === 'Muertos' ? 'Día de Muertos' : t] = v; });
  const mutRates = [];
  for (const r of T.slice(hi + 2)) {
    const nm = cell(r, 1); if (!nm || nm.startsWith('Other events ->')) continue;
    if (nm.startsWith('Other events')) { mutRates.push(['Any other event', "40% Default · 15% Gold · 10% Diamond · 35% the event's own type"]); continue; }
    const parts = Object.entries(H).map(([j, t]) => { const v = fl(cell(r, +j)); return v ? `${v}% ${t}` : null; }).filter(Boolean);
    if (parts.length) mutRates.push([nm.replace('Guarenteed', 'guaranteed').replace(/\bEvent\b/, 'event'), parts.join(' · ')]);
  }

  const traitRates = {}; for (const r of TR) { const c = r.map((x) => x.trim()).filter(Boolean); if (c.length >= 2 && fl(c[1]) != null) traitRates[c[0].replace(/\*\*/g, '').replace(/^Firework$/, 'Fireworks')] = fl(c[1]); }

  // ALL BRAINROTS: rarity column carries down; name col 2, base income col 4, price col 5
  const brainrots = []; let rar = null;
  for (const r of ALL.slice(8)) { const n = cell(r, 2); if (cell(r, 1)) rar = RAR[cell(r, 1).toLowerCase()] || rar; if (n && rar) brainrots.push({ name: n, r: rar, income: money(cell(r, 4)), cost: money(cell(r, 5)) }); }

  if (admin.brainrots.length < 5 || !wheel.length || !Object.keys(mult).length || brainrots.length < 100) throw new Error('sheet looked incomplete; nothing changed');
  return { updated, at: new Date().toISOString(), src: SHEET_URL, admin, wheel, guaranteed, guaranteedNote, mutRates, mult, traitRates, brainrots };
}
