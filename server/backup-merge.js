const {createHash} = require('node:crypto');
const {isDeepStrictEqual: equal} = require('node:util');
const {COLLECTIONS,splitRecord,joinRecord,parseJsonCol} = require('./nodeMap');

const blobKeys = ['docs','gaji','meta','modules','staff','syer_cfg'];
const sections = {transactions:'tx',documents:'docs',clients:'clients',stock:'stock',gajiList:'gaji',staff:'staff',syerHistory:'syer'};
const object = o => o !== null && typeof o === 'object' && !Array.isArray(o);
const stamp = o => Number(o?._updatedAt) || 0;
const safeKey = k => !['__proto__','prototype','constructor'].includes(k);
const id = o => String(o?.id ?? '');
const validId = s => /^[a-z0-9_-]{1,40}$/i.test(s) && safeKey(s);
function invalid(message) { return Object.assign(new Error(message), {status:400}); }

function validate(d) {
  if (!object(d) || d.app !== 'MDE Finance Pro' || d.version !== '4.1' || !Array.isArray(d.transactions) ||
      !Number.isFinite(Date.parse(d.exportedAt)) || Date.parse(d.exportedAt) > Date.now()+300000)
    throw invalid('Format sandaran MDE Finance Pro v4.1 tidak sah.');
  for (const k of ['categories','notes','targets','syerCfg']) {
    if (Object.hasOwn(d,k) && (!object(d[k]) || Object.keys(d[k]).some(x=>!safeKey(x)))) throw invalid('Bahagian tidak sah: '+k);
  }
  if (d.categories && ['income','expense'].some(k=>Object.hasOwn(d.categories,k) &&
      (!Array.isArray(d.categories[k]) || d.categories[k].some(x=>typeof x!=='string' || x.length>100)))) throw invalid('Kategori tidak sah.');
  for (const [k] of Object.entries(sections)) {
    if (!Object.hasOwn(d,k)) continue;
    if (!Array.isArray(d[k]) || d[k].length > 15000) throw invalid('Bahagian tidak sah: '+k);
    const seen = new Set();
    for (const [i,r] of d[k].entries()) {
      const key = id(r).toLowerCase();
      if (!object(r) || !validId(id(r)) || seen.has(key) || Object.keys(r).some(x=>!safeKey(x)) ||
          (r._updatedAt!=null && (!Number.isSafeInteger(r._updatedAt) || r._updatedAt<0 || r._updatedAt>Date.now()+300000)))
        throw invalid('ID atau rekod tidak sah: '+k+' #'+(i+1));
      seen.add(key);
      if (k==='transactions' && (!['income','expense'].includes(r.type) || typeof r.amount!=='number' ||
          !Number.isFinite(r.amount) || Math.abs(r.amount)>=1e10 || typeof r.category!=='string' ||
          !r.category.trim() || r.category.length>100 || typeof r.date!=='string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !Number.isFinite(Date.parse(r.date)) ||
          new Date(r.date).toISOString().slice(0,10)!==r.date))
        throw invalid('Transaksi tidak sah: #'+(i+1));
    }
  }
}

const normalized = v => String(v??'').normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
const coreTxKey = r => JSON.stringify([String(r.date||''),normalized(r.type),Math.round(Number(r.amount)*100)]);
const strictTxKey = r => JSON.stringify([coreTxKey(r),normalized(r.category),normalized(r.desc),normalized(r.notes)]);
function rowKey(row){
  if(Array.isArray(row))return JSON.stringify(row.map(rowKey));
  if(object(row))return JSON.stringify(Object.keys(row).sort().map(k=>[k,rowKey(row[k])]));
  return JSON.stringify(row);
}
function moduleKey(row){
  const {id,_updatedAt,...details}=row;
  return rowKey(details);
}
function grouped(rows,keyOf) {
  const map=new Map();
  for(const row of rows){
    const k=keyOf(row);
    if(!map.has(k))map.set(k,[]);
    map.get(k).push(row);
  }
  return map;
}
function plan(d,state) {
  const stats = {added:0,updated:0,unchanged:0,protected:0,settingsAdded:0};
  const changes = {tx:[],syer:[],blobs:{}};
  const overlap={skipped:0,review:0,existingGroups:0};
  const txAliases=new Map(), txReview=new Set();
  function merge(base, incoming, deleted=new Set(), staff=false, txMode=false) {
    const byContent=grouped(base,txMode?strictTxKey:moduleKey);
    const byCore=txMode?grouped(base,coreTxKey):null;
    const seenExisting=new Set();
    if(txMode){
      for(const row of incoming||[]){
        const key=strictTxKey(row);
        if((byContent.get(key)||[]).length>1)seenExisting.add(key);
      }
      overlap.existingGroups=seenExisting.size;
    }
    const next = [...base], deltas=[];
    const byId = new Map(next.map((r,i)=>[id(r).toLowerCase(),i]));
    for (const r of incoming||[]) {
      const key=id(r).toLowerCase(), idx=byId.get(key);
      if (deleted.has(key)) {
        if(txMode)txReview.add(key);
        stats.protected++; continue;
      }
      if (idx===undefined) {
        const matches=byContent.get((txMode?strictTxKey:moduleKey)(r))||[];
        if(matches.length===1){
          if(txMode)txAliases.set(key,id(matches[0]));
          overlap.skipped++; continue;
        }
        // Do not guess whether a second transaction really took place.
        if(matches.length>1 || (txMode&&(byCore.get(coreTxKey(r))||[]).length)){
          if(txMode)txReview.add(key);
          overlap.review++; continue;
        }
        const newRecord={...r,id:id(r)};
        byId.set(key,next.length); next.push(newRecord); deltas.push(newRecord); stats.added++; continue;
      }
      const old=next[idx];
      const patch={...r,id:old.id};
      if (staff && !patch.photo) delete patch.photo;
      const combined={...old,...patch};
      const content = o=>Object.fromEntries(Object.entries(o).filter(([k])=>k!=='_updatedAt'));
      if (equal(content(old),content(combined))) {stats.unchanged++; continue;}
      if (stamp(r)<=stamp(old)) {stats.protected++; continue;}
      next[idx]=combined; deltas.push(combined); stats.updated++;
    }
    return {next,deltas};
  }
  const b=state.blobs, gaji=b.gaji||{}, meta=b.meta||{}, modules=b.modules||{};
  changes.tx=merge(state.tx,d.transactions,state.deletedTx,false,true).deltas;
  function remapLinks(records){
    return (records||[]).flatMap(r=>{
      const key=String(r.txId??'').toLowerCase();
      if(txReview.has(key)){overlap.review++;return [];}
      return [txAliases.has(key)?{...r,txId:txAliases.get(key)}:r];
    });
  }
  const legacyHist=Array.isArray(gaji.syerHist)?gaji.syerHist:[];
  const realIds=new Set(state.syer.map(r=>id(r).toLowerCase()));
  const history = [...state.syer,...legacyHist.filter(r=>!realIds.has(id(r).toLowerCase()))];
  changes.syer=merge(history,remapLinks(d.syerHistory),state.deletedSyer).deltas;
  function patch(key,fields) {
    const old=b[key]||{};
    const next={...old,...fields};
    if(!equal(old,next)) changes.blobs[key]=next;
  }
  function field(key, subkey, incoming, staff=false) {
    if(!incoming?.length) return;
    const result=merge(b[key]?.[subkey]||[],incoming,new Set(),staff);
    if(result.deltas.length) patch(key,{...changes.blobs[key],[subkey]:result.next});
  }
  function addMap(old,incoming){
    const result={...old};
    for(const [k,v] of Object.entries(incoming||{}))if(!Object.hasOwn(result,k)){result[k]=v;stats.settingsAdded++;}
    return result;
  }
  field('docs','docs',d.documents);
  field('gaji','list',remapLinks(d.gajiList));
  field('staff','list',d.staff,true);
  field('modules','clients',d.clients);
  field('modules','stock',d.stock);
  const cat={...(meta.cats||{})};
  for(const k of ['income','expense']){
    const old=Array.isArray(cat[k])?cat[k]:[];
    const extra=[...new Set(d.categories?.[k]||[])].filter(x=>!old.includes(x));
    if(extra.length){cat[k]=[...old,...extra];stats.settingsAdded+=extra.length;}
  }
  const notes=addMap(meta.notes,d.notes);
  if(!equal(meta.cats||{},cat)||!equal(meta.notes||{},notes))patch('meta',{cats:cat,notes});
  const targets=addMap(modules.targets,d.targets);
  if(!equal(modules.targets||{},targets))patch('modules',{...changes.blobs.modules,targets});
  // An existing setup (even an empty shareholder list) stays authoritative.
  if (!b.syer_cfg && !gaji.syerCfg && object(d.syerCfg) && Object.keys(d.syerCfg).length){
    const { _ts, ...cfg }=d.syerCfg;
    patch('syer_cfg',cfg);stats.settingsAdded++;
  }
  return {stats,changes,overlap};
}

async function prepare(conn,d,apply,token,resetEpoch=0) {
  validate(d);
  const lock=apply?' FOR UPDATE':'';
  const [data]=await conn.query('SELECT path,data FROM kv_blobs WHERE path IN (?) ORDER BY path'+lock,[blobKeys]);
  const blobs=Object.fromEntries(data.map(r=>[r.path,parseJsonCol(r.data)]));
  const [tx]=await conn.query('SELECT * FROM tx ORDER BY id'+lock);
  const [syer]=await conn.query('SELECT * FROM syer_hist ORDER BY id'+lock);
  if(!tx.length){
    const [legacy]=await conn.query("SELECT data FROM kv_blobs WHERE path = 'core'"+lock);
    if(parseJsonCol(legacy[0]?.data)?.tx?.length)
      throw Object.assign(new Error('Rekod lama perlu diselaraskan dahulu. Buka semula MDE+ DEV dan cuba lagi selepas penyelarasan.'),{status:409});
  }
  const result=plan(d,{
    blobs,tx:tx.filter(r=>!r.deleted_at).map(r=>joinRecord(r,COLLECTIONS.tx)),
    syer:syer.filter(r=>!r.deleted_at).map(r=>joinRecord(r,COLLECTIONS.syer_hist)),
    deletedTx:new Set(tx.filter(r=>r.deleted_at && Number(r.deleted_at)!==resetEpoch).map(r=>r.id.toLowerCase())),
    deletedSyer:new Set(syer.filter(r=>r.deleted_at && Number(r.deleted_at)!==resetEpoch).map(r=>r.id.toLowerCase()))
  });
  const digest=createHash('sha256').update(JSON.stringify([d,result,resetEpoch])).digest('hex');
  if(!apply) return {stats:result.stats,overlap:result.overlap,token:digest};
  if(token!==digest) throw Object.assign(new Error('Rekod telah berubah. Buka pratonton semula sebelum mengimport.'),{status:409});
  const now=Date.now();
  async function saveRows(cfg, rows){
    if(!rows.length)return;
    const cols=['id',...cfg.fields,cfg.blobCol,'updated_at','deleted_at'];
    const updates=cols.slice(1).map(c=>c+'=VALUES('+c+')').join(',');
    for(let i=0;i<rows.length;i+=250){
      const values=rows.slice(i,i+250).map(row=>{
        const record=splitRecord(row,cfg);
        return [id(row),...cfg.fields.map(f=>record.cols[f]),JSON.stringify(record.blob),now,null];
      });
      await conn.query('INSERT INTO '+cfg.table+' ('+cols.join(',')+') VALUES ? ON DUPLICATE KEY UPDATE '+updates,[values]);
    }
  }
  await saveRows(COLLECTIONS.tx,result.changes.tx);
  await saveRows(COLLECTIONS.syer_hist,result.changes.syer);
  for(const [key,value] of Object.entries(result.changes.blobs)){
    await conn.query('INSERT INTO kv_blobs (path,data,updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE data=VALUES(data),updated_at=VALUES(updated_at)',
      [key,JSON.stringify({...value,_ts:now}),now]);
  }
  return {stats:result.stats,overlap:result.overlap,ok:true};
}
module.exports={validate,plan,prepare};
