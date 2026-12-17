const test=require('node:test'), assert=require('node:assert/strict'), crypto=require('node:crypto');
const ops=require('../server/ops-reset');
const creds=Buffer.from('test-user:test-http-gate');
process.env.APP_ENV='development';
process.env.RAILWAY_ENVIRONMENT_NAME='development';
process.env.DEV_DB_NAME='unit_dev';
process.env.DEV_DB_USER='unit_dev';
process.env.DEV_HTTP_AUTH_SHA256=crypto.createHash('sha256').update(creds).digest('hex');
const req=(body={},headers={})=>({body:{username:'Test',password:'test-app-password',...body},get:k=>headers[k]??(k==='Authorization'?'Basic '+creds.toString('base64'):undefined)});
const mock=()=>{
  const mutations=[];
  const sets={tx:[{id:'test-tx'}],ps:[{id:'test-ps'}],gaji_hist:[],syer_hist:[]};
  let epoch=0;
  const conn={query:async(sql,args)=>{
    if(sql.includes("WHERE path='users'"))
      return [[{data:{list:[{username:'test',role:'Admin',password:Buffer.from('test-app-password_mde_salt').toString('base64')}]}}]];
    if(sql.startsWith('SELECT path,data'))return [[
      {path:'meta',data:{notes:{day:'test'},cats:{income:['A']}}},
      {path:'modules',data:{clients:[{id:1}],targets:{month:1},stock:[],reminders:[]}},
      {path:'gaji',data:{list:[{id:'test-gaji'}],syerCfg:{keep:true}}},
      {path:'psbooking_legacy',data:{bks:[{id:'legacy'}],nid:99}}
    ]];
    if(sql.startsWith('SELECT data FROM kv_blobs'))return [[{data:{epoch}}]];
    if(sql.startsWith('SELECT * FROM '))return [sets[sql.split(' ')[3]]];
    if(sql.startsWith('INSERT IGNORE'))return [[]];
    mutations.push({sql,args});
    if(args?.[2]==='__dev_ops_reset')epoch=JSON.parse(args[0]).epoch;
    return [[]];
  }};
  return {conn,sets,mutations};
};
test('wrong environment gate or non-admin blocks reset preview',async()=>{
  const {conn,mutations}=mock();
  await assert.rejects(()=>ops.run(conn,req({},{Authorization:'Basic invalid'})),/terlindung/);
  await assert.rejects(()=>ops.run(conn,req({password:'incorrect'})),/tidak sepadan/);
  assert.deepEqual(mutations,[]);
});
test('preview does not write; stale preview or wrong phrase cannot reset',async()=>{
  const {conn,sets,mutations}=mock();
  const p=await ops.run(conn,req());
  assert.deepEqual(mutations,[]);
  assert.equal(p.counts.tx,1);
  await assert.rejects(()=>ops.run(conn,req({...p,confirmation:'RESET'}),true),/tamat/);
  sets.tx.push({id:'new record'});
  await assert.rejects(()=>ops.run(conn,req({...p,confirmation:'RESET DEV'}),true),/berubah/);
  assert.deepEqual(mutations,[]);
});
test('snapshot precedes writes, records are archived, settings kept, old browser cannot write',async()=>{
  const {conn,mutations}=mock();
  const p=await ops.run(conn,req());
  const out=await ops.run(conn,req({...p,confirmation:'RESET DEV'}),true);
  assert.ok(out.snapshotId);
  const [snap,...writes]=mutations;
  assert.match(snap.args[0],/^__ops_snapshot_/);
  const backup=JSON.parse(snap.args[1]);
  assert.equal(backup.records.tx[0].id,'test-tx');
  assert.equal(backup.blobs.gaji.list[0].id,'test-gaji');
  assert.deepEqual(JSON.parse(writes.find(w=>w.args?.[2]==='modules').args[0]).targets,{month:1});
  assert.deepEqual(JSON.parse(writes.find(w=>w.args?.[2]==='gaji').args[0]).syerCfg,{keep:true});
  assert.deepEqual(JSON.parse(writes.find(w=>w.args?.[2]==='meta').args[0]).cats,{income:['A']});
  assert.ok(!writes.some(w=>w.args?.[2]==='users'));
  await assert.rejects(()=>ops.guard(conn,req()),e=>e.status===409&&e.epoch===out.epoch);
  await ops.guard(conn,req({}, {'X-MDE-Operations-Epoch':String(out.epoch)}));
});
