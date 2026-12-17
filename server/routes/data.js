// Generic Firebase-REST-shaped API: GET/PUT/PATCH/DELETE over the paths
// defined in nodeMap.js, plus a "/_changes?since=" delta endpoint used by
// the front-end's polling-based replacement for Firebase's SSE stream.
const express = require('express');
const pool = require('../db');
const {AsyncLocalStorage} = require('node:async_hooks');
const ops = require('../ops-reset');
const scopedConnection = new AsyncLocalStorage();
const db = () => scopedConnection.getStore() || pool;
const resetAttempts = require('express-rate-limit').rateLimit({windowMs:60000,limit:15,standardHeaders:true,legacyHeaders:false});
const { NODE_MAP, COLLECTIONS, resolveNode, splitRecord, joinRecord, parseJsonCol } = require('../nodeMap');

const router = express.Router();

router.get('/_ping', (req, res) => res.json({ ok: true, time: Date.now() }));

// DEV only: dry-run, then merge against the locked authoritative records.
router.post('/_backup_merge_v41', async (req,res) => {
  let conn;
  try {
    const {backup,token}=req.body||{};
    if(token!=null && (typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))) return res.status(400).json({error:'Pratonton tidak sah.'});
    conn=await pool.getConnection();
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.beginTransaction();
    if(token!=null)await ops.guard(conn,req);
    const {epoch}=await ops.state(conn);
    const result=await require('../backup-merge').prepare(conn,backup,token!=null,token,epoch);
    await conn.commit();
    res.json(result);
  } catch(e) {
    if(conn) await conn.rollback().catch(()=>{});
    if(!e.status) console.error('[backup-merge]',e.code||e.name);
    res.status(e.status||500).json({error:e.status?e.message:'Import tidak dapat disimpan. Cuba semula.',epoch:e.epoch});
  } finally { if(conn) conn.release(); }
});


router.post('/_dev_ps_csv',resetAttempts,async(req,res)=>{
  let conn;
  try{
    ops.assertDevGate(req);
    const {csv,token,expires}=req.body||{};
    if(token!=null&&(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)))return res.status(400).json({error:'Pratonton tidak sah.'});
    conn=await pool.getConnection();
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.beginTransaction();
    if(token!=null)await ops.guard(conn,req);
    await ops.assertAdmin(conn,req.body);
    const {epoch}=await ops.state(conn);
    const result=await require('../ps-csv').prepare(conn,csv,{token,expires,epoch});
    await conn.commit();
    res.json(result);
  }catch(e){
    if(conn)await conn.rollback().catch(()=>{});
    if(!e.status)console.error('[ps-csv]',e.code||e.name);
    res.status(e.status||500).json({error:e.status?e.message:'Import tempahan tidak dapat disimpan.',epoch:e.epoch});
  }finally{ if(conn)conn.release(); }
});

router.get('/_dev_ops_epoch', async (req,res) => {
  try {res.json({epoch:(await ops.state(pool)).epoch});}
  catch(e){res.status(503).json({error:'Data DEV tidak dapat disemak.'});}
});
router.post('/_dev_ops_reset/:action',resetAttempts,async(req,res)=>{
  let conn;
  try{
    const a=req.params.action;
    if(!['preview','apply','download'].includes(a))return res.sendStatus(404);
    ops.assertDevGate(req);
    conn=await pool.getConnection();
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.beginTransaction();
    const result=a==='download'?await ops.latestSnapshot(conn,req):await ops.run(conn,req,a==='apply');
    await conn.commit();
    res.json(result);
  }catch(e){
    if(conn)await conn.rollback().catch(()=>{});
    if(!e.status)console.error('[ops-reset]',e.code||e.name);
    res.status(e.status||500).json({error:e.status?e.message:'Reset tidak dapat disimpan. Semak semula sebelum cuba lagi.'});
  }finally{ if(conn)conn.release(); }
});

router.all('*', async (req, res) => {
  const fullPath = req.path.replace(/^\/+/, '');
  const match = resolveNode(fullPath);
  if (!match) return res.status(404).json({ error: 'unknown node: ' + fullPath });
  const node = NODE_MAP[match.key];

  try {
    const handle = response => node.type === 'blob'
      ? handleBlob(req,response,node,match.rest) : handleCollection(req,response,node,match.rest);
    if (!ops.resetResources.has(match.key) || !['PUT','PATCH','DELETE'].includes(req.method)) return await handle(res);
    const conn = await pool.getConnection();
    let status=200, body;
    const buffered={status(n){status=n;return this;},json(v){body=v;return this;}};
    try{
      await conn.beginTransaction();
      await ops.guard(conn,req);
      await scopedConnection.run(conn,()=>handle(buffered));
      if(status>=400)await conn.rollback();else await conn.commit();
    }catch(e){await conn.rollback().catch(()=>{});throw e;}
    finally{conn.release();}
    return res.status(status).json(body);
  } catch (e) {
    if(e.status)return res.status(e.status).json({error:e.message,epoch:e.epoch});
    console.error('[api]', req.method, fullPath, e);
    res.status(500).json({ error: 'internal error' });
  }
});

async function handleBlob(req, res, node, rest) {
  const key = node.key;

  if (rest === '_changes') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
    const since = Number(req.query.since || 0);
    const [rows] = await db().query('SELECT data, updated_at FROM kv_blobs WHERE path = ?', [key]);
    const server_time = Date.now();
    if (!rows.length) return res.json({ changed: false, data: null, updated_at: 0, server_time });
    const changed = rows[0].updated_at > since;
    return res.json({
      changed,
      data: changed ? parseJsonCol(rows[0].data) : undefined,
      updated_at: rows[0].updated_at,
      server_time,
    });
  }

  if (rest !== '') return res.status(404).json({ error: 'not found' });

  if (req.method === 'GET') {
    const [rows] = await db().query('SELECT data FROM kv_blobs WHERE path = ?', [key]);
    return res.json(rows.length ? parseJsonCol(rows[0].data) : null);
  }
  if (req.method === 'PUT') {
    await upsertBlob(key, req.body || {});
    return res.json({ ok: true });
  }
  if (req.method === 'PATCH') {
    const [rows] = await db().query('SELECT data FROM kv_blobs WHERE path = ?', [key]);
    const current = rows.length ? parseJsonCol(rows[0].data) : {};
    await upsertBlob(key, { ...current, ...(req.body || {}) });
    return res.json({ ok: true });
  }
  return res.status(405).json({ error: 'method not allowed' });
}

async function upsertBlob(key, data) {
  await db().query(
    'INSERT INTO kv_blobs (path, data, updated_at) VALUES (?, ?, ?) ' +
      'ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)',
    [key, JSON.stringify(data), Date.now()]
  );
}

async function handleCollection(req, res, node, rest) {
  const cfg = COLLECTIONS[node.collection];
  const table = cfg.table;

  if (rest === '_changes') {
    if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
    const since = Number(req.query.since || 0);
    // Include the cursor boundary. The client may receive the same row once;
    // that is harmless and prevents a same-millisecond write being missed.
    const [rows] = await db().query(`SELECT * FROM ${table} WHERE updated_at >= ?`, [since]);
    return res.json({
      rows: rows.map(row => ({
        id: row.id,
        data: row.deleted_at ? null : joinRecord(row, cfg),
        updated_at: row.updated_at,
      })),
      server_time: Date.now(),
    });
  }

  if (rest === '') {
    if (req.method === 'GET') {
      const [rows] = await db().query(`SELECT * FROM ${table} WHERE deleted_at IS NULL`);
      const out = {};
      rows.forEach(row => {
        out[row.id] = joinRecord(row, cfg);
      });
      return res.json(out);
    }
    if (req.method === 'PATCH') {
      for (const [id, value] of Object.entries(req.body || {})) {
        await upsertOrDelete(table, cfg, id, value);
      }
      return res.json({ ok: true });
    }
    if (req.method === 'PUT') {
      // Full-collection replace. No current front-end call site does this
      // (writes always go through PATCH-by-map or PUT-by-id), implemented
      // for parity with Firebase's fbSet on a collection path.
      const now = Date.now();
      await db().query(`UPDATE ${table} SET deleted_at = ? WHERE deleted_at IS NULL`, [now]);
      for (const [id, value] of Object.entries(req.body || {})) {
        await upsertOrDelete(table, cfg, id, value);
      }
      return res.json({ ok: true });
    }
    return res.status(405).json({ error: 'method not allowed' });
  }

  // rest is a single record id (ids never contain "/", see _fbKey in index.html)
  const id = rest;
  if (req.method === 'GET') {
    const [rows] = await db().query(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`, [id]);
    return res.json(rows.length ? joinRecord(rows[0], cfg) : null);
  }
  if (req.method === 'PUT') {
    await upsertOrDelete(table, cfg, id, req.body);
    return res.json({ ok: true });
  }
  if (req.method === 'DELETE') {
    await db().query(`UPDATE ${table} SET deleted_at = ? WHERE id = ?`, [Date.now(), id]);
    return res.json({ ok: true });
  }
  return res.status(405).json({ error: 'method not allowed' });
}

async function upsertOrDelete(table, cfg, id, value) {
  const now = Date.now();
  if (value === null || value === undefined) {
    await db().query(`UPDATE ${table} SET deleted_at = ? WHERE id = ?`, [now, id]);
    return;
  }
  const { cols, blob } = splitRecord({ ...value, id }, cfg);
  const colNames = ['id', ...cfg.fields, cfg.blobCol, 'updated_at', 'deleted_at'];
  const colValues = [id, ...cfg.fields.map(f => cols[f]), JSON.stringify(blob), now, null];
  const placeholders = colNames.map(() => '?').join(', ');
  const updates = colNames
    .filter(c => c !== 'id')
    .map(c => `${c} = VALUES(${c})`)
    .join(', ');
  await db().query(
    `INSERT INTO ${table} (${colNames.join(', ')}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates}`,
    colValues
  );
}

module.exports = router;
