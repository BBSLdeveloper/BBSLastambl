// Basic storage handling (load initial data, merge with localStorage, import/export)

const STORAGE_KEY = 'bbslData';

const defaultData = {
  meta: { version: 1, createdAt: new Date().toISOString() },
  rolesOrder: ["POR","DC","B","DD","DS","E","M","C","T","W","A","PC"],
  players: [],
  clubs: [],
  divisions: [
    { id: 'div_a', name: 'Bar Birsa Super League', code: 'A', seasonBase: 400, winterBase: 150, wageCap: 110, rosterMax: 30, porMax: 4, prizes: [150,80,70,60,50,40,30,30] },
    { id: 'div_b', name: 'Mamo’s B League', code: 'B', seasonBase: 300, winterBase: 100, wageCap: 110, rosterMax: 30, porMax: 4, prizes: [50,40,30,20,10,0] }
  ],
  competitions: [
    { id: 'cup_tbakery', name: 'T-Bakery Cup', type: 'cup', prize: 50 },
    { id: 'sup_olympus', name: 'Olympus Supercup', type: 'supercup', prize: 30 }
  ],
  // historical market operations (transfers, loans, swaps)
  marketOperations: [],
  seasons: [],
  transactions: [],
  trophies: [],
  config: { wageCap: 110 }
};

export async function initData() {
  const ls = localStorage.getItem(STORAGE_KEY);
  let data;
  if (ls) {
    data = JSON.parse(ls);
  } else {
    data = structuredClone ? structuredClone(defaultData) : JSON.parse(JSON.stringify(defaultData));
    saveData(data);
  }
  migrateInlineLogosToStaticRefs(data);
  // Ensure we have a canonicalMap (dupId -> origId) computed from roster data
  try {
    buildAndPersistCanonicalMap(data);
  } catch (err) {
    console.warn('Errore durante la costruzione della canonicalMap', err);
  }
  // Regenerate canonical-grouped player events automatically so runtime saves are repaired
  try {
    migratePlayerEvents(data);
  } catch (err) {
    console.warn('Errore durante la migrazione degli eventi giocatore', err);
  }
  // Migrazione struttura bonus legacy -> nuova (trigger, amountPerOccurrence, seasons[]...)
  try { migrateBonuses(data); } catch(e){ console.warn('Migrazione bonus fallita', e); }
  try { const mod = await import('./model.js'); if (mod.syncAllClubBudgets) mod.syncAllClubBudgets(data); } catch(e) {}
  return data;
}

// --- Canonical map helpers -------------------------------------------------
function normalizePlayerName(name) {
  if (!name) return '';
  try {
    // remove diacritics, normalize whitespace and lowercase
    return name.normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
  } catch (e) {
    return name.replace(/\s+/g, ' ').trim().toLowerCase();
  }
}

function rosterEntryTimestamp(r) {
  if (!r) return Infinity;
  // common fields observed: signedAt, addedAt, ts, timestamp
  const candidates = [r.signedAt, r.addedAt, r.ts, r.timestamp, r.addedOn];
  for (const c of candidates) {
    if (!c) continue;
    const t = Date.parse(c);
    if (!isNaN(t)) return t;
    const n = Number(c);
    if (!isNaN(n)) return n;
  }
  return Infinity;
}

function buildAndPersistCanonicalMap(data) {
  if (!data) return;
  data.meta = data.meta || {};

  const players = Array.isArray(data.players) ? data.players : [];
  const clubs = Array.isArray(data.clubs) ? data.clubs : [];

  // collect per-player metadata
  const metaByPid = Object.create(null);
  players.forEach(p => { metaByPid[p.id] = { id: p.id, name: p.name, normName: normalizePlayerName(p.name), earliestRosterTs: Infinity, hasOriginalFlag: false }; });

  // scan rosters to populate earliest timestamp and original flag
  clubs.forEach(c => {
    (c.roster || []).forEach(r => {
      if (!r || !r.playerId) return;
      const pid = r.playerId;
      if (!metaByPid[pid]) metaByPid[pid] = { id: pid, name: '', normName: '', earliestRosterTs: Infinity, hasOriginalFlag: false };
      const ts = rosterEntryTimestamp(r);
      if (ts < (metaByPid[pid].earliestRosterTs || Infinity)) metaByPid[pid].earliestRosterTs = ts;
      if (r.original) metaByPid[pid].hasOriginalFlag = true;
    });
  });

  // group by normalized name
  const groups = Object.create(null);
  Object.values(metaByPid).forEach(m => {
    const key = m.normName || '';
    (groups[key] = groups[key] || []).push(m);
  });

  const canonicalMap = Object.create(null);

  Object.keys(groups).forEach(k => {
    const group = groups[k];
    if (!group || group.length === 0) return;
    // choose canonical: prefer players with original flag (earliest among them), else earliest roster ts, else first
    let canonical = null;
    const originals = group.filter(g => g.hasOriginalFlag);
    if (originals.length > 0) {
      originals.sort((a,b) => (a.earliestRosterTs || Infinity) - (b.earliestRosterTs || Infinity));
      canonical = originals[0];
    } else {
      const withTs = group.filter(g => isFinite(g.earliestRosterTs));
      if (withTs.length > 0) {
        withTs.sort((a,b) => (a.earliestRosterTs || Infinity) - (b.earliestRosterTs || Infinity));
        canonical = withTs[0];
      } else {
        canonical = group[0];
      }
    }
    if (!canonical || !canonical.id) return;
    group.forEach(g => {
      if (!g || !g.id) return;
      canonicalMap[g.id] = canonical.id;
    });
  });

  data.meta.canonicalMap = canonicalMap;
  data.meta.canonicalMapGeneratedAt = new Date().toISOString();
  // persist so other pages/readers will pick it up
  try { saveData(data); } catch (e) { console.warn('Could not save data after canonicalMap generation', e); }
}

// Expose utilities for manual repair/migration
export function rebuildCanonicalMap(data) {
  try { buildAndPersistCanonicalMap(data); return data.meta && data.meta.canonicalMap ? data.meta.canonicalMap : {}; }
  catch(e){ console.warn('rebuildCanonicalMap error', e); return {}; }
}

// Migrate/regen data.meta.playerEvents: authoritative rebuild from transactions, auctionsConfirmed and match lineups
export function migratePlayerEvents(data) {
  if(!data) return {};
  data.meta = data.meta || {};
  const canonicalMap = data.meta.canonicalMap || {};
  const eventsByPid = Object.create(null);

  // helper to push event to canonical id
  const pushEvent = (pid, ev) => {
    const target = canonicalMap[pid] || pid;
    eventsByPid[target] = eventsByPid[target] || [];
    eventsByPid[target].push(ev);
  };

  // from club transactions (include auction purchases AND explicit market transactions referencing playerId)
  (data.clubs||[]).forEach(club => {
    (club.transactions||[]).forEach(tx => {
      if(!tx || !tx.meta) return;
      const pid = tx.meta.playerId || null;
      if (!pid) return;
      // If it's an auction-related transaction, include only when the corresponding auction was CONFIRMED
      if (tx.meta.auction) {
        const phase = tx.meta.auction.phase;
        const year = tx.meta.auction.year;
        const key = `${club.divisionId}::${phase}::${year}`;
        if (!data.meta || !data.meta.auctionsConfirmed || !data.meta.auctionsConfirmed[key]) return; // skip unconfirmed auction purchase
        // Only include if roster marks player as original to avoid duplicates
        const clubObj = data.clubs.find(c=> c.id === club.id);
        const rosterHasOrig = clubObj && Array.isArray(clubObj.roster) && clubObj.roster.some(r=> r.playerId === pid && !!r.original);
        if (!rosterHasOrig) return;
        // If snapshot for this auction already contains the player for this club, prefer snapshot and skip transaction
        const snap = data.meta.auctionsConfirmed && data.meta.auctionsConfirmed[key];
        if (snap && snap.clubs && Array.isArray(snap.clubs[club.id]) && snap.clubs[club.id].some(it=> it.playerId === pid)) {
          return; // snapshot will represent this acquisition
        }
      } else if (tx.meta.type === 'market') {
        // Market transactions referencing a playerId should be included in player events.
        // No additional gating - market ops explicitly change rosters and are authoritative.
      } else {
        return; // ignore other transaction types without player reference
      }
      pushEvent(pid, {
        id: tx.id || ('tx_' + Math.random().toString(36).slice(2,9)),
        type: (tx.meta && tx.meta.type) ? tx.meta.type : 'tx',
        date: tx.date || tx.ts || null,
        meta: Object.assign({}, tx.meta, { clubId: club.id }),
        amount: tx.amount
      });
    });
  });

  // from auctionsConfirmed snapshots
  const confirmed = data.meta.auctionsConfirmed || {};
  Object.keys(confirmed).forEach(key => {
    const snap = confirmed[key];
    const when = snap && snap.confirmedAt ? snap.confirmedAt : null;
    if (snap && snap.clubs) {
      Object.entries(snap.clubs).forEach(([clubId, arr]) => {
        if (!Array.isArray(arr)) return;
        arr.forEach(it => {
          if (it && it.playerId) {
              // Only include snapshot if the club's roster marks this player as ORIGINAL
              const clubObj = data.clubs.find(c=> c.id === clubId);
              const rosterHasOrig = clubObj && Array.isArray(clubObj.roster) && clubObj.roster.some(r=> r.playerId === it.playerId && !!r.original);
              if (!rosterHasOrig) return;
              pushEvent(it.playerId, {
                id: `snap_${key}_${clubId}_${it.playerId}`,
                type: 'snapshot',
                date: when,
                meta: { clubId, purchasePrice: it.purchasePrice, wage: it.wage }
              });
            }
        });
      });
    }
  });

  // NOTE: Do NOT generate generic roster-derived events here. Auction insertions are captured
  // via data.meta.auctionsConfirmed snapshots and purchases via club.transactions (filtered
  // above to only include confirmed auctions). This avoids showing unconfirmed/temporary
  // roster entries in player career histories.

  // attach match-level events (goals/appearances) grouped by playerId -> canonical
  const matches = Object.values(data.meta.matches || {}).filter(Boolean);
  matches.forEach(m=>{
    ['home','away'].forEach(side=>{
      const lu = (m.lineups && m.lineups[side]) || { starters:[], bench:[] };
      (lu.starters||[]).forEach(s=>{ if(s && s.playerId){
          const clubId = (side === 'home') ? m.homeClubId : m.awayClubId;
          const clubObj = data.clubs.find(c=> c.id === clubId);
          const rosterHasOrig = clubObj && Array.isArray(clubObj.roster) && clubObj.roster.some(r=> {
            if(r.playerId !== s.playerId || !r.original) return false;
            // only attribute match events if the player was signed at or before the match date
            if(!r.signedAt) return true; // conservative: if no timestamp assume present
            try{ const sigTs = Date.parse(r.signedAt); const matchTs = m.date ? Date.parse(m.date) : null; if(matchTs && !isNaN(sigTs)) return sigTs <= matchTs; } catch(e){}
            return true;
          });
          if (rosterHasOrig) pushEvent(s.playerId, { id: `match_${m.id}_${s.playerId}`, type:'match', date: m.date || null, meta:{ matchId: m.id, compId: m.compId, side, aVoto: s.aVoto, voteTotal: s.voteTotal, bonuses: s.bonuses } });
        } });
      (lu.bench||[]).forEach(b=>{ if(b && b.playerId){
          const clubId = (side === 'home') ? m.homeClubId : m.awayClubId;
          const clubObj = data.clubs.find(c=> c.id === clubId);
          const rosterHasOrig = clubObj && Array.isArray(clubObj.roster) && clubObj.roster.some(r=> {
            if(r.playerId !== b.playerId || !r.original) return false;
            if(!r.signedAt) return true;
            try{ const sigTs = Date.parse(r.signedAt); const matchTs = m.date ? Date.parse(m.date) : null; if(matchTs && !isNaN(sigTs)) return sigTs <= matchTs; } catch(e){}
            return true;
          });
          if (rosterHasOrig) pushEvent(b.playerId, { id: `match_${m.id}_${b.playerId}`, type:'match', date: m.date || null, meta:{ matchId: m.id, compId: m.compId, side, aVoto: b.aVoto, voteTotal: b.voteTotal, bonuses: b.bonuses } });
        } });
    });
  });

  // normalize & sort events by date and assign into data.meta.playerEvents
  data.meta.playerEvents = data.meta.playerEvents || {};
  Object.keys(eventsByPid).forEach(pid => {
    const arr = eventsByPid[pid].map(e=>({ ...e, _ts: e.date ? (new Date(e.date)).getTime() : 0 }));
    arr.sort((a,b)=> (b._ts||0) - (a._ts||0));
    // remove internal _ts before saving
    arr.forEach(x=> delete x._ts);
    data.meta.playerEvents[pid] = arr;
  });
  data.meta.playerEventsGeneratedAt = new Date().toISOString();
  try {
    // non-destructive backup: store previous bbslData under a timestamped backup key
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const backupKey = STORAGE_KEY + '.backup.' + (new Date()).toISOString().replace(/[:.]/g,'-');
        try { localStorage.setItem(backupKey, raw); } catch(e) { /* ignore backup failures */ }
      }
    } catch(_){ /* ignore backup failures */ }
    saveData(data);
  } catch(e){ console.warn('Could not save data after migratePlayerEvents', e); }
  return data.meta.playerEvents;
}


function migrateInlineLogosToStaticRefs(data){
  if(!data) return;
  let changed=false;
  (data.clubs||[]).forEach(c => {
    if(c.logo && /^data:/i.test(c.logo)) {
      console.warn('Logo inline (dataURL) rilevato per club', c.name, '– sostituire con file in media/ e aggiornare path');
      // Manteniamo per compat ma l'utente verrà avvisato nell'UI (modal). Non lo cancelliamo per non perdere immagine.
    }
  });
  const metaComps = data.meta?.competitions || {};
  Object.keys(metaComps).forEach(id => {
    const cc = metaComps[id];
    if(cc.logo && /^data:/i.test(cc.logo)) { console.warn('Logo inline (dataURL) competizione', id); }
    if(cc.trophy && /^data:/i.test(cc.trophy)) { console.warn('Trophy inline (dataURL) competizione', id); }
  });
  if(changed) saveData(data);
}

// Normalizza bonus legacy in nuova struttura:
//   { kind:'salvezza', amount: X, season: 2027 } -> { trigger:'salvezza', amountPerOccurrence:X, seasons:[2027], maxOccurrences:1, paidOccurrences:[] }
//   Gestione array o object generico, non modifica già conformi.
function migrateBonuses(data){
  if(!data) return;
  let touched=false;
  (data.marketOperations||[]).forEach(op => {
    if(!op || !op.bonuses) return;
    const raw = op.bonuses;
    let arr;
    if(Array.isArray(raw)) arr = raw; else if(typeof raw==='object') arr = Object.entries(raw).map(([k,v])=>({ key:k, ...(v||{}) })); else return;
    const migrated = arr.map(b => {
      if(!b || typeof b!=='object') return b;
      if(b.trigger || b.amountPerOccurrence || b.seasons) return b; // already new style
      const trigger = b.kind || b.key || 'bonus';
      if(['salvezza','promozione','vittoria','presenze'].includes(trigger)){
        const season = b.season || b.year || null;
        return {
          trigger,
            amountPerOccurrence: b.amount!=null? b.amount : b.value,
            seasons: season? [season] : (b.seasons? b.seasons.slice():[]),
            maxOccurrences: (season?1: (b.seasons? b.seasons.length : undefined)),
            paidOccurrences: Array.isArray(b.paidOccurrences)? b.paidOccurrences.slice():[],
            mode: b.mode, // per "presenze" / altri
            count: b.count
        };
      }
      return b;
    });
    // se almeno uno migrato -> salva
    if(migrated.some((m,i)=> m!==arr[i])){
      op.bonuses = migrated;
      touched=true;
    }
  });
  if(touched) try { saveData(data); } catch(e){}
}

export function resetToDefault() {
  const data = structuredClone ? structuredClone(defaultData) : JSON.parse(JSON.stringify(defaultData));
  saveData(data);
  return data;
}

export function saveData(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

export function exportData(data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bbsl-savegame.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

export function importData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async e => {
      try {
        const parsed = JSON.parse(e.target.result);
        saveData(parsed);
        try { const mod = await import('./model.js'); if (mod.syncAllClubBudgets) mod.syncAllClubBudgets(parsed); } catch(err) {}
        resolve(parsed);
      } catch (err) { reject(err); }
    };
    reader.onerror = reject;
    reader.readAsText(file);
  });
}
