const crypto = require('node:crypto');
const {parseJsonCol} = require('./nodeMap');
const epochPath = '__dev_ops_reset';
const phrase = 'RESET DEV';
const tables = ['tx','ps','gaji_hist','syer_hist'];
const empty = {
  core:{tx:[],notes:{}}, meta:{notes:{}},
  modules:{clients:[],stock:[],reminders:[]},
  docs:{docs:[],sigs:{}}, gaji:{list:[],syerHist:[]},
  staff:{list:[]}, psbooking_legacy:{bks:[]}
};
const blobs = Object.keys(empty).sort();
const resetResources = new Set(['tx','ps','gaji/hist','syer/hist','core','meta','modules','docs','gaji','staff','psbooking','ps_meta','syer/cfg']);
const fail=(status,message)=>Object.assign(new Error(message),{status});
function secureEqual(left,right){
  const digest=v=>crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest(left), digest(right));
}
function assertDevGate(req){
  const auth=req.get('Authorization')||'', expected=process.env.DEV_HTTP_AUTH_SHA256||'';
  if(process.env.APP_ENV!=='development'||process.env.RAILWAY_ENVIRONMENT_NAME!=='development'||
     !/_dev$/.test(process.env.DEV_DB_NAME||'')||!/_dev$/.test(process.env.DEV_DB_USER||'')||
     !/^[a-f0-9]{64}$/.test(expected)||auth.length>512||!/^Basic [A-Za-z0-9+/=]+$/i.test(auth)||
     !secureEqual(crypto.createHash('sha256').update(Buffer.from(auth.slice(6),'base64')).digest('hex'),expected)){
    throw fail(403,'Reset hanya untuk akses terlindung MDE+ DEV.');
  }
}
async function assertAdmin(conn,body){
  const {username,password}=body||{};
  if(typeof username!=='string'||username.length>100||typeof password!=='string'||!password||password.length>512)
    throw fail(403,'Kata laluan Admin diperlukan.');
  const [rows]=await conn.query("SELECT data FROM kv_blobs WHERE path='users'");
  const users=parseJsonCol(rows[0]?.data);
  const user=users?.list?.find(u=>typeof u.username==='string' && u.username.toLowerCase()===username.trim().toLowerCase());
  if(!user||user.role!=='Admin'||typeof user.password!=='string'||!secureEqual(Buffer.from(password+'_mde_salt','utf8').toString('base64'),user.password)){
    throw fail(403,'Kata laluan Admin tidak sepadan.');
  }
}
async function state(conn,lock=false){
  if(lock)await conn.query("INSERT IGNORE INTO kv_blobs (path,data,updated_at) VALUES (?,JSON_OBJECT('epoch',0),0)",[epochPath]);
  const [rows]=await conn.query('SELECT data FROM kv_blobs WHERE path=?'+(lock?' FOR UPDATE':''),[epochPath]);
  return parseJsonCol(rows[0]?.data)||{epoch:0};
}
async function guard(conn,req){
  const {epoch}=await state(conn,true);
  if(epoch&&String(epoch)!==req.get('X-MDE-Operations-Epoch'))
    throw Object.assign(fail(409,'Versi data telah berubah. Muat semula MDE+ DEV.'),{epoch});
}
function plan(source){
  const patches={},snapshotBlobs={},counts={};
  for(const [k,r] of Object.entries(source.records))counts[k]=r.length;
  for(const [k,value] of Object.entries(source.blobs)){
    const keep={...value}, archived={};
    for(const [field,blank] of Object.entries(empty[k])){
      if(!Object.hasOwn(keep,field))continue;
      const original=keep[field];
      const n=original&&typeof original==='object'?Object.keys(original).length:(original?1:0);
      if(n){
        archived[field]=original;
        keep[field]=blank;counts[k+'.'+field]=n;
      }
    }
    if(Object.keys(archived).length){patches[k]=keep;snapshotBlobs[k]=archived;}
  }
  return {counts,patches,snapshotBlobs};
}
async function inspect(conn){
  const records={};
  for(const t of tables){
    const [rows]=await conn.query('SELECT * FROM '+t+' WHERE deleted_at IS NULL ORDER BY id');
    records[t]=rows;
  }
  const [rows]=await conn.query('SELECT path,data FROM kv_blobs WHERE path IN (?) ORDER BY path',[blobs]);
  return {records,blobs:Object.fromEntries(rows.map(row=>[row.path,parseJsonCol(row.data)||{}]))};
}
function tokenFor(source,epoch,expires){
  return crypto.createHmac('sha256',process.env.DEV_HTTP_AUTH_SHA256||'').update(JSON.stringify([source,epoch,expires])).digest('hex');
}
async function run(conn,req,apply=false){
  assertDevGate(req);
  const current=await state(conn,apply);
  await assertAdmin(conn,req.body);
  const source=await inspect(conn);
  const p=plan(source);
  const count=Object.values(p.counts).reduce((a,b)=>a+b,0);
  if(!apply){
    const expires=Date.now()+5*60000;
    return {ok:true,count,counts:p.counts,expires,token:tokenFor(source,current.epoch,expires)};
  }
  const {token,expires,confirmation}=req.body||{};
  if(confirmation!==phrase || typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!Number.isSafeInteger(expires)||
     expires<Date.now()||!secureEqual(token,tokenFor(source,current.epoch,expires))){
    throw fail(409,'Pratonton sudah tamat atau rekod telah berubah. Semak semula sebelum reset.');
  }
  if(!count)return {ok:true,count:0,epoch:current.epoch};
  const epoch=Math.max(Date.now(),Number(current.epoch)+1);
  const snapshotId='__ops_snapshot_'+epoch;
  const snapshot={format:'MDE DEV Pre-Reset v1',createdAt:new Date(epoch).toISOString(),records:source.records,blobs:p.snapshotBlobs};
  await conn.query('INSERT INTO kv_blobs(path,data,updated_at) VALUES (?,?,?)',[snapshotId,JSON.stringify(snapshot),epoch]);
  for(const t of tables){
    if(p.counts[t])await conn.query('UPDATE '+t+' SET updated_at=?, deleted_at=? WHERE deleted_at IS NULL',[epoch,epoch]);
  }
  for(const [k,value] of Object.entries(p.patches)){
    await conn.query('UPDATE kv_blobs SET data=?,updated_at=? WHERE path=?',[JSON.stringify({...value,_ts:epoch}),epoch,k]);
  }
  await conn.query('UPDATE kv_blobs SET data=?,updated_at=? WHERE path=?',[JSON.stringify({epoch,snapshotId}),epoch,epochPath]);
  return {ok:true,count,epoch,snapshotId};
}
async function latestSnapshot(conn,req){
  assertDevGate(req);await assertAdmin(conn,req.body);
  const {snapshotId}=await state(conn);
  if(!snapshotId)throw fail(404,'Belum ada sandaran daripada Reset DEV.');
  const [rows]=await conn.query('SELECT data FROM kv_blobs WHERE path=?',[snapshotId]);
  if(!rows.length)throw fail(404,'Sandaran tidak ditemui.');
  return {snapshot:parseJsonCol(rows[0].data)};
}
module.exports={assertDevGate,assertAdmin,guard,state,plan,run,latestSnapshot,resetResources};
