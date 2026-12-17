const crypto=require('node:crypto');
const {parseJsonCol,joinRecord,COLLECTIONS}=require('./nodeMap');
const bad=(message,status=400)=>Object.assign(new Error(message),{status});
const fields=['id','station','type','players','payment','mula','tamat','amt','status'];
function parseCSV(value){
  if(typeof value!=='string'||Buffer.byteLength(value)>1000000)throw bad('Pilih fail CSV tempahan di bawah 1 MB.');
  const rows=[];let row=[],cell='',quoted=false,closed=false;
  const endCell=()=>{row.push(cell);cell='';closed=false;};
  const endRow=()=>{endCell();if(row.some(v=>v.trim()))rows.push(row);row=[];};
  const text=value.replace(/^\uFEFF/,'');
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){
      if(c==='"'&&text[i+1]==='"'){cell+='"';i++;}
      else if(c==='"'){quoted=false;closed=true;}
      else cell+=c;
    }else if(c===',')endCell();
    else if(c==='\r'||c==='\n'){if(c==='\r'&&text[i+1]==='\n')i++;endRow();}
    else if(c==='"'&&!cell&&!closed)quoted=true;
    else if(c==='"'||closed)throw bad('Petikan CSV tidak sah.');
    else cell+=c;
  }
  if(quoted)throw bad('Petikan CSV belum ditutup.');
  if(row.length||cell||closed)endRow();
  const names=(rows.shift()||[]).map(s=>s.trim().toLowerCase());
  if(!fields.every(x=>names.includes(x))||new Set(names).size!==names.length||rows.length<1||rows.length>12000)
    throw bad('Fail bukan eksport PS Booking yang sah.');
  const positions=Object.fromEntries(fields.map(f=>[f,names.indexOf(f)]));
  return rows.map((row,i)=>{
    if(row.length!==names.length)throw bad('Bilangan lajur tidak sah pada baris '+(i+2)+'.');
    return Object.fromEntries(fields.map(f=>[f,row[positions[f]].trim()]));
  });
}
const day=s=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const iso=s=>/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/i.test(s)&&day(s.slice(0,10))&&Number.isFinite(Date.parse(s));
const deployedType=id=>id<=5?'ps5':id<=10?'ps4':'eracing';
const type=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'').replace(/^simracing$/,'eracing');
function slot(r){
  if(!r.st||!r.et||r.timeUnknown||!iso(r.st)||!iso(r.et))return '';
  return [r.sid,new Date(r.st).toISOString(),new Date(r.et).toISOString()].join('|');
}
function convert(raw,catalog){
  if(!/^[a-z0-9_-]{1,40}$/i.test(raw.id))return null;
  const byName=catalog.filter(s=>String(s.name||'').trim().toLowerCase()===raw.station.toLowerCase());
  const number=raw.station.match(/^(?:station|stesen)\s*(\d{1,2})$/i)?.[1];
  const station=byName.length===1?byName[0]:(byName.length===0?catalog.find(s=>String(s.id)===String(number)):null);
  const sid=Number(station?.id);
  if(!Number.isSafeInteger(sid)||sid<1||type(station.type)!==type(raw.type))return null;
  if(!/^\d+(?:\.\d{1,2})?$/.test(raw.amt)||Number(raw.amt)>=1e10||
    !/^\d+$/.test(raw.players)||+raw.players<1||+raw.players>16||!['cash','qr','fpx'].includes(raw.payment.toLowerCase()))return null;
  const row={id:raw.id,sid,players:+raw.players,amt:+raw.amt,payment:raw.payment.toLowerCase(),status:'s',importSource:'ps-booking-csv'};
  if(day(raw.mula)&&raw.mula===raw.tamat)return {...row,date:raw.mula,st:null,et:null,dur:null,timeUnknown:true};
  if(!iso(raw.mula)||!iso(raw.tamat))return null;
  const a=Date.parse(raw.mula),b=Date.parse(raw.tamat),hours=(b-a)/3600000;
  if(hours<=0||hours>48)return null;
  return {...row,date:new Date(a+28800000).toISOString().slice(0,10),st:new Date(a).toISOString(),
    et:new Date(b).toISOString(),dur:Math.floor(hours),durationHours:hours};
}
function calculate(csv,{existing=[],catalog=[],resetEpoch=0,nextNo=1}={}){
  const rows=parseCSV(csv);
  if(!catalog.length)catalog=Array.from({length:12},(_,i)=>({id:i+1,name:'Station '+(i+1),type:deployedType(i+1)}));
  const oldById=new Map(existing.map(r=>[String(r.id).toLowerCase(),r]));
  const slots=new Map();
  for(const b of existing){
    if(b.deleted_at||b.status==='x')continue;
    const k=slot(b);if(k)slots.set(k,b);
  }
  const out=[], stats={rows:rows.length,added:0,skipped:0,review:0,ignored:0,unknownHours:0,totalRevenue:0,firstMonth:'',lastMonth:''};
  let cents=0;
  const seen=new Set();
  for(const a of rows){
    if(a.status.toLowerCase()!=='s'){stats.ignored++;continue;}
    const b=convert(a,catalog);
    if(!b){stats.review++;continue;}
    const key=b.id.toLowerCase();
    const old=oldById.get(key);
    if(seen.has(key)||(old&&(!old.deleted_at||Number(old.deleted_at)!==resetEpoch))){stats.skipped++;continue;}
    seen.add(key);
    const k=slot(b);
    if(k&&slots.has(k)){
      const other=slots.get(k);
      if(+other.amt===b.amt&&+other.players===b.players&&other.payment===b.payment)stats.skipped++;
      else stats.review++;
      continue;
    }
    if(k)slots.set(k,b);
    out.push({...b,no:nextNo++});
    stats.added++;cents+=Math.round(b.amt*100);
    if(b.timeUnknown)stats.unknownHours++;
    const month=b.date.slice(0,7);
    if(!stats.firstMonth||month<stats.firstMonth)stats.firstMonth=month;
    if(month>stats.lastMonth)stats.lastMonth=month;
  }
  stats.totalRevenue=cents/100;
  return {out,stats,nextNo};
}
async function prepare(conn,csv,{token,expires,epoch}){
  const [dbRows]=await conn.query('SELECT * FROM ps ORDER BY id');
  const records=dbRows.map(r=>({...joinRecord(r,COLLECTIONS.ps),deleted_at:r.deleted_at}));
  const [config]=await conn.query("SELECT path,data FROM kv_blobs WHERE path IN ('ps_stations','ps_meta','psbooking_legacy')");
  const settings=Object.fromEntries(config.map(r=>[r.path,parseJsonCol(r.data)]));
  if(!dbRows.length&&settings.psbooking_legacy?.bks?.length)throw bad('Segerakkan dahulu tempahan lama dalam PS Booking.',409);
  const meta=settings.ps_meta||{};
  const nextNo=dbRows.reduce((n,r)=>Math.max(n,(+r.no||0)+1),Math.max(1,+meta.nid||1));
  const plan=calculate(csv,{existing:records,catalog:settings.ps_stations?.list||[],nextNo,resetEpoch:epoch});
  const windowUntil=token?expires:Date.now()+300000;
  const digest=crypto.createHmac('sha256',process.env.DEV_HTTP_AUTH_SHA256||'').update(JSON.stringify([csv,epoch,windowUntil,plan])).digest('hex');
  if(!token)return {stats:plan.stats,token:digest,expires:windowUntil};
  if(token!==digest||!Number.isSafeInteger(expires)||expires<Date.now())
    throw bad('Pratonton tamat atau data berubah. Pilih fail semula untuk semakan.',409);
  const now=Date.now();
  for(let i=0;i<plan.out.length;i+=250){
    const vals=plan.out.slice(i,i+250).map(({id,sid,no,date,status,amt,players,dur,payment,st,et,...extra})=>
      [id,sid,no,date,status,amt,players,dur,payment,st,et,JSON.stringify(extra),now,null]);
    await conn.query('INSERT INTO ps (id,sid,no,date,status,amt,players,dur,payment,st,et,extra,updated_at,deleted_at) VALUES ? ON DUPLICATE KEY UPDATE sid=VALUES(sid),no=VALUES(no),date=VALUES(date),status=VALUES(status),amt=VALUES(amt),players=VALUES(players),dur=VALUES(dur),payment=VALUES(payment),st=VALUES(st),et=VALUES(et),extra=VALUES(extra),updated_at=VALUES(updated_at),deleted_at=NULL',[vals]);
  }
  if(plan.out.length)await conn.query("INSERT INTO kv_blobs (path,data,updated_at) VALUES ('ps_meta',?,?) ON DUPLICATE KEY UPDATE data=VALUES(data),updated_at=VALUES(updated_at)",[JSON.stringify({...meta,nid:plan.nextNo,_ts:now}),now]);
  return {stats:plan.stats,ok:true};
}
module.exports={parseCSV,calculate,prepare};
