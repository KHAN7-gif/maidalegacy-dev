const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {validate,plan,prepare}=require('../server/backup-merge');
const now=Date.now();
const tx=(id,amount,_updatedAt=0)=>({id,date:'2026-01-01',type:'income',category:'Test',amount,_updatedAt});
const backup=changes=>({app:'MDE Finance Pro',version:'4.1',exportedAt:new Date(now).toISOString(),transactions:[],...changes});
const empty={tx:[],syer:[],blobs:{},deletedTx:new Set(),deletedSyer:new Set()};

test('updates same ID only for newer data; preserves newer, deleted and unrelated records',()=>{
  const data=backup({transactions:[tx('changed',12,now),tx('stale',10,now-10),tx('deleted',10,now),tx('new',7)]});
  validate(data);
  const a=plan(data,{...empty,tx:[tx('changed',10),tx('stale',20,now),tx('unrelated',1)],deletedTx:new Set(['deleted'])});
  assert.deepEqual(a.stats,{added:1,updated:1,unchanged:0,protected:2,settingsAdded:0});
  assert.deepEqual(a.changes.tx.map(x=>[x.id,x.amount]),[['changed',12],['new',7]]);
  const replay=plan(data,{...empty,tx:[...a.changes.tx,tx('stale',20,now)],deletedTx:new Set(['deleted'])});
  assert.equal(replay.changes.tx.length,0);
});

test('merges modules and distinct transaction IDs with the same amount, keeping notes and photos',()=>{
  const data=backup({transactions:[tx('first',10),tx('second',10)],clients:[{id:2,name:'New'}],
    notes:{today:'imported',tomorrow:'new'},stock:[{id:3}],staff:[{id:'s',name:'Updated',photo:'',_updatedAt:now}]});
  const a=plan(data,{...empty,blobs:{modules:{clients:[{id:1}],reminders:['preserved']},
     meta:{notes:{today:'current'}},staff:{list:[{id:'s',name:'Old',photo:'keep'}]}}});
  assert.equal(a.changes.tx.length,2);
  assert.deepEqual(a.changes.blobs.modules.clients.map(x=>String(x.id)),['1','2']);
  assert.deepEqual(a.changes.blobs.modules.reminders,['preserved']);
  assert.deepEqual(a.changes.blobs.meta.notes,{today:'current',tomorrow:'new'});
  assert.equal(a.changes.blobs.staff.list[0].photo,'keep');
});

test('rejects malformed data and duplicate IDs before writing',()=>{
  assert.throws(()=>validate(backup({transactions:[tx('x',10),tx('X',20)]})),/tidak sah/);
  assert.throws(()=>validate(backup({transactions:[{...tx('x',10),date:'2026-02-30'}]})),/tidak sah/);
  assert.throws(()=>validate(backup({notes:JSON.parse('{"__proto__":{}}')})),/tidak sah/);
});

test('preview does not write; changed authoritative data invalidates confirmation',async()=>{
  const writes=[];
  let rows=[];
  const conn={query:async(sql,values)=>{
    if(sql.startsWith('INSERT')){writes.push([sql,values]);return [[]];}
    if(sql.includes('FROM tx ')) return [rows];
    return [[]];
  }};
  const data=backup({transactions:[tx('r',25,now-100)]});
  const first=await prepare(conn,data,false);
  assert.equal(writes.length,0);
  rows=[{...tx('r',11),extra:{_updatedAt:now}}];
  await assert.rejects(()=>prepare(conn,data,true,first.token),/Rekod telah berubah/);
  assert.equal(writes.length,0);
  rows=[];
  await prepare(conn,data,true,first.token);
  assert.equal(writes.length,1);
  assert.match(writes[0][0],/ON DUPLICATE KEY UPDATE/);
});

test('file picker sends preview first, then confirmation token only on approval',async()=>{
  const html=fs.readFileSync('public/index.html','utf8');
  const code=html.slice(html.indexOf('async function importBackupV41('),html.indexOf('function importExcelFile('));
  let calls=[], approved=false, chooser, pending, notices=[];
  const ctx={document:{createElement:()=>({click(){chooser=this;}})},FileReader:class{
    readAsText(f){pending=this.onload({target:{result:f}});}
  },fetch:async(url,{body})=>{
    calls.push(JSON.parse(body));
    return {ok:true,json:async()=>({stats:{added:1,updated:0,unchanged:0,protected:0,settingsAdded:0},token:'abc'})};
  },_apiUrl:x=>'/api/'+x,_apiHeaders:x=>x,_dirtyTx:new Set(),_deadTx:new Set(),_metaDirty:false,
  alert:x=>notices.push(x),confirm:()=>approved,localStorage:{removeItem(){}},pullFromCloud:async()=>{}};
  vm.runInNewContext(code,ctx);
  async function choose(){ctx.importJSON();chooser.onchange({target:{files:[JSON.stringify(backup())]}});await pending;}
  await choose();assert.equal(calls.length,1);assert.equal(calls[0].token,undefined);
  approved=true;await choose();assert.equal(calls.length,3);assert.equal(calls[2].token,'abc');
  assert.match(notices.at(-1),/Import disimpan/);
});

test('re-keyed import avoids same content and holds ambiguous transactions for review',()=>{
  const existing={...tx('legacy-a',25),desc:' Pendapatan  Harian ',notes:''};
  const file=backup({transactions:[
    {...tx('source-a',25),desc:'pendapatan harian'},
    {...tx('source-b',25),desc:'other'},
    {...tx('source-c',26),desc:'genuinely new'}
  ],gajiList:[{id:'salary-a',txId:'source-a'},{id:'salary-b',txId:'source-b'}]});
  const result=plan(file,{...empty,tx:[existing]});
  assert.deepEqual(result.changes.tx.map(r=>r.id),['source-c']);
  assert.deepEqual(result.changes.blobs.gaji.list,[{id:'salary-a',txId:'legacy-a'}]);
  assert.deepEqual(result.overlap,{skipped:1,review:2,existingGroups:0});
});
test('already overlapping records are counted, never deleted or guessed',()=>{
  const same=id=>({...tx(id,25),desc:'same'});
  const file=backup({transactions:[same('file')]});
  const result=plan(file,{...empty,tx:[same('dev1'),same('dev2')]});
  assert.deepEqual(result.changes.tx,[]);
  assert.deepEqual(result.overlap,{skipped:0,review:1,existingGroups:1});
});

test('does not overwrite a matching module record merely because its ID changed',()=>{
  const file=backup({clients:[{id:'incoming',name:'A',tier:'B'}]});
  const result=plan(file,{...empty,blobs:{modules:{clients:[{tier:'B',name:'A',id:'existing'}]}}});
  assert.equal(result.overlap.skipped,1);
  assert.deepEqual(result.changes.blobs,{});
});
test('explicit import after Reset DEV can restore reset entries but not ordinary deletions',async()=>{
  const epoch=Date.now(), payload=backup({transactions:[tx('reset',25),tx('manual',50)]});
  const writes=[];
  const conn={query:async(sql,values)=>{
    if(sql.startsWith('INSERT')){writes.push(values);return [[]];}
    if(sql.includes('FROM tx '))return [[{id:'reset',deleted_at:epoch},{id:'manual',deleted_at:epoch-10}]];
    return [[]];
  }};
  const preview=await prepare(conn,payload,false,null,epoch);
  assert.equal(preview.stats.added,1);
  assert.equal(preview.stats.protected,1);
  await prepare(conn,payload,true,preview.token,epoch);
  assert.equal(writes[0][0][0][0],'reset');
  assert.equal(writes[0][0][0].at(-1),null);
});
