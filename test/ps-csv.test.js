const test=require('node:test'),assert=require('node:assert/strict'),{parseCSV,calculate,prepare}=require('../server/ps-csv');
const h='ID,Station,Type,Players,Payment,Mula,Tamat,Amt,Status\r\n';
const one='1,Station 4,PS5,2,qr,2026-12-31T16:15:00.000Z,2026-12-31T17:45:00.000Z,15,s';
const two='2,Station 11,eRacing,1,cash,2026-12-17,2026-12-17,15,s';
test('parses exported and RFC-style quoted headers and rows',()=>{
  assert.equal(parseCSV('\uFEFF'+h+one+'\r\n').length,1);
  assert.equal(parseCSV(h+one.replace('Station 4','"Station 4"'))[0].station,'Station 4');
  assert.throws(()=>parseCSV('date,amount\n2026-12-17,15'),/eksport PS Booking/);
});
test('tracks MYT date and real duration and date-only records without fabricated times',()=>{
  const v=calculate(h+one+'\n'+two);
  assert.equal(v.out[0].date,'2027-01-01');
  assert.equal(v.out[0].durationHours,1.5);
  assert.equal(v.out[1].timeUnknown,true);
  assert.equal(v.out[1].dur,null);
  assert.equal(v.out[1].st,null);
  assert.equal(v.stats.unknownHours,1);
  assert.equal(v.stats.totalRevenue,30);
  assert.equal(calculate(h+one+'\n'+two,{existing:v.out}).stats.added,0);
});
test('keeps separate IDs for date-only records, but not an identical timed slot',()=>{
  const v=calculate(h+[one,one.replace(/^1,/,'3,'),two,two.replace(/^2,/,'4,')].join('\n'));
  assert.equal(v.stats.added,3);
  assert.equal(v.stats.skipped,1);
  assert.equal(v.stats.unknownHours,2);
});
test('does not overwrite existing records or revive manually deleted ones',()=>{
  const data={id:'1',deleted_at:20};
  assert.equal(calculate(h+one,{existing:[data],resetEpoch:10}).stats.skipped,1);
  assert.equal(calculate(h+one,{existing:[data],resetEpoch:20}).stats.added,1);
  assert.equal(calculate(h+one.replace('Station 4','Station 7')).stats.review,1);
});
test('preview writes nothing; successful apply writes only booking and serial metadata',async()=>{
  const writes=[];
  const db={async query(sql,args){if(sql.startsWith('INSERT'))writes.push([sql,args]);return [[]];}};
  const v=await prepare(db,h+one,{epoch:0});
  assert.deepEqual(writes,[]);
  await assert.rejects(()=>prepare(db,h+two,{epoch:0,token:v.token,expires:v.expires}),/Pratonton/);
  assert.deepEqual(writes,[]);
  await prepare(db,h+one,{epoch:0,token:v.token,expires:v.expires});
  assert.match(writes[0][0],/^INSERT INTO ps /);
  assert.match(writes[1][0],/ps_meta/);
});
