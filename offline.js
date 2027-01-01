// Homestead offline: lets the apps work with no signal.
//
// Wraps the Supabase client each app makes, so the apps themselves hardly
// change:
//  - everything an app loads is kept on the phone (IndexedDB), and shown
//    from there when there's no connection;
//  - anything added, changed or deleted with no connection is saved on the
//    phone straight away, shown as if it had been saved, and sent in order
//    once the connection is back;
//  - you stay logged in while offline.
// window.hsSync tells the page whether it's online, syncing or offline.
//
// The same file is in every app's repo (keeper, fuel, todo, gift, home):
// change it in one and copy it to the others.
(function(){
  'use strict';
  const S = window.supabase;
  if(!S || typeof S.createClient !== 'function' || S.__hsOffline) return;
  S.__hsOffline = true;
  const script = document.currentScript;
  const showBanner = !(script && script.dataset.banner === 'off');

  const OUTBOX = 'hsOutbox', ERRORS = 'hsSyncErrors', LAST = 'hsLastSync', USER = 'hsOfflineUser', FILLED = 'hsFilledAt';
  // Supabase sends at most this many rows at once.
  const MAX_ROWS = 1000;
  // Tables whose rows are keyed by something other than "id".
  const PK = {
    todo_settings: 'owner_id', sales_settings: 'owner_id', livestock_sales_settings: 'owner_id',
    holding_movements_settings: 'owner_id', purchases_settings: 'owner_id',
    homestead_notification_settings: 'user_id', homestead_apps: 'user_id', keeper_prefs: 'user_id',
    homestead_profiles: 'user_id'
  };
  // Refreshed every time an app opens online, so not worth sending later.
  const SKIP_OFFLINE = ['profiles'];
  // Changes that need the server's answer there and then (a username might
  // be taken; a friend request goes to someone else): never saved for later.
  const ONLINE_ONLY = ['homestead_profiles', 'homestead_friends', 'homestead_blocks'];
  const OPS = ['select', 'insert', 'update', 'upsert', 'delete'];
  const FILTERS = ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'is'];
  const READ_TIMEOUT = 9000, WRITE_TIMEOUT = 20000, RPC_TIMEOUT = 15000;

  // ---------- small helpers ----------
  const ls = {
    get(k, d){ try{ const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch(e){ return d; } },
    set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); } catch(e){} },
    del(k){ try{ localStorage.removeItem(k); } catch(e){} }
  };
  const copy = o => o == null ? o : JSON.parse(JSON.stringify(o));
  function uuid(){
    if(window.crypto && crypto.randomUUID) return crypto.randomUUID();
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  // A failed connection (not an error from the database itself).
  function isNetErr(e){
    if(!e) return false;
    if(e.code === 'HS_OFFLINE' || e.code === 'HS_TIMEOUT') return true;
    if(e.code) return false;
    return /fetch|network|load failed|abort|timed? ?out|offline|connection|internet/i.test(String(e.message || ''));
  }
  // Errors worth trying again later rather than giving up on.
  function isRetry(e){
    return isNetErr(e) || (e && (e.code === 'PGRST301' || e.code === 'PGRST303' || /JWT|token/i.test(String(e.message || ''))));
  }
  const timeoutAfter = ms => new Promise(res => setTimeout(() => res({ data: null,
    error: { code: 'HS_TIMEOUT', message: "Couldn't reach the server in time. Check your connection and try again.", details: '', hint: '' } }), ms));
  const offlineError = msg => ({ code: 'HS_OFFLINE', message: msg || "You're offline. Try again once you're back online.", details: '', hint: '' });

  // ---------- the copy kept on the phone ----------
  // tables[name] = { rowKey: row }, plus tables.__q for results that had no
  // row keys (kept whole, by query).
  let tables = {};
  let idb = null;
  const dirty = new Set();
  let saveTimer = null;

  function openIdb(){
    return new Promise(res => {
      try{
        const r = indexedDB.open('homestead-offline', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('tables');
        r.onsuccess = () => res(r.result);
        r.onerror = () => res(null);
        r.onblocked = () => res(null);
      } catch(e){ res(null); }
    });
  }
  async function loadStore(){
    idb = await Promise.race([openIdb(), new Promise(r => setTimeout(() => r(null), 2500))]);
    if(idb){
      // A phone's storage can stop answering (seen after the app sits in the
      // background), so don't let reading the copy hold up every query.
      await Promise.race([new Promise(res => setTimeout(res, 2500)), new Promise(res => {
        try{
          const rq = idb.transaction('tables').objectStore('tables').openCursor();
          rq.onsuccess = () => { const c = rq.result; if(c){ tables[c.key] = c.value; c.continue(); } else res(); };
          rq.onerror = () => res();
        } catch(e){ res(); }
      })]);
    }
    // Changes still waiting to be sent are shown even if the copy on the
    // phone didn't get saved before the app closed.
    outbox().forEach(applyOp);
  }
  function markDirty(name){
    dirty.add(name);
    if(!saveTimer) saveTimer = setTimeout(saveStore, 60);
  }
  function saveStore(){
    saveTimer = null;
    if(!idb || !dirty.size) return;
    try{
      const st = idb.transaction('tables', 'readwrite').objectStore('tables');
      dirty.forEach(n => { if(tables[n]) st.put(tables[n], n); else st.delete(n); });
    } catch(e){}
    dirty.clear();
  }
  addEventListener('pagehide', saveStore);
  document.addEventListener('visibilitychange', () => { if(document.hidden) saveStore(); });

  function clearAll(){
    Object.keys(tables).forEach(markDirty);
    tables = {};
    try{ if(idb) idb.transaction('tables', 'readwrite').objectStore('tables').clear(); } catch(e){}
    dirty.clear();
    ls.del(OUTBOX); ls.del(ERRORS); ls.del(LAST); ls.del(USER); ls.del(FILLED);
    emit();
  }

  function keyOf(table, row){
    const pk = PK[table] || 'id';
    return row && row[pk] != null ? String(row[pk]) : null;
  }
  function table(name){ return tables[name] || (tables[name] = {}); }

  // ---------- reading the copy ----------
  function cmp(a, b){
    if(a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1;
    const num = v => typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v));
    if(num(a) && num(b)) return Number(a) - Number(b);
    const x = String(a), y = String(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  function matches(row, filters){
    return filters.every(([m, col, v]) => {
      const x = row[col];
      switch(m){
        case 'eq': return x != null && String(x) === String(v);
        case 'neq': return x != null && String(x) !== String(v);
        case 'in': return x != null && (v || []).map(String).includes(String(x));
        case 'gt': return x != null && cmp(x, v) > 0;
        case 'gte': return x != null && cmp(x, v) >= 0;
        case 'lt': return x != null && cmp(x, v) < 0;
        case 'lte': return x != null && cmp(x, v) <= 0;
        case 'is': return v === null ? x == null : x === v;
      }
      return false;
    });
  }
  function project(row, cols){
    if(!cols || cols.trim() === '*') return { ...row };
    const out = {};
    cols.split(',').map(c => c.trim()).filter(Boolean).forEach(c => { out[c] = row[c] === undefined ? null : row[c]; });
    return out;
  }

  // What a chain of calls like .from(t).select('*').eq(...).order(...) asks for.
  function parse(name, chain){
    const q = { table: name, op: null, args: [], ret: false, cols: '*', filters: [], orders: [], limit: null, single: false, maybe: false, ok: true };
    for(const [m, a] of chain){
      if(!q.op && OPS.includes(m)){ q.op = m; q.args = a; if(m === 'select') q.cols = a[0] || '*'; continue; }
      if(m === 'select'){ q.ret = true; q.cols = a[0] || '*'; continue; }
      if(FILTERS.includes(m)){ q.filters.push([m, a[0], a[1]]); continue; }
      if(m === 'match'){ Object.entries(a[0] || {}).forEach(([k, v]) => q.filters.push(['eq', k, v])); continue; }
      if(m === 'order'){ q.orders.push([a[0], a[1] || {}]); continue; }
      if(m === 'limit'){ q.limit = a[0]; continue; }
      if(m === 'single'){ q.single = true; continue; }
      if(m === 'maybeSingle'){ q.maybe = true; continue; }
      if(m === 'throwOnError' || m === 'returns') continue;
      q.ok = false;   // something this can't work out on the phone
    }
    return q;
  }
  function shape(q, rows){
    if(q.single){
      if(rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: '', hint: '' }, status: 406 };
      return { data: rows[0], error: null, status: 200 };
    }
    if(q.maybe){
      if(rows.length > 1) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: '', hint: '' }, status: 406 };
      return { data: rows[0] || null, error: null, status: 200 };
    }
    return { data: rows, error: null, status: 200 };
  }
  const sigOf = (name, chain) => name + ' ' + JSON.stringify(chain);

  function readCopy(q, chain){
    if(!q.ok) return { data: null, error: offlineError() };
    const kept = tables.__q && tables.__q[sigOf(q.table, chain)];
    if(kept) return { data: copy(kept), error: null, status: 200, offline: true };
    if(!tables[q.table]) return { data: null, error: offlineError("You're offline, and this hasn't been opened on this device yet.") };
    let rows = Object.values(tables[q.table]).filter(r => matches(r, q.filters));
    if(q.orders.length){
      rows.sort((a, b) => {
        for(const [col, o] of q.orders){
          const asc = o.ascending !== false;
          const nullsFirst = o.nullsFirst != null ? o.nullsFirst : !asc;
          if(a[col] == null || b[col] == null){
            if(a[col] == null && b[col] == null) continue;
            return (a[col] == null) === nullsFirst ? -1 : 1;
          }
          const c = cmp(a[col], b[col]);
          if(c) return asc ? c : -c;
        }
        return 0;
      });
    }
    if(q.limit != null) rows = rows.slice(0, q.limit);
    const res = shape(q, rows.map(r => project(r, q.cols)));
    res.offline = true;
    return res;
  }

  // Keep what the database sent back.
  function remember(q, chain, data){
    const rows = Array.isArray(data) ? data : (data ? [data] : []);
    if(rows.some(r => !keyOf(q.table, r))){
      // No row keys (e.g. only some columns): keep the whole answer.
      const t = table('__q'); t[sigOf(q.table, chain)] = copy(data); markDirty('__q');
      return;
    }
    const t = table(q.table);
    const seen = new Set();
    for(const r of rows){
      const k = keyOf(q.table, r);
      seen.add(k);
      t[k] = q.cols.trim() === '*' ? copy(r) : { ...(t[k] || {}), ...copy(r) };
    }
    // Rows that should have come back but didn't have been deleted elsewhere
    // (unless the answer was cut short at Supabase's limit).
    if(q.ok && q.limit == null && rows.length < MAX_ROWS){
      for(const [k, r] of Object.entries(t)) if(!seen.has(k) && matches(r, q.filters)) delete t[k];
    }
    markDirty(q.table);
  }

  // ---------- changes ----------
  // Inserts get their ids here, so a change sent twice can't be added twice.
  function withIds(name, rows){
    if(PK[name]) return rows;
    return rows.map(r => r.id ? r : { id: uuid(), ...r });
  }
  // Make a change to the copy on the phone. Returns the rows it touched.
  function applyOp(op){
    const t = table(op.table);
    const now = new Date(op.at || Date.now()).toISOString();
    const touched = [];
    if(op.op === 'insert'){
      for(const r of op.rows){
        const k = keyOf(op.table, r) || '~' + uuid();
        t[k] = { created_at: now, ...(t[k] || {}), ...copy(r) };
        touched.push(t[k]);
      }
    } else if(op.op === 'upsert'){
      const by = op.opts && op.opts.onConflict ? op.opts.onConflict.split(',').map(s => s.trim()) : [PK[op.table] || 'id'];
      for(const r of op.rows){
        let k = Object.keys(t).find(key => by.every(c => r[c] != null && String(t[key][c]) === String(r[c])));
        if(!k) k = keyOf(op.table, r) || '~' + by.map(c => r[c]).join('|');
        t[k] = { ...(t[k] || { created_at: now }), ...copy(r) };
        touched.push(t[k]);
      }
    } else if(op.op === 'update'){
      for(const r of Object.values(t)) if(matches(r, op.filters)){ Object.assign(r, copy(op.patch)); touched.push(r); }
    } else if(op.op === 'delete'){
      for(const [k, r] of Object.entries(t)) if(matches(r, op.filters)){ touched.push(r); delete t[k]; }
    }
    markDirty(op.table);
    return touched;
  }
  // An upsert or update that wouldn't change anything already saved.
  function unchanged(op){
    const t = tables[op.table];
    if(!t) return false;
    const same = (row, patch) => Object.entries(patch).every(([k, v]) => JSON.stringify(row[k]) === JSON.stringify(v));
    if(op.op === 'upsert'){
      const by = op.opts && op.opts.onConflict ? op.opts.onConflict.split(',').map(x => x.trim()) : [PK[op.table] || 'id'];
      return op.rows.every(r => Object.values(t).some(x => by.every(c => r[c] != null && String(x[c]) === String(r[c])) && same(x, r)));
    }
    if(op.op === 'update'){
      const hit = Object.values(t).filter(r => matches(r, op.filters));
      return hit.length > 0 && hit.every(r => same(r, op.patch));
    }
    return false;
  }
  function opFrom(q){
    const op = { id: uuid(), at: Date.now(), table: q.table, op: q.op, filters: q.filters };
    if(q.op === 'insert' || q.op === 'upsert'){
      const p = q.args[0];
      op.rows = Array.isArray(p) ? p : [p];
      op.opts = q.args[1] || null;
    }
    if(q.op === 'update') op.patch = q.args[0];
    return op;
  }

  // ---------- sending ----------
  const outbox = () => ls.get(OUTBOX, []);
  const errors = () => ls.get(ERRORS, []);
  let realFrom = null;
  let offlineSince = null;      // when a connection last failed
  let syncing = false;
  let shownFromCopy = false;    // something was shown from the copy
  let backOnline = false;

  function build(name, chain){
    let b = realFrom(name);
    for(const [m, a] of chain) b = b[m](...a);
    return b;
  }
  async function send(builder, ms){
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl && setTimeout(() => ctl.abort(), ms);
    try{
      // No retrying inside Supabase: a failed connection falls back to the copy.
      if(typeof builder.retry === 'function') builder = builder.retry(false);
      if(ctl && typeof builder.abortSignal === 'function') builder = builder.abortSignal(ctl.signal);
      // Also stop waiting if Supabase never starts the request (say it's
      // stuck waiting for the login): a read then falls back to the copy, and
      // a change is kept on the phone and sent later (a repeat that already
      // arrived counts as sent), rather than "Saving…" for ever.
      return await Promise.race([builder, timeoutAfter(ms + 1000)]);
    } catch(e){
      return { data: null, error: { message: String((e && e.message) || e), code: '' } };
    } finally { if(timer) clearTimeout(timer); }
  }
  function opChain(op){
    const chain = [];
    if(op.op === 'insert') chain.push(['insert', [op.rows]]);
    else if(op.op === 'upsert') chain.push(['upsert', op.opts ? [op.rows, op.opts] : [op.rows]]);
    else if(op.op === 'update') chain.push(['update', [op.patch]]);
    else chain.push(['delete', []]);
    op.filters.forEach(([m, c, v]) => chain.push([m, [c, v]]));
    return chain;
  }

  function wentOffline(){
    if(!offlineSince) offlineSince = Date.now();
    startProbe();
    emit();
  }
  function cameOnline(){
    const was = offlineSince;
    offlineSince = null;
    stopProbe();
    fillAll(true);
    if(was && shownFromCopy){
      backOnline = true;
      setTimeout(() => { backOnline = false; emit(); }, 30000);
    }
    if(!outbox().length) ls.set(LAST, Date.now());
    emit();
    if(outbox().length) flush();
  }
  // Once a connection has failed, use the copy until a check finds the
  // connection is back, rather than making every screen wait for a timeout.
  // A request taking more than a few seconds: most likely a weak signal.
  // The page shows "Weak signal" until it's done, so "Saving…" doesn't
  // look stuck.
  const SLOW_AFTER = 5000;
  const waiting = new Map();   // request -> 'save' | 'wait' | 'load'
  let slowTimer = null, slow = null, waitN = 0;
  function slowCheck(){
    slowTimer = null;
    const kinds = [...waiting.values()];
    const was = slow;
    slow = ['save', 'wait', 'load'].find(x => kinds.includes(x)) || null;
    if(slow !== was) emit();
  }
  async function timed(kind, p){
    const k = ++waitN;
    waiting.set(k, kind);
    if(!slowTimer && !slow) slowTimer = setTimeout(slowCheck, SLOW_AFTER);
    try{ return await p; }
    finally{
      waiting.delete(k);
      if(!waiting.size){ if(slowTimer){ clearTimeout(slowTimer); slowTimer = null; } if(slow){ slow = null; emit(); } }
      else if(slow) slowCheck();
    }
  }
  function probablyOffline(){
    return navigator.onLine === false || offlineSince != null;
  }

  let flushing = null;
  function flush(){
    if(flushing) return flushing;
    if(!outbox().length) return Promise.resolve();
    flushing = (async () => {
      syncing = true; emit();
      while(true){
        const box = outbox();
        if(!box.length) break;
        const op = box[0];
        const res = await timed('save', send(build(op.table, opChain(op)), WRITE_TIMEOUT));
        if(isRetry(res.error)){ wentOffline(); break; }
        // Sent (a repeat of one that already arrived counts as sent).
        if(res.error && res.error.code !== '23505'){
          const errs = errors();
          errs.push({ at: Date.now(), table: op.table, op: op.op, message: res.error.message });
          ls.set(ERRORS, errs.slice(-20));
        }
        ls.set(OUTBOX, outbox().filter(o => o.id !== op.id));
        emit();
      }
      syncing = false;
      if(!outbox().length && !offlineSince){ ls.set(LAST, Date.now()); }
    })().finally(() => { flushing = null; syncing = false; emit(); });
    return flushing;
  }

  // Checking whether the connection is back, every 15 seconds while offline.
  let probeTimer = null, projectUrl = '', projectKey = '';
  function startProbe(){ if(!probeTimer) probeTimer = setInterval(probe, 15000); }
  function stopProbe(){ if(probeTimer){ clearInterval(probeTimer); probeTimer = null; } }
  async function probe(){
    if(navigator.onLine === false) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try{
      const r = await fetch(projectUrl + '/auth/v1/health', { headers: { apikey: projectKey }, signal: ctl.signal, cache: 'no-store' });
      if(r.status < 500) cameOnline();
    } catch(e){ /* still offline */ }
    finally { clearTimeout(timer); }
  }
  addEventListener('online', probe);
  addEventListener('offline', wentOffline);
  document.addEventListener('visibilitychange', () => { if(!document.hidden && (offlineSince || outbox().length)) probe(); });

  // ---------- running a query ----------
  let ready = null;
  async function run(name, chain){
    await ready;
    const q = parse(name, chain);
    if(!q.op) return { data: null, error: { message: 'No query', code: 'HS' } };
    if(q.op === 'select'){
      if(!probablyOffline()){
        if(outbox().length) await flush();
        if(!outbox().length){
          const res = await timed('load', send(build(name, chain), READ_TIMEOUT));
          if(!isNetErr(res.error)){
            if(offlineSince) cameOnline();
            if(!res.error){ remember(q, chain, res.data); ls.set(LAST, Date.now()); emit(); }
            return res;
          }
          wentOffline();
        }
      }
      const res = readCopy(q, chain);
      if(!res.error){ shownFromCopy = true; emit(); }
      return res;
    }

    // A change
    if(q.op === 'insert' || q.op === 'upsert'){
      const rows = Array.isArray(q.args[0]) ? q.args[0] : [q.args[0]];
      const fixed = q.op === 'insert' ? withIds(name, rows) : rows;
      q.args = [Array.isArray(q.args[0]) ? fixed : fixed[0], ...q.args.slice(1)];
      chain = chain.map((c, i) => i === 0 ? [c[0], q.args] : c);
    }
    if(!probablyOffline()){
      if(outbox().length) await flush();
      if(!outbox().length){
        const res = await timed('save', send(build(name, chain), WRITE_TIMEOUT));
        if(!isRetry(res.error)){
          if(offlineSince) cameOnline();
          if(!res.error && q.ok){
            const op = opFrom(q);
            if(q.ret && res.data && (q.op === 'insert' || q.op === 'upsert')) op.rows = Array.isArray(res.data) ? res.data : [res.data];
            applyOp(op);
            ls.set(LAST, Date.now()); emit();
          }
          return res;
        }
        wentOffline();
      }
    }
    // Offline: save it on the phone and send it later.
    if(!q.ok || ONLINE_ONLY.includes(name)) return { data: null, error: offlineError() };
    const op = opFrom(q);
    if(SKIP_OFFLINE.includes(name) || unchanged(op)) return { data: q.ret ? (q.single || q.maybe ? null : []) : null, error: null, status: 200, offline: true };
    const touched = applyOp(op);
    const box = outbox(); box.push(op); ls.set(OUTBOX, box);
    emit();
    if(!q.ret) return { data: null, error: null, status: 201, offline: true };
    return Object.assign(shape(q, touched.map(r => project(r, q.cols))), { offline: true });
  }

  // .from(...) hands back something that records the calls made on it and
  // runs them when awaited.
  function recorder(name){
    const chain = [];
    const proxy = new Proxy({}, {
      get(_, prop){
        if(prop === 'then') return (res, rej) => run(name, chain.slice()).then(res, rej);
        if(prop === 'catch') return rej => run(name, chain.slice()).catch(rej);
        if(prop === 'finally') return f => run(name, chain.slice()).finally(f);
        if(typeof prop === 'symbol') return undefined;
        return (...args) => { chain.push([prop, args]); return proxy; };
      }
    });
    return proxy;
  }

  // ---------- login while offline ----------
  function storedSession(){
    try{
      const k = Object.keys(localStorage).find(x => /^sb-.+-auth-token$/.test(x));
      const v = k && JSON.parse(localStorage.getItem(k));
      return v && v.access_token && v.user ? v : null;
    } catch(e){ return null; }
  }
  // Another person logging in on this phone doesn't see the last one's copy.
  function checkUser(id){
    const last = ls.get(USER, null);
    if(last && last !== id) clearAll();
    ls.set(USER, id);
  }

  // ---------- one app: fill the copy for every part at once ----------
  // In the iPhone app all five parts share one copy, so whichever is opened
  // first loads everything for the apps in use (Home → Account → Your apps),
  // and any part then works offline without having been opened before.
  const APP_TABLES = {
    keeper: ['collaborators', 'eggs', 'chickens', 'health_checks', 'coops', 'breeds', 'customers', 'sales',
      'customer_credits', 'sales_settings', 'livestock_sales_settings', 'livestock_sales', 'offspring_records',
      'head_counts', 'treatments', 'egg_stock_checks', 'holding_movements', 'holding_movements_settings',
      'purchases', 'purchase_items', 'purchases_settings', 'purchase_item_presets', 'keeper_prefs',
      'keeper_feeds', 'keeper_feed_log'],
    fuel: ['fuel_vehicles', 'fuel_fillups', 'fuel_vehicle_shares'],
    todo: ['todo_items', 'todo_categories', 'todo_settings'],
    gift: ['gift_lists', 'gift_people', 'gift_items', 'gift_list_members'],
    wishlist: ['wishlists', 'wishlist_items'],
    tournaments: ['tournaments', 'tournament_members', 'tournament_matches', 'tournament_payments', 'tournament_teams']
  };
  let client = null, filling = false;
  const inApp = () => window.HS_FILL_ALL === true || location.protocol === 'capacitor:'
    || !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  async function fillAll(force){
    if(filling || !client || !inApp() || probablyOffline()) return;
    const s = storedSession();
    if(!s) return;
    if(!force && Date.now() - ls.get(FILLED, 0) < 5 * 60000) return;   // at most every 5 minutes
    filling = true;
    try{
      const res = await client.from('homestead_apps').select('*').eq('user_id', s.user.id);
      const on = { keeper: true, fuel: true, todo: true, gift: true, wishlist: true, ...((res.data && res.data[0]) || {}) };
      const list = ['homestead_notification_settings', ...Object.keys(APP_TABLES).filter(a => on[a]).flatMap(a => APP_TABLES[a])];
      let i = 0;
      const next = async () => { while(i < list.length && !probablyOffline()) await client.from(list[i++]).select('*'); };
      await Promise.all([next(), next(), next()]);
      if(!probablyOffline()){ ls.set(FILLED, Date.now()); emit(); }
    } catch(e){ /* tried again next time */ }
    finally { filling = false; }
  }
  addEventListener('load', () => setTimeout(() => fillAll(false), 2500));
  document.addEventListener('visibilitychange', () => { if(!document.hidden) setTimeout(() => fillAll(false), 1500); });

  function wrap(client, url, key){
    projectUrl = String(url).replace(/\/+$/, '');
    projectKey = key;
    realFrom = client.from.bind(client);
    client.from = recorder;

    const realRpc = client.rpc.bind(client);
    client.rpc = (...args) => timed('wait', rpcNow(...args));
    const rpcNow = async (...args) => {
      if(probablyOffline()) return { data: null, error: offlineError("You're offline. This needs a connection.") };
      // Never wait for ever: a page shouldn't sit blank on a slow connection.
      const res = await Promise.race([realRpc(...args), timeoutAfter(RPC_TIMEOUT)]);
      if(res && res.error && res.error.code === 'HS_TIMEOUT') return res;
      if(isNetErr(res && res.error)){ wentOffline(); return { data: null, error: offlineError("You're offline. This needs a connection.") }; }
      return res;
    };

    const auth = client.auth;
    const realGetSession = auth.getSession.bind(auth);
    // With no connection the login can't be refreshed, but it's still yours.
    // Supabase keeps trying to refresh an expired login for up to 30
    // seconds, so don't wait more than a few for it.
    auth.getSession = async () => {
      const s = storedSession();
      const expired = s && s.expires_at && s.expires_at * 1000 < Date.now() + 10000;
      if(expired && probablyOffline()) return { data: { session: s }, error: null };
      const real = realGetSession();
      // A quick check of the connection runs alongside: if it fails, don't wait.
      const r = expired ? await Promise.race([real, new Promise(res => {
        setTimeout(() => res(null), 4000);
        fetch(projectUrl + '/auth/v1/health', { headers: { apikey: projectKey }, cache: 'no-store' }).catch(() => res(null));
      })]) : await Promise.race([real, new Promise(res => setTimeout(() => res(s ? { data: { session: s }, error: null } : null), 8000))]);
      if(r === null){ wentOffline(); return { data: { session: s }, error: null }; }
      if(r && r.data && !r.data.session){
        const s = storedSession();
        if(s){ wentOffline(); return { data: { session: s }, error: null }; }
      }
      if(r && r.data && r.data.session) checkUser(r.data.session.user.id);
      return r;
    };
    const realOnAuth = auth.onAuthStateChange.bind(auth);
    auth.onAuthStateChange = cb => realOnAuth((event, session) => {
      if(!session && event !== 'SIGNED_OUT'){
        const s = storedSession();
        if(s){ session = s; wentOffline(); }
      }
      if(event === 'SIGNED_OUT') clearAll();
      else if(session && session.user) checkUser(session.user.id);
      if(event === 'SIGNED_IN') setTimeout(() => fillAll(true), 2000);
      return cb(event, session);
    });
    const realSignOut = auth.signOut.bind(auth);
    auth.signOut = async (opts) => {
      let r = await realSignOut(opts);
      if(r && r.error && isNetErr(r.error)) r = await realSignOut({ scope: 'local' });
      clearAll();
      return r;
    };
    return client;
  }

  const realCreate = S.createClient.bind(S);
  // The login lock is kept to this page. Supabase's default uses the
  // browser's shared lock, and inside the phone app every part (Home, Keeper,
  // To Do...) shares one login: a part you've just left could still be
  // holding it, and then everything on the next one waited for ever (blank
  // screens until the app was restarted).
  function pageLock(){
    let tail = Promise.resolve();
    return (name, timeout, fn) => {
      const run = tail.then(() => fn(), () => fn());
      tail = run.then(() => {}, () => {});
      return run;
    };
  }
  S.createClient = function(url, key, opts){
    opts = opts || {};
    if(!(opts.auth && opts.auth.lock)) opts = { ...opts, auth: { ...(opts.auth || {}), lock: pageLock() } };
    const c = realCreate(url, key, opts);
    try{ return (client = wrap(c, url, key)); } catch(e){ return c; }
  };
  ready = loadStore();

  // ---------- status for the page ----------
  const listeners = new Set();
  function status(){
    const pending = outbox().length;
    const errs = errors();
    const offline = !!offlineSince || navigator.onLine === false;
    let state = 'synced';
    if(offline) state = 'offline';
    else if(slow) state = 'slow';
    else if(syncing || pending) state = 'syncing';
    else if(errs.length) state = 'error';
    return { state, offline, syncing, pending, errors: errs, lastSync: ls.get(LAST, null), backOnline, slow };
  }
  let emitQueued = false;
  function emit(){
    if(emitQueued) return;
    emitQueued = true;
    setTimeout(() => { emitQueued = false; const s = status(); listeners.forEach(f => { try{ f(s); } catch(e){} }); }, 0);
  }
  window.hsSync = {
    status,
    on(f){ listeners.add(f); f(status()); return () => listeners.delete(f); },
    flush: () => probe().then(flush),
    clearErrors(){ ls.del(ERRORS); emit(); },
    seenBackOnline(){ backOnline = false; shownFromCopy = false; emit(); }
  };

  // ---------- a small notice at the top of the page ----------
  // (Home shows its own.) Only appears when offline, syncing or something
  // couldn't be saved.
  if(showBanner){
    const fmtTime = t => t ? new Date(t).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    let el = null;
    const paint = s => {
      if(!el){
        if(!document.body) return;
        el = document.createElement('button');
        el.type = 'button';
        // Bottom middle, above the tab bar and clear of the + buttons.
        el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 80px);z-index:2147483000;'
          + 'max-width:calc(100% - 170px);border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:5px 12px;'
          + 'font:700 12px/1.3 system-ui,-apple-system,sans-serif;color:#fff;background:rgba(40,44,56,.96);box-shadow:0 4px 14px rgba(0,0,0,.35);'
          + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;';
        el.addEventListener('click', () => {
          const st = status();
          if(st.errors.length){
            alert(`These couldn't be saved:\n\n${st.errors.map(e => `• ${e.message}`).join('\n')}`);
            window.hsSync.clearErrors();
          } else if(st.backOnline && !st.pending){
            window.hsSync.seenBackOnline();
            location.reload();
          } else if(st.slow){
            alert(`The signal looks weak, so this is taking a while.\n\nLeave the app open and it keeps trying. If it can't get through, your change is kept on this phone and sent once the signal's back.`);
          } else if(st.offline){
            alert(`You're offline.\n\nYou're seeing what was last loaded${st.lastSync ? ' (' + fmtTime(st.lastSync) + ')' : ''}. Anything you add or change is saved on this phone and sent when you're back online.`);
            window.hsSync.flush();
          }
        });
        document.body.appendChild(el);
      }
      let text = '', colour = '#FFB547';
      if(s.offline) text = s.pending ? `Offline · ${s.pending} change${s.pending === 1 ? '' : 's'} to sync` : 'Offline · showing saved copy';
      else if(s.slow){ text = `Weak signal · still ${s.slow === 'save' ? 'saving' : s.slow === 'load' ? 'loading' : 'waiting'}…`; }
      else if(s.syncing || s.pending){ text = `Syncing${s.pending ? ' ' + s.pending + ' change' + (s.pending === 1 ? '' : 's') : ''}…`; colour = '#7AB8FF'; }
      else if(s.errors.length){ text = `${s.errors.length} change${s.errors.length === 1 ? '' : 's'} couldn't be saved · tap`; colour = '#FF6B6B'; }
      else if(s.backOnline){ text = 'Back online · tap to refresh'; colour = '#3DDC97'; }
      el.hidden = !text;
      el.style.display = text ? '' : 'none';
      el.innerHTML = text ? `<span style="color:${colour}">●</span> ${text}` : '';
    };
    const start = () => window.hsSync.on(paint);
    if(document.body) start(); else document.addEventListener('DOMContentLoaded', start);
  }
})();

// ---------- SHARED LOOK: pop-ups, password eyes, the way back to Home ----------
// In every Homestead page (the websites and the app), so they all match.
(function(){
  const inApp = () => location.protocol === 'capacitor:'
    || !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-2.9 3.9M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m2 2 20 20"/></svg>';
  const CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>';
  // Each app names its colours a little differently (Keeper most of all).
  const CSS = `
.hs-dlg-bg{position:fixed;inset:0;z-index:2147483600;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px;opacity:0;transition:opacity .15s;-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);}
.hs-dlg-bg.on{opacity:1;}
.hs-dlg{width:100%;max-width:340px;background:var(--surface,#1B1E27);color:var(--text,#EEF1F6);border:1px solid var(--border,#2B2F3A);border-radius:18px;padding:20px 18px 16px;box-shadow:0 20px 50px rgba(0,0,0,.5);transform:scale(.96);transition:transform .15s;font-family:inherit;}
.hs-dlg-bg.on .hs-dlg{transform:none;}
.hs-dlg h2{font-size:17px;font-weight:800;line-height:1.3;margin:0 0 6px;letter-spacing:-.01em;overflow-wrap:anywhere;}
.hs-dlg p{font-size:14.5px;line-height:1.45;margin:0;color:var(--dim,var(--text-dim,#9AA1B2));white-space:pre-line;overflow-wrap:anywhere;}
.hs-dlg .hs-dlg-btns{display:flex;gap:10px;margin-top:18px;}
.hs-dlg button{flex:1;font:inherit;font-size:15px;font-weight:800;border-radius:12px;padding:12px 10px;cursor:pointer;border:1px solid var(--border,#2B2F3A);background:transparent;color:var(--text,#EEF1F6);}
.hs-dlg button.ok{border-color:transparent;background:var(--accent,var(--amber,#A78BFA));color:var(--ink,#111);}
.hs-dlg button.ok.danger{background:var(--bad,var(--danger,#FF6B6B));color:#fff;}
.hs-dlg button:active{transform:translateY(1px);}
.hs-dlg button:focus{outline:none;}
.hs-dlg button:focus-visible{outline:2px solid var(--text,#fff);outline-offset:2px;}
.hs-pw{position:relative;display:block;}
.hs-pw > input{width:100%;padding-right:46px !important;}
.hs-eye{position:absolute;right:4px;top:50%;transform:translateY(-50%);width:40px;height:40px;display:flex;align-items:center;justify-content:center;background:none;border:0;padding:0;margin:0;color:var(--dim,var(--text-dim,#9AA1B2));cursor:pointer;border-radius:10px;}
.hs-eye svg{width:20px;height:20px;}
.hs-eye:active{opacity:.6;}
.hs-web-home{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;margin-right:2px;border-radius:9px;color:inherit;text-decoration:none;opacity:.85;flex-shrink:0;}
.hs-web-home svg{width:20px;height:20px;}
.hs-web-home:active{opacity:.5;}
.hs-web-auth-home{display:flex;width:max-content;align-items:center;gap:2px;margin:0 0 18px -4px;font-weight:700;font-size:15px;color:inherit;opacity:.8;text-decoration:none;}
.hs-web-auth-home svg{width:20px;height:20px;}`;

  // A pop-up that looks like the app. "Title?\n\nMore" or "Title? More"
  // splits into a heading and a line under it. Resolves true for OK.
  // The button says what it does, from the question being asked.
  const DANGER = /^(delete|remove|leave|stop|clear|log out|last check|really|block)\b/i;
  const LABELS = { delete: 'Delete', remove: 'Remove', leave: 'Leave', stop: 'Stop', clear: 'Clear', 'log out': 'Log out', undo: 'Undo',
    unblock: 'Unblock', block: 'Block', send: 'Send', make: 'Make it', move: 'Move', mark: 'Mark', merge: 'Merge', show: 'Show',
    save: 'Save', finish: 'Finish', really: 'Delete', 'last check': 'Delete' };
  function question(msg){
    const m = msg.match(/(?:^|[.!:]\s+|\n)([^.!?\n]*\?)/);
    return (m ? m[1] : msg).trim();
  }
  function words(msg){
    const first = (question(msg).match(/^[A-Za-z']+(?:\s+(?:out|check))?/) || [''])[0].toLowerCase();
    return LABELS[first] || LABELS[first.split(' ')[0]] || 'OK';
  }
  function dialog(message, opts, withCancel){
    opts = opts || {};
    let msg = String(message == null ? '' : message), title, body = '';
    const cut = msg.indexOf('\n\n');
    if(cut > 0){ title = msg.slice(0, cut); body = msg.slice(cut + 2); }
    else {
      const q = msg.search(/[?.!]\s+(?=[A-Z"'(])/);
      if(q > 0 && q < msg.length - 2){ title = msg.slice(0, q + 1); body = msg.slice(q + 1).trim(); }
      else title = msg;
    }
    if(/^Last check: /.test(title)){ title = title.slice(12); title = title[0].toUpperCase() + title.slice(1); }
    const okText = opts.ok || (withCancel ? words(msg) : 'OK');
    const danger = opts.danger != null ? opts.danger : withCancel && (DANGER.test(question(msg)) || /^last check/i.test(msg));
    return new Promise(resolve => {
      const prev = document.activeElement;
      const bg = document.createElement('div');
      bg.className = 'hs-dlg-bg';
      bg.innerHTML = '<div class="hs-dlg" role="alertdialog" aria-modal="true"><h2></h2><p></p><div class="hs-dlg-btns"></div></div>';
      bg.querySelector('h2').textContent = title;
      const p = bg.querySelector('p');
      if(body) p.textContent = body; else p.remove();
      const btns = bg.querySelector('.hs-dlg-btns');
      const done = v => {
        document.removeEventListener('keydown', key, true);
        bg.classList.remove('on');
        setTimeout(() => bg.remove(), 160);
        try{ prev && prev.focus && prev.focus({ preventScroll: true }); } catch(e){}
        resolve(v);
      };
      if(withCancel){
        const c = document.createElement('button');
        c.type = 'button'; c.textContent = opts.cancel || 'Cancel';
        c.onclick = () => done(false);
        btns.appendChild(c);
      }
      const ok = document.createElement('button');
      ok.type = 'button'; ok.className = 'ok' + (danger ? ' danger' : ''); ok.textContent = okText;
      ok.onclick = () => done(true);
      btns.appendChild(ok);
      bg.addEventListener('click', e => { if(e.target === bg) done(!withCancel); });
      const key = e => {
        if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); done(!withCancel); }
        else if(e.key === 'Enter' && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('.hs-dlg'))){ e.preventDefault(); e.stopPropagation(); done(true); }
      };
      document.addEventListener('keydown', key, true);
      (document.body || document.documentElement).appendChild(bg);
      // Off the page's buttons and boxes, so the keyboard goes and a second tap can't land underneath.
      try{ document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch(e){}
      requestAnimationFrame(() => bg.classList.add('on'));
    });
  }
  window.hsConfirm = (message, opts) => dialog(message, opts, true);
  window.hsAlert = (message, opts) => dialog(message, opts, false);

  // An eye on every password box, to see what you've typed.
  function eye(input){
    if(input.dataset.hsEye || !input.parentNode) return;
    input.dataset.hsEye = '1';
    const wrap = document.createElement('span');
    wrap.className = 'hs-pw';
    const cs = getComputedStyle(input);
    wrap.style.margin = cs.margin;
    if(cs.display === 'none') wrap.style.display = 'none';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.style.margin = '0';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'hs-eye'; b.tabIndex = -1;
    const show = on => {
      input.type = on ? 'text' : 'password';
      b.innerHTML = on ? EYE_OFF : EYE;
      b.setAttribute('aria-label', on ? 'Hide password' : 'Show password');
    };
    show(false);
    // Keep the keyboard up (and the cursor where it was) when tapping it.
    b.addEventListener('pointerdown', e => e.preventDefault());
    b.addEventListener('click', () => {
      const at = input.selectionStart;
      show(input.type === 'password');
      if(document.activeElement === input && at != null){ try{ input.setSelectionRange(at, at); } catch(e){} }
    });
    wrap.appendChild(b);
    // Hidden again when the form's sent, so phones still offer to save it.
    const form = input.form;
    if(form && !form.dataset.hsEye){
      form.dataset.hsEye = '1';
      form.addEventListener('submit', () => form.querySelectorAll('.hs-pw > input').forEach(i => { i.type = 'password'; }), true);
    }
    input.addEventListener('hs-hide', () => show(false));
  }
  const eyes = root => (root.querySelectorAll ? root.querySelectorAll('input[type=password]') : []).forEach(eye);

  // On the websites, a way back to Home at the top left of every app (the
  // app adds its own).
  function homeLinks(){
    if(inApp()) return;
    const onHome = location.hostname === 'home.williamsadmin.co.uk';
    const path = location.pathname.replace(/index\.html$/, '');
    if(onHome && path === '/') return;
    const href = onHome ? '/' : 'https://home.williamsadmin.co.uk/';
    const brand = document.querySelector('.brand');
    if(brand && !brand.querySelector('.hs-web-home')){
      const a = document.createElement('a');
      a.className = 'hs-web-home'; a.href = href; a.setAttribute('aria-label', 'Back to Home'); a.title = 'Home';
      a.innerHTML = CHEV;
      brand.insertBefore(a, brand.firstChild);
      brand.style.cursor = 'pointer';
      brand.addEventListener('click', e => { if(!e.target.closest('a')) location.href = href; });
    }
    const auth = document.getElementById('auth-screen');
    if(auth && !auth.querySelector('.hs-web-auth-home')){
      const a = document.createElement('a');
      a.className = 'hs-web-auth-home'; a.href = href;
      a.innerHTML = CHEV + 'Home';
      auth.insertBefore(a, auth.firstChild);
    }
  }

  function start(){
    const st = document.createElement('style');
    st.textContent = CSS;
    document.head.appendChild(st);
    eyes(document);
    new MutationObserver(list => list.forEach(m => m.addedNodes.forEach(n => { if(n.nodeType === 1){ if(n.matches && n.matches('input[type=password]')) eye(n); else eyes(n); } })))
      .observe(document.body, { childList: true, subtree: true });
    homeLinks();
  }
  if(document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
