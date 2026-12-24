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

  const OUTBOX = 'hsOutbox', ERRORS = 'hsSyncErrors', LAST = 'hsLastSync', USER = 'hsOfflineUser';
  // Tables whose rows are keyed by something other than "id".
  const PK = {
    todo_settings: 'owner_id', sales_settings: 'owner_id', livestock_sales_settings: 'owner_id',
    holding_movements_settings: 'owner_id', purchases_settings: 'owner_id',
    homestead_notification_settings: 'user_id', homestead_apps: 'user_id'
  };
  const OPS = ['select', 'insert', 'update', 'upsert', 'delete'];
  const FILTERS = ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'is'];
  const READ_TIMEOUT = 9000, WRITE_TIMEOUT = 20000;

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
    if(e.code === 'HS_OFFLINE') return true;
    if(e.code) return false;
    return /fetch|network|load failed|abort|timed? ?out|offline|connection|internet/i.test(String(e.message || ''));
  }
  // Errors worth trying again later rather than giving up on.
  function isRetry(e){
    return isNetErr(e) || (e && (e.code === 'PGRST301' || e.code === 'PGRST303' || /JWT|token/i.test(String(e.message || ''))));
  }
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
      await new Promise(res => {
        try{
          const rq = idb.transaction('tables').objectStore('tables').openCursor();
          rq.onsuccess = () => { const c = rq.result; if(c){ tables[c.key] = c.value; c.continue(); } else res(); };
          rq.onerror = () => res();
        } catch(e){ res(); }
      });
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
    ls.del(OUTBOX); ls.del(ERRORS); ls.del(LAST); ls.del(USER);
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
    // Rows that should have come back but didn't have been deleted elsewhere.
    if(q.ok && q.limit == null){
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
      if(ctl && typeof builder.abortSignal === 'function') builder = builder.abortSignal(ctl.signal);
      return await builder;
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
        const res = await send(build(op.table, opChain(op)), WRITE_TIMEOUT);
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
          const res = await send(build(name, chain), READ_TIMEOUT);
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
        const res = await send(build(name, chain), WRITE_TIMEOUT);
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
    if(!q.ok) return { data: null, error: offlineError() };
    const op = opFrom(q);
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

  function wrap(client, url, key){
    projectUrl = String(url).replace(/\/+$/, '');
    projectKey = key;
    realFrom = client.from.bind(client);
    client.from = recorder;

    const realRpc = client.rpc.bind(client);
    client.rpc = async (...args) => {
      if(probablyOffline()) return { data: null, error: offlineError("You're offline. This needs a connection.") };
      const res = await realRpc(...args);
      if(isNetErr(res && res.error)){ wentOffline(); return { data: null, error: offlineError("You're offline. This needs a connection.") }; }
      return res;
    };

    const auth = client.auth;
    const realGetSession = auth.getSession.bind(auth);
    // With no connection the login can't be refreshed, but it's still yours.
    auth.getSession = async () => {
      const r = await realGetSession();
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
  S.createClient = function(url, key, opts){
    const client = realCreate(url, key, opts);
    try{ return wrap(client, url, key); } catch(e){ return client; }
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
    else if(syncing || pending) state = 'syncing';
    else if(errs.length) state = 'error';
    return { state, offline, syncing, pending, errors: errs, lastSync: ls.get(LAST, null), backOnline };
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
        el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:calc(env(safe-area-inset-top) + 6px);z-index:2147483000;'
          + 'max-width:calc(100% - 120px);border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:5px 12px;'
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
          } else if(st.offline){
            alert(`You're offline.\n\nYou're seeing what was last loaded${st.lastSync ? ' (' + fmtTime(st.lastSync) + ')' : ''}. Anything you add or change is saved on this phone and sent when you're back online.`);
            window.hsSync.flush();
          }
        });
        document.body.appendChild(el);
      }
      let text = '', colour = '#FFB547';
      if(s.offline) text = s.pending ? `Offline · ${s.pending} change${s.pending === 1 ? '' : 's'} to sync` : 'Offline · showing saved copy';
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
