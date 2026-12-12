(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  const PREFIX = 'pcwr-shinyJournal.v1.';
  const PRIORITY = { unknown: 0, missed: 1, caught: 2 };

  function validUid(uid) {
    return typeof uid === 'string' && /^[0-9a-z]{8,14}$/.test(uid);
  }

  function loadAll() {
    const out = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(PREFIX)) continue;
        try {
          out[key.slice(PREFIX.length)] = JSON.parse(localStorage.getItem(key));
        } catch {}
      }
    } catch {}
    return out;
  }

  function writeRows(rows) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (
        !validUid(row?.uid) ||
        !Number.isSafeInteger(row.species) ||
        row.species <= 0 ||
        !Number.isSafeInteger(row.at) ||
        !PRIORITY.hasOwnProperty(row.status)
      ) {
        continue;
      }
      const key = PREFIX + row.uid;
      let old = null;
      try {
        old = JSON.parse(localStorage.getItem(key) || 'null');
      } catch {}
      if (
        !old ||
        (old.species === row.species &&
          PRIORITY[old.status] < PRIORITY[row.status])
      ) {
        localStorage.setItem(
          key,
          JSON.stringify({
            species: row.species,
            at: row.at,
            status: row.status,
          }),
        );
      }
    }
  }

  function dayKey(ts) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function listByDay(day, opts = {}) {
    const all = loadAll();
    const rows = [];
    for (const [uid, row] of Object.entries(all)) {
      if (!row || dayKey(row.at) !== day) continue;
      if (opts.missedOnly && row.status !== 'missed') continue;
      rows.push({
        uid,
        ...row,
        name: PCWR.bridge.monName(row.species),
        sprite: PCWR.bridge.spriteUrl(row.species, true),
      });
    }
    rows.sort((a, b) => b.at - a.at);
    return rows;
  }

  function observeTick() {
    try {
      const N = PCWR.bridge.ns();
      const S = N?.Game?.S;
      const adv = S?.adv;
      if (!S || !adv) return;
      if (adv.tower || adv.league || adv.event || adv.zone) return;
      const battle = adv.battle;
      if (
        !battle ||
        !['wild', 'static'].includes(battle.kind) ||
        battle.raid ||
        battle.megaRaid ||
        battle.elite ||
        battle.event
      ) {
        return;
      }
      const rows = [];
      for (const mon of battle.enemies || []) {
        if (!mon?.shiny || !validUid(mon.uid)) continue;
        const generated = parseInt(String(mon.uid).slice(0, 8), 36);
        const at =
          generated > 1577836800000 && generated <= Date.now()
            ? generated
            : Date.now();
        let status = 'unknown';
        if (mon.caught || S.dex?.[mon.id]) status = 'caught';
        rows.push({
          uid: mon.uid,
          species: mon.id | 0,
          at,
          status,
        });
      }
      if (rows.length) writeRows(rows);
    } catch {}
  }

  let timer = null;
  function startObserver() {
    if (timer) return;
    observeTick();
    timer = setInterval(observeTick, 1500);
  }

  function stopObserver() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  PCWR.predictJournal = {
    loadAll,
    writeRows,
    listByDay,
    dayKey,
    startObserver,
    stopObserver,
    observeTick,
  };
})();
