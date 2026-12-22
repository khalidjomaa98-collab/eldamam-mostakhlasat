/* متابعة المستخلصات — طبقة البيانات (أوفلاين أولاً) + المزامنة مع Supabase + شاشة الدخول
   - كل البيانات بتتخزن على الجهاز (IndexedDB) والبرنامج بيشتغل منها على طول.
   - أي تعديل بيتحفظ على الجهاز فوراً ويدخل «طابور المزامنة»، ويتبعت لما النت يبقى متاح.
   - لو حد تاني عدّل نفس المستخلص: دمج على مستوى الخانة (اللي انت غيرته يكسب في خاناته، والباقي من تعديله).
*/
(function(){
  const SB_URL = "https://vaoubvghpktwjpdzdjnu.supabase.co";
  const SB_KEY = "sb_publishable_rK2i_giFQdiMu7SAlJROtQ_f5Yd2rGb";
  const sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
  window.__sb = sb;

  let profile = null, session = null, uid = "";
  let resolveReady; const ready = new Promise(r => resolveReady = r);

  /* ---------- IndexedDB ---------- */
  let idbP = null;
  const idbOpen = () => idbP ||= new Promise((res, rej) => {
    const r = indexedDB.open("mostakhlasat-offline", 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore("server", { keyPath: "k" }); d.createObjectStore("pending", { keyPath: "k" }); d.createObjectStore("meta"); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const idbAll = async store => { const d = await idbOpen(); return new Promise((res, rej) => { const q = d.transaction(store).objectStore(store).getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => rej(q.error); }); };
  const idbWrite = async (store, fn) => { const d = await idbOpen(); return new Promise((res, rej) => { const t = d.transaction(store, "readwrite"); fn(t.objectStore(store)); t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error("aborted")); }); };
  const idbMetaGet = async key => { const d = await idbOpen(); return new Promise(res => { const q = d.transaction("meta").objectStore("meta").get(key); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); };
  const idbGetMany = async (store, keys) => { const d = await idbOpen(); return new Promise((res, rej) => { const out = [], t = d.transaction(store), s = t.objectStore(store); keys.forEach(k => { const q = s.get(k); q.onsuccess = () => { if(q.result) out.push(q.result); }; }); t.oncomplete = () => res(out); t.onerror = () => rej(t.error); }); };
  const idbMetaSet = (key, val) => idbWrite("meta", s => s.put(val, key));

  /* ---------- طبقتين: نسخة السيرفر + تعديلات الجهاز المنتظرة ---------- */
  const server = new Map();   // k -> {k, collection, id, data, version, updated_at, deleted}
  const pending = new Map();  // k -> {k, collection, id, op:'set'|'delete', data, base:{version, data}|null, at}
  const K = (c, id) => c + "/" + id;
  let lastSync = "";
  const subs = new Map();     // collection -> Set(sub)
  const dirty = new Set(); let emitQueued = false;
  const view = k => { const p = pending.get(k); if(p) return p.op === "delete" ? null : p.data; const s = server.get(k); return s && !s.deleted ? s.data : null; };
  const rowsOf = collection => { const out = []; const seen = new Set();
    for(const [k, p] of pending) if(p.collection === collection){ seen.add(k); if(p.op !== "delete") out.push({ id: p.id, data: p.data }); }
    for(const [k, s] of server) if(s.collection === collection && !seen.has(k) && !s.deleted) out.push({ id: s.id, data: s.data });
    return out; };
  const touch = collection => { dirty.add(collection); if(!emitQueued){ emitQueued = true; queueMicrotask(() => { emitQueued = false; const cs = [...dirty]; dirty.clear(); cs.forEach(c => subs.get(c)?.forEach(s => s.emit())); updateSyncUi(); }); } };

  /* ---------- واجهة قاعدة البيانات اللي البرنامج متعود عليها ---------- */
  const genId = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), b => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
  const snap = rows => ({ docs: rows.map(r => ({ id: r.id, exists: true, data: () => r.data })), metadata: { fromCache: false, hasPendingWrites: false } });
  function live(collection, opts, cb){
    const sub = { emit(){ let arr = rowsOf(collection);
      if(opts.order){ const [f, d] = opts.order; arr.sort((a,b) => { const x = a.data?.[f] ?? "", y = b.data?.[f] ?? ""; return (x > y ? 1 : x < y ? -1 : 0) * (d === "desc" ? -1 : 1); }); }
      if(opts.limit) arr = arr.slice(0, opts.limit);
      cb(snap(arr)); } };
    if(!subs.has(collection)) subs.set(collection, new Set());
    subs.get(collection).add(sub);
    if(loadedLocal) sub.emit();
    return () => subs.get(collection)?.delete(sub);
  }
  /* أي تغيير في طابور التعديلات بيتعمل واحد ورا التاني (حفظ من المستخدم / نتيجة رفع)، عشان ما يمسحوش شغل بعض */
  let chain = Promise.resolve();
  /* ونفس الكلام بين النوافذ المفتوحة على نفس الجهاز. لو نافذة نايمة ماسكة القفل بنكمّل بعد 4 ثواني بدل ما الحفظ يقف */
  const across = async fn => {
    if(!navigator.locks) return fn();
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 4000); let ran = false;
    try{ return await navigator.locks.request("mostakhlasat-pending", { signal: ac.signal }, () => { ran = true; clearTimeout(t); return fn(); }); }
    catch(e){ if(ran) throw e; return fn(); } finally { clearTimeout(t); } };
  const locked = fn => { const r = chain.then(() => across(fn)); chain = r.catch(() => {}); return r; };
  const sameP = (a, b) => a.n && b.n ? a.n === b.n : a.at === b.at;
  const bc = typeof BroadcastChannel === "function" ? new BroadcastChannel("mostakhlasat-sync") : null;
  const tellTabs = m => { try{ bc?.postMessage(m); }catch{} };
  if(bc) bc.onmessage = e => { if(!loadedLocal || leaving) return; if(e.data === "out") return reboot(); locked(syncPend).catch(() => {}); };
  /* الحساب اتغيّر (أو خرج) من نافذة تانية: النافذة دي بتقف وتتفتح من جديد بالحساب الحالي، علشان بيانات حساب ما تتبعتش باسم التاني */
  let leaving = false;
  function reboot(){ if(leaving) return; leaving = true; session = null; location.reload(); }
  const setSession = s => { if(loadedLocal && s?.user?.id && s.user.id !== uid) reboot(); else if(s && !leaving) session = s; };
  /* الطابور المتخزن على الجهاز هو الأصل: قبل أي حفظ أو رفع بناخد منه تعديلات النوافذ التانية (بيتنده جوه locked) */
  async function syncPend(){
    const owner = await idbMetaGet("owner");
    if(owner && owner !== uid){ reboot(); throw new Error("account changed"); }
    const disk = new Map((await idbAll("pending")).map(p => [p.k, p])), gone = [...pending.keys()].filter(k => !disk.has(k));
    /* تعديل نافذة تانية رفعته: نتيجته متخزنة في نسخة السيرفر على الجهاز */
    const rows = gone.length ? await idbGetMany("server", gone) : [];
    const ch = [], ks = [...gone, ...[...disk.keys()].filter(k => { const c = pending.get(k); return !c || !sameP(c, disk.get(k)); })];
    const was = ks.map(seenJ);
    rows.forEach(r => { const c = server.get(r.k); if(!c || c.version <= r.version) server.set(r.k, r); });
    ks.forEach((k, i) => { const c = pending.get(k) || disk.get(k); if(disk.has(k)) pending.set(k, disk.get(k)); else pending.delete(k); if(seenJ(k) !== was[i]) ch.push(c.collection); });
    ch.forEach(touch); if(ks.length) updateSyncUi();
  }
  async function writeLocal(collection, id, op, data){
    /* seen = اللي كان ظاهر للمستخدم لحظة الحفظ. لو نتيجة رفع أو تعديل زميل دخلوا قبل ما دوره ييجي في الطابور، بنطبّق فرقه هو بس على الأحدث */
    const k = K(collection, id), seen = view(k), mine = op === "delete" ? null : JSON.parse(JSON.stringify(data));
    await locked(async () => {
      await syncPend();
      const prev = pending.get(k), s = server.get(k), now = view(k), clash = [];
      let base = prev ? prev.base : (s ? { version: s.version, data: s.data, deleted: s.deleted } : null), out = mine;
      if(now !== seen && seen){
        if(op === "delete"){ if(now && J(now) !== J(seen)) base = { version: -1, data: seen, deleted: false }; } // اتغيّر بعد ما شافه: flushOne يقرر
        else if(now) out = merge3(seen, mine, now, clash);
        else { if(!prev) conflictsNote.push({ c: collection, id, fields: ["__delRemote"] }); scheduleFlush(300); return; } // اتحذف في اللحظة دي (من زميل، أو منك قبل ما الحفظ ده ييجي دوره)
      } else if(!seen && now && op === "set") out = merge3(blankOf(mine), mine, now, clash); // اتعمل من مكان تاني في نفس اللحظة
      const p = { k, collection, id, op, data: out, base, at: new Date().toISOString(), n: genId() };
      /* التعديل يدخل طابور المزامنة بس بعد ما يتحفظ على الجهاز فعلاً — لو الحفظ المحلي فشل، القديم يفضل زي ما هو */
      await idbWrite("pending", st => st.put(p));
      pending.set(k, p);
      if(clash.length) conflictsNote.push({ c: collection, id, fields: clash });
      touch(collection); tellTabs("p");
      scheduleFlush(300);
    });
  }
  class DocRef {
    constructor(c, id){ this.collection = c; this.id = id; }
    async set(data){ if(profile && !["admin","editor"].includes(profile.role)){ const e = new Error("no"); e.code = "invalid_argument"; throw e; } await writeLocal(this.collection, this.id, "set", data); }
    async delete(){ if(profile && !["admin","editor"].includes(profile.role)){ const e = new Error("no"); e.code = "invalid_argument"; throw e; } await writeLocal(this.collection, this.id, "delete", null); }
    peek(){ const v = view(K(this.collection, this.id)); return v == null ? null : JSON.parse(JSON.stringify(v)); }
    onSnapshot(cb){ const id = this.id; return live(this.collection, {}, s => { const d = s.docs.find(x => x.id === id); cb(d ? { id, exists: true, data: d.data } : { id, exists: false, data: () => undefined }); }); }
  }
  class Coll {
    constructor(n, o = {}){ this.name = n; this.opts = o; }
    orderBy(f, d){ return new Coll(this.name, { ...this.opts, order: [f, d] }); }
    limit(n){ return new Coll(this.name, { ...this.opts, limit: n }); }
    doc(id){ return new DocRef(this.name, id || genId()); }
    async add(data){ const r = this.doc(); await r.set(data); return { id: r.id }; }
    onSnapshot(cb){ return live(this.name, this.opts, cb); }
  }
  const db = { collection: n => new Coll(n), doc: path => { const [c, id] = path.split("/"); return new DocRef(c, id); } };

  /* ---------- المزامنة ---------- */
  const online = () => navigator.onLine !== false;
  let syncing = false, lastErr = "", flushTimer = null, conflictsNote = [];
  /* مقارنة من غير ما ترتيب الخانات يفرق: السيرفر (jsonb) بيرجّع الخانات بترتيب مختلف عن اللي اتبعت */
  const norm = x => Array.isArray(x) ? x.map(norm) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map(k => [k, norm(x[k])])) : x;
  const J = x => JSON.stringify(norm(x ?? null));
  const UNION = new Set(["stageLog", "log", "requests", "dateLog", "milestones", "wgPayments", "fiPayments"]);
  /* دمج ثلاثي للقوايم: اللي اتشال من عندك يتشال، اللي اتضاف عندك يتضاف، واللي الزميل ضافه أو شاله يفضل زي ما عمله
     (تعديل دفعة = شيل القديمة + إضافة الجديدة، فمش بتتكرر) */
  function mergeList(base, mine, theirs, clash){
    const cnt = a => { const m = new Map(); (a || []).forEach(x => { const t = J(x); m.set(t, (m.get(t) || 0) + 1); }); return m; };
    const B = cnt(base), M = cnt(mine), H = cnt(theirs), rm = new Map(), add = [], seen = new Map(), both = [];
    B.forEach((n, t) => { const d = n - (M.get(t) || 0); if(d > 0) rm.set(t, d); for(let i = Math.min(d, n - (H.get(t) || 0)); i > 0; i--) both.push(JSON.parse(t)); });
    (mine || []).forEach(x => { const t = J(x), u = (seen.get(t) || 0) + 1; seen.set(t, u); if(u > Math.max(B.get(t) || 0, H.get(t) || 0)) add.push(x); });
    const out = (theirs || []).filter(x => { const t = J(x), r = rm.get(t) || 0; if(r > 0){ rm.set(t, r - 1); return false; } return true; });
    /* نفس العنصر (دفعة مثلاً) اتعدّل من الطرفين: يفضل عنصر واحد بخاناتك فوق خانات الزميل — مش عنصرين يتجمعوا */
    const fresh = out.filter(x => !B.has(J(x)));
    for(const b of both){
      if(!add.length || !fresh.length) break;
      const like = x => x && typeof x === "object" && !Array.isArray(x) && b && typeof b === "object" ? Object.keys(b).filter(k => !blank(b[k], k) && J(x[k]) === J(b[k])).length : 0;
      const top = a => a.reduce((m, x) => like(x) > like(m) ? x : m, a[0]), mi = top(add), th = top(fresh);
      if(!like(mi) || !like(th)){ clash?.(); continue; }
      const it = { ...th }; for(const k of new Set([...Object.keys(b), ...Object.keys(mi)])) if(J(mi[k]) !== J(b[k])){ if(J(th[k]) !== J(b[k]) && J(th[k]) !== J(mi[k])) clash?.(); if(k in mi) it[k] = mi[k]; else delete it[k]; }
      out[out.indexOf(th)] = it; fresh.splice(fresh.indexOf(th), 1); add.splice(add.indexOf(mi), 1);
    }
    return [...out, ...add];
  }
  window.__mergeList = mergeList;
  /* سجل اتعمل من جهازين من غير ما حد فيهم يشوف التاني: الخانات الفاضية عندك مش «تعديل»، فما تمسحش اللي الزميل كتبه */
  const blank = (v, k) => v === "" || v == null || v === false || (k === "fiKind" && v === "cash") || (typeof v === "object" && !Object.keys(v).length);
  const blankOf = window.__blankOf = d => Object.fromEntries(Object.entries(d || {}).filter(([k, v]) => blank(v, k)));
  function merge3(base, mine, theirs, fieldsOut){
    base = base || {}; theirs = theirs || {}; const out = { ...theirs };
    const keys = new Set([...Object.keys(base), ...Object.keys(mine)]);
    for(const k of keys){
      if(J(mine[k]) === J(base[k])) continue;            // انت مغيرتهاش: سيب نسخة السيرفر
      if(J(theirs[k]) !== J(base[k]) && J(theirs[k]) !== J(mine[k])){
        if(UNION.has(k) && Array.isArray(mine[k]) && Array.isArray(theirs[k])){ out[k] = mergeList(base[k], mine[k], theirs[k], () => { if(!fieldsOut.includes(k)) fieldsOut.push(k); }); continue; }
        fieldsOut.push(k);
      }
      if(k in mine) out[k] = mine[k]; else delete out[k];
    }
    return out;
  }
  /* نقطة بداية الجلب (lastSync) بتتقدم من pull() بس — مش من نتيجة رفع تعديلك ولا من التحديث اللحظي،
     عشان ما نفوّتش تعديلات الزملاء اللي حصلت وقت الانقطاع */
  /* نعيد رسم الشاشة بس لو اللي ظاهر للمستخدم اتغيّر فعلاً */
  const seenJ = k => { const v = view(k); return v == null ? "" : J(v); };
  /* الصفوف تتكتب على الجهاز الأول وبعدين تظهر — لو الكتابة فشلت المحاولة الجاية تعيدهم وترسم الشاشة */
  async function applyRows(rs){
    const best = new Map();
    rs.forEach(r => { const k = K(r.collection, r.id), cur = server.get(k), b = best.get(k); if((cur && cur.version > r.version) || (b && b.version > r.version)) return;
      best.set(k, { k, collection: r.collection, id: r.id, data: r.data, version: r.version, updated_at: r.updated_at, deleted: !!r.deleted }); });
    if(!best.size) return;
    await idbWrite("server", st => best.forEach(row => { if(!server.has(row.k)){ st.put(row); return; } const q = st.get(row.k); q.onsuccess = () => { if(!q.result || q.result.version <= row.version) st.put(row); }; }));
    best.forEach(row => { const cur = server.get(row.k); if(cur && cur.version > row.version) return; const was = seenJ(row.k); server.set(row.k, row); if(seenJ(row.k) !== was) touch(row.collection); });
  }
  /* الجلب بمؤشر وقت (مش إزاحة): الصفوف اللي بتتعدل وقت التنقل بين الصفحات ما بتتخطّاش،
     ولو صفحة كاملة ليها نفس الوقت (تعديل جماعي) بنخلّص الوقت ده بالترتيب الثابت (المجموعة + المعرّف) */
  async function pull(){
    const rows = []; const step = 1000, COLS = "collection,id,data,version,updated_at,deleted";
    let cursor = lastSync ? new Date(new Date(lastSync).getTime() - 5000).toISOString() : "", strict = false;
    for(let guard = 0; guard < 500; guard++){
      let q = sb.from("docs").select(COLS).order("updated_at", { ascending: true }).order("collection", { ascending: true }).order("id", { ascending: true }).limit(step);
      if(cursor) q = strict ? q.gt("updated_at", cursor) : q.gte("updated_at", cursor);
      const { data, error } = await q; if(error) throw error;
      rows.push(...data); if(data.length < step) break;
      const last = data[data.length - 1].updated_at;
      if(data[0].updated_at === last){
        /* بنكمل من بعد آخر صف وصل (مش بإزاحة): لو صف اتعدل بين صفحتين الباقي ما بيتزحزحش ومفيش صف بيتخطّى */
        let at = data[data.length - 1], sameColl = true;
        for(let g2 = 0; g2 < 5000; g2++){
          let q2 = sb.from("docs").select(COLS).eq("updated_at", last);
          q2 = sameColl ? q2.eq("collection", at.collection).gt("id", at.id) : q2.gt("collection", at.collection);
          const r2 = await q2.order("collection", { ascending: true }).order("id", { ascending: true }).limit(step);
          if(r2.error) throw r2.error; rows.push(...r2.data);
          if(r2.data.length) at = r2.data[r2.data.length - 1];
          if(r2.data.length < step){ if(!sameColl) break; sameColl = false; } else sameColl = true;
        }
        cursor = last; strict = true;
      } else { cursor = last; strict = false; }
    }
    let maxU = lastSync; rows.forEach(r => { if(r.updated_at && r.updated_at > maxU) maxU = r.updated_at; });
    await applyRows(rows);
    /* نقطة البداية تتقدم بس بعد ما الصفوف تتكتب على الجهاز */
    lastSync = maxU;
    await idbMetaSet("lastSync:" + uid, lastSync);
    if(!window.__dbPulled){ window.__dbPulled = true; window.dispatchEvent(new Event("db-pulled")); }
  }
  async function flushOne(p){
    const { data: cur, error } = await sb.from("docs").select("data,version,deleted,updated_at").eq("collection", p.collection).eq("id", p.id).maybeSingle();
    if(error) throw error;
    let data = p.data, deleted = p.op === "delete", fields = [];
    if(cur && p.base && cur.version !== p.base.version){
      if(!deleted && !cur.deleted) data = merge3(p.base.data, p.data, cur.data, fields);
      /* الحذف تعارض لوحده: ما نحذفش نسخة زميل عدّلها بعدنا، وما نرجّعش سجل زميل حذفه بتعديل قديم */
      if(deleted && !cur.deleted && J(cur.data) !== J(p.base.data)){ conflictsNote.push({ c: p.collection, id: p.id, fields: ["__delKept"] }); return { row: { collection: p.collection, id: p.id, ...cur }, skip: true }; }
      if(!deleted && cur.deleted && p.base && !p.base.deleted){ conflictsNote.push({ c: p.collection, id: p.id, fields: ["__delRemote"] }); return { row: { collection: p.collection, id: p.id, ...cur }, skip: true }; }
    }
    /* السجل اتعمل عندك وعند زميل في نفس الوقت (متابعة نفس المشروع مثلاً): دمج، مش استبدال */
    if(cur && !p.base && !deleted && !cur.deleted) data = merge3(blankOf(p.data), p.data, cur.data, fields);
    if(deleted && !cur) return { row: null };
    const payload = { data: data ?? (cur ? cur.data : {}), deleted };
    let res;
    if(!cur) res = await sb.from("docs").insert({ collection: p.collection, id: p.id, ...payload }).select("collection,id,data,version,updated_at,deleted").maybeSingle();
    else res = await sb.from("docs").update(payload).eq("collection", p.collection).eq("id", p.id).eq("version", cur.version).select("collection,id,data,version,updated_at,deleted").maybeSingle();
    if(res.error?.code === "23505" && !cur) return { retry: true };
    if(res.error) throw res.error;
    if(!res.data) return { retry: true };
    if(fields.length) conflictsNote.push({ c: p.collection, id: p.id, fields });
    return { row: res.data };
  }
  async function flush(){
    if(syncing || !online() || !session || !loadedLocal || leaving) return;
    /* نافذة واحدة بس بترفع في نفس الوقت، والباقي بيجيب التحديثات */
    if(!navigator.locks) return flushRun(true);
    return navigator.locks.request("mostakhlasat-flush", { ifAvailable: true }, l => { const lead = !!l || ++leadMiss > 5; if(l) leadMiss = 0; return flushRun(lead); });
  }
  let leadMiss = 0;
  const OUT_MSG = "الجلسة انتهت — تعديلاتك محفوظة على الجهاز. حدّث الصفحة وسجّل الدخول";
  async function flushRun(lead){
    if(syncing) return; syncing = true; updateSyncUi(); let badItem = false, fin = "";
    try{
      /* من غير جلسة صالحة السيرفر بيرفض كل حاجة كأنها «مالكش صلاحية» — ما نبعتش ونسيب التعديلات محفوظة */
      { const { data, error } = await sb.auth.getSession(); if(error) throw error; if(!data?.session){ session = null; fin = OUT_MSG; return; } setSession(data.session); if(leaving) return; }
      if(lead) await locked(syncPend); else if(pending.size) scheduleFlush(3000);
      for(const p0 of lead ? [...pending.values()] : []){
        const p = pending.get(p0.k); if(!p) continue; // أحدث نسخة من التعديل
        let r; try{ r = await flushOne(p); if(r.retry) r = await flushOne(p); }
        catch(e){
          if(e?.code === "42501" || /row-level security|permission/i.test(e?.message || "")){ await locked(async () => { await idbWrite("pending", st => st.delete(p.k)); pending.delete(p.k); }); touch(p.collection); tellTabs("p"); toastSafe("مالكش صلاحية تعديل — اتلغى تعديل على «" + p.id + "»"); continue; }
          if(/^(22|23|54)/.test(e?.code || "")){ badItem = true; continue; } // السيرفر رفض السجل ده بعينه: نكمّل الباقي وهو يفضل منتظر
          throw e;
        }
        if(r.retry) continue;
        const was = seenJ(p.k);
        await locked(async () => {
          if(r.row) await applyRows([r.row]);
          await syncPend(); // نافذة تانية ممكن تكون عدّلت نفس السجل وقت الرفع
          const cp = pending.get(p.k); if(!cp) return;
          if(sameP(cp, p)){ await idbWrite("pending", st => st.delete(p.k)); pending.delete(p.k); return; }
          if(!r.row){ const q = { ...cp, base: null }; await idbWrite("pending", st => st.put(q)); pending.set(p.k, q); return; }
          /* اتعمل تعديل تاني وقت الرفع */
          const gone = !!r.row.deleted;
          if(r.skip && gone){ await idbWrite("pending", st => st.delete(p.k)); pending.delete(p.k); return; } // زميل حذف السجل: التعديل التاني كمان ما يرجّعوش
          const q = { ...cp, base: { version: r.row.version, data: r.row.data, deleted: gone } };
          if(cp.op === "delete"){ if(!gone && p.op !== "delete" && J(r.row.data) !== J(p.data)) q.base = { version: -1, data: p.data, deleted: false }; } // الرفع دمج تعديل زميل المستخدم ما شافوش: flushOne ما يحذفوش
          /* نطبّق فرق التعديل التاني بس على النتيجة اللي على السيرفر — علشان ما نرجّعش خانات زميل */
          else if(!gone){ const from = p.op === "delete" ? p.base?.data : p.data; if(from) q.data = merge3(from, cp.data, r.row.data, []); }
          await idbWrite("pending", st => st.put(q)); pending.set(p.k, q);
        });
        if(seenJ(p.k) !== was) touch(p.collection); else updateSyncUi();
        tellTabs("p");
      }
      await pull();
      lastErr = badItem ? "فيه تعديل السيرفر رفضه — كلّم مدير البرنامج" : "";
      if(conflictsNote.length){ const list = conflictsNote; conflictsNote = [];
        let shown = false; try{ shown = typeof window.onSyncConflicts === "function" && window.onSyncConflicts(list) === true; }catch{}
        if(!shown) toastSafe(`اتدمجت تعديلاتك مع تعديلات حد تاني على ${list.length} مستند — راجع الخانات اللي اتعدلت من الطرفين`); }
    }catch(e){ lastErr = online() ? "تعذرت المزامنة، هتتعاد تلقائياً" : ""; }
    finally{ syncing = false; if(fin) lastErr = fin; updateSyncUi(); }
  }
  function scheduleFlush(ms){ clearTimeout(flushTimer); flushTimer = setTimeout(() => flush(), ms); }
  let rtChannel = null;
  function subscribeRealtime(){
    if(rtChannel) return;
    rtChannel = sb.channel("docs-all-" + genId()).on("postgres_changes", { event: "*", schema: "public", table: "docs" }, async p => {
      const r = p.new && p.new.id ? p.new : null; if(!r) return;
      if(!leaving) await applyRows([r]).catch(() => scheduleFlush(2000));
    }).subscribe();
  }
  /* لما النت يرجع: الجلسة بتتجدد الأول وبعدين المزامنة (شوف online تحت) — ودي احتياطي لو التجديد اتأخر */
  window.addEventListener("online", () => { updateSyncUi(); scheduleFlush(4000); });
  window.addEventListener("offline", updateSyncUi);
  document.addEventListener("visibilitychange", () => { if(!document.hidden) scheduleFlush(200); });
  setInterval(() => { if(online() && session) flush(); }, 60000);

  /* ---------- مؤشر المزامنة ---------- */
  function updateSyncUi(){
    const el = document.getElementById("syncPill"); if(!el) return;
    const n = pending.size;
    let cls = "ok", txt = "متزامن";
    if(!online()){ cls = "off"; txt = n ? `بدون إنترنت · ${n} تعديل محفوظ على الجهاز` : "بدون إنترنت · شغال من الجهاز"; }
    else if(syncing){ cls = "busy"; txt = "جارٍ المزامنة…"; }
    else if(lastErr){ cls = "warn"; txt = lastErr; }
    else if(n){ cls = "busy"; txt = `${n} تعديل منتظر الإرسال`; }
    el.className = "syncpill " + cls; el.textContent = txt; el.title = txt + " — آخر مزامنة: " + (lastSync ? new Date(lastSync).toLocaleString("ar-EG") : "لسه");
  }
  const toastSafe = m => { try{ if(typeof window.toast === "function") window.toast(m); else console.log(m); }catch{} };

  /* ---------- المستخدم والتنزيلات ---------- */
  const userApi = {
    id: async () => uid,
    me: async () => ({ name: profile?.name || session?.user?.email || "مستخدم" }),
    can: async n => n === "data.write" ? ["admin","editor"].includes(profile?.role) : null,
    isOwner: () => profile?.role === "admin", canEdit: () => profile?.role === "admin",
    profiles: async ids => {
      const out = {}; const cache = JSON.parse(localStorage.getItem("profilesCache") || "{}");
      if(online()){ try{ const { data } = await sb.from("profiles").select("id,name").in("id", ids); (data || []).forEach(p => cache[p.id] = p.name || ""); localStorage.setItem("profilesCache", JSON.stringify(cache)); }catch{} }
      (ids || []).forEach(id => out[id] = { name: cache[id] || "" }); return out;
    }
  };
  /* هل البيانات كاملة على الجهاز؟ (اتجابت كلها مرة على الأقل) — النسخة الاحتياطية ما تتعملش من بيانات ناقصة */
  window.__dbFull = () => loadedLocal && (!!window.__dbPulled || !!lastSync);
  const downloadsApi = { save: async ({ filename, data }) => {
    const blob = data instanceof Blob ? data : new Blob([data], { type: /\.html?$/i.test(filename) ? "text/html;charset=utf-8" : "application/octet-stream" });
    const url = URL.createObjectURL(blob), a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000); return { status: "saved" }; } };
  window.claude = { use: async n => { await ready; return n === "db" ? db : n === "user" ? userApi : n === "downloads" ? downloadsApi : null; } };

  /* ---------- الدخول ---------- */
  let loadedLocal = false;
  const $ = s => document.querySelector(s);
  async function loadLocal(){
    const [srv, pen] = await Promise.all([idbAll("server"), idbAll("pending")]);
    server.clear(); pending.clear();
    srv.forEach(r => server.set(r.k, r)); pen.forEach(p => pending.set(p.k, p));
    lastSync = (await idbMetaGet("lastSync:" + uid)) || "";
    if(lastSync && ![...server.values()].length) lastSync = "";
    loadedLocal = true;
    new Set([...server.values(), ...pending.values()].map(x => x.collection)).forEach(touch);
    new Set(["projects","invoices","insurance","activity","config",...subs.keys()]).forEach(touch);
  }
  function showLogin(msg){ document.body.classList.add("auth-out"); $("#login").hidden = false; const e = $("#lgErr"); e.textContent = msg || ""; e.hidden = !msg; setTimeout(() => $("#lgEmail")?.focus(), 50); }
  async function enter(s){
    session = s; uid = s.user.id;
    let prof = JSON.parse(localStorage.getItem("profile:" + uid) || "null");
    if(online()){
      const { data, error } = await sb.from("profiles").select("id,name,role").eq("id", uid).maybeSingle();
      if(!error){ prof = data; if(data) localStorage.setItem("profile:" + uid, JSON.stringify(data)); }
    }
    if(!prof){ await sb.auth.signOut(); session = null; showLogin("الحساب ده مش مفعّل في البرنامج. كلّم المدير يضيفك."); return; }
    profile = prof;
    /* تبديل الحساب على نفس الجهاز: البيانات والتعديلات المنتظرة بتاعة الحساب القديم تتمسح بس بعد التأكد من الحساب الجديد */
    try{ await locked(async () => { const owner = await idbMetaGet("owner");
      if(owner && owner !== uid){
        /* تعديلات الحساب القديم اللي لسه ما اتبعتتش بتتركن باسمه وترجع له لما يدخل تاني — مش بتتبعت باسم حد غيره ومش بتضيع */
        const left = await idbAll("pending");
        if(left.length){ const m = new Map([...((await idbMetaGet("parked:" + owner)) || []), ...left].map(p => [p.k, p])); await idbMetaSet("parked:" + owner, [...m.values()]);
          setTimeout(() => toastSafe(`على الجهاز ${m.size} تعديل من حساب تاني لسه ما اتبعتش — محفوظ لحد ما صاحبه يدخل`), 2500); }
        server.clear(); pending.clear(); await idbWrite("server", st => st.clear()); await idbWrite("pending", st => st.clear()); }
      await idbMetaSet("owner", uid);
      const mine = await idbMetaGet("parked:" + uid);
      if(mine?.length){ const have = new Set((await idbAll("pending")).map(p => p.k)); await idbWrite("pending", st => mine.forEach(p => { if(!have.has(p.k)) st.put(p); })); await idbMetaSet("parked:" + uid, []); }
    }); }catch{ session = null; showLogin("تعذر فتح البيانات المحفوظة على الجهاز. حدّث الصفحة وحاول تاني."); return; }
    document.body.classList.remove("auth-out"); $("#login").hidden = true;
    addAccountButtons();
    await loadLocal();
    try{ if(navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); }catch{}
    resolveReady();
    if(online()){ subscribeRealtime(); flush(); }
    updateSyncUi();
  }
  function addAccountButtons(){
    const f = document.querySelector(".side .ficons"); if(!f || f.querySelector("#btnPw")) return;
    const foot = document.querySelector(".side .foot"); if(foot && !document.getElementById("syncPill")) foot.insertAdjacentHTML("afterbegin", `<div class="syncpill ok" id="syncPill">متزامن</div>`);
    f.insertAdjacentHTML("beforeend", `<button type="button" class="lnk" id="btnInstall" hidden title="تثبيت البرنامج على الجهاز"><svg class="i" viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5M4 19h16"/></svg><span>تثبيت</span></button><button type="button" class="lnk" id="btnPw" title="تغيير كلمة السر"><svg class="i" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><span>كلمة السر</span></button><button type="button" class="lnk" id="btnOut" title="تسجيل الخروج"><svg class="i" viewBox="0 0 24 24"><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11"/></svg><span>خروج</span></button>`);
    document.getElementById("btnOut").onclick = async () => {
      await locked(syncPend).catch(() => {});
      if(pending.size && !confirmOut()) return;
      leaving = true; await sb.auth.signOut().catch(() => {}); await idbWrite("server", st => st.clear()); await idbWrite("pending", st => st.clear()); tellTabs("out"); location.reload(); };
    document.getElementById("btnPw").onclick = () => { if(!online()){ toastSafe("تغيير كلمة السر محتاج إنترنت"); return; } $("#pwBox").hidden = false; $("#pwNew").value = ""; $("#pwNew2").value = ""; $("#pwErr").hidden = true; $("#pwNew").focus(); };
    document.getElementById("btnInstall").onclick = async () => { if(!window.__installEvt) return; window.__installEvt.prompt(); await window.__installEvt.userChoice.catch(() => {}); window.__installEvt = null; document.getElementById("btnInstall").hidden = true; };
    if(window.__installEvt) document.getElementById("btnInstall").hidden = false;
  }
  let outArmed = 0;
  function confirmOut(){ if(Date.now() - outArmed < 4000) return true; outArmed = Date.now(); toastSafe(`فيه ${pending.size} تعديل لسه ماتبعتش. الخروج هيمسحهم — اضغط «خروج» تاني للتأكيد`); return false; }
  window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); window.__installEvt = e; const b = document.getElementById("btnInstall"); if(b) b.hidden = false; });

  document.addEventListener("DOMContentLoaded", async () => {
    $("#lgForm").addEventListener("submit", async e => {
      e.preventDefault();
      if(!online()){ showLogin("أول دخول محتاج إنترنت. بعد كده البرنامج بيشتغل من غير نت."); return; }
      const btn = $("#lgBtn"); btn.disabled = true; btn.textContent = "جارٍ الدخول…";
      const { data, error } = await sb.auth.signInWithPassword({ email: $("#lgEmail").value.trim(), password: $("#lgPass").value });
      btn.disabled = false; btn.textContent = "دخول";
      if(error){ showLogin(/invalid/i.test(error.message) ? "الإيميل أو كلمة السر غلط." : "تعذر الدخول. تحقق من الإنترنت وحاول تاني."); return; }
      enter(data.session);
    });
    $("#pwForm").addEventListener("submit", async e => {
      e.preventDefault(); const a = $("#pwNew").value, b = $("#pwNew2").value, er = $("#pwErr");
      if(a.length < 6){ er.textContent = "كلمة السر لازم تكون 6 حروف أو أرقام على الأقل."; er.hidden = false; return; }
      if(a !== b){ er.textContent = "كلمتين السر مش زي بعض."; er.hidden = false; return; }
      const { error } = await sb.auth.updateUser({ password: a });
      if(error){ er.textContent = "تعذر تغيير كلمة السر: " + error.message; er.hidden = false; return; }
      $("#pwBox").hidden = true; toastSafe("اتغيرت كلمة السر");
    });
    $("#pwCancel").onclick = () => $("#pwBox").hidden = true;
    // الدخول المحفوظ على الجهاز: لو مفيش نت (أو النت بطيء) والتوكن محتاج يتجدد، نفتح بالبيانات المحفوظة على طول
    // والتجديد بيحصل لوحده أول ما النت يرجع — مفيش حاجة بتتبعت للسيرفر من غير توكن صالح
    const stored = (() => { try{ const k = Object.keys(localStorage).find(x => /^sb-.+-auth-token$/.test(x)); const v = k && JSON.parse(localStorage.getItem(k)); return v?.user?.id ? v : null; }catch{ return null; } })();
    if(stored && !online()){ enter(stored); sb.auth.getSession().catch(() => {}); }
    else {
      const r = await Promise.race([sb.auth.getSession().catch(e => ({ error: e })), new Promise(res => setTimeout(() => res({ timeout: true }), 6000))]);
      if(r?.data?.session) enter(r.data.session);
      else if(stored && (r?.timeout || !online() || /fetch|network|retryable|timeout/i.test(`${r?.error?.name||""} ${r?.error?.message||""}`))) enter(stored);
      else showLogin(online() ? "" : "أول دخول محتاج إنترنت.");
    }
    window.addEventListener("online", () => { sb.auth.getSession().then(({ data }) => { if(data?.session){ setSession(data.session); if(uid) subscribeRealtime(); scheduleFlush(0); } }).catch(() => {}); });
  });
  sb.auth.onAuthStateChange((ev, s) => {
    if(s){ const back = loadedLocal && !session; setSession(s); if(back && session){ lastErr = ""; scheduleFlush(300); } }
    else if(ev === "SIGNED_OUT" && loadedLocal && !leaving){ session = null; lastErr = OUT_MSG; updateSyncUi(); }
  });

  /* ---------- تحديثات البرنامج نفسه ---------- */
  if("serviceWorker" in navigator && location.protocol !== "file:"){
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => { window.__swReg = reg; const chk = () => reg.update().catch(() => {}); setInterval(chk, 30 * 60 * 1000); document.addEventListener("visibilitychange", () => { if(!document.hidden) chk(); }); if(reg.waiting && navigator.serviceWorker.controller){ const b = document.getElementById("updBar"); if(b) b.hidden = false; }
      reg.addEventListener("updatefound", () => { const w = reg.installing; w && w.addEventListener("statechange", () => {
        if(w.state === "installed" && navigator.serviceWorker.controller){ const b = document.getElementById("updBar"); if(b) b.hidden = false; } }); });
    }).catch(() => {});
  }
  let reloading = false;
  if("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("controllerchange", () => { if(reloading) location.reload(); });
  window.__applyUpdate = async () => { reloading = true; if(pending.size && online()) await flush().catch(() => {}); const w = window.__swReg?.waiting; if(w) w.postMessage("skip"); else location.reload(); };
})();
