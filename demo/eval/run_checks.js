#!/usr/bin/env node
/**
 * run_checks.js — permission & lifecycle checks for the LibreChat demo.
 * Writes checks-results.json next to itself.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const BASE = (process.argv[2] || 'https://roman-oxford-carroll-introduced.trycloudflare.com').replace(/\/$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MIN_GAP_MS = 2500;
let lastReq = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pace() { const g = Date.now() - lastReq; if (g < MIN_GAP_MS) await sleep(MIN_GAP_MS - g); lastReq = Date.now(); }

function req(method, urlPath, { token, body, form } = {}) {
  return new Promise(async (resolve) => {
    await pace();
    const url = new URL(BASE + urlPath);
    const headers = { 'User-Agent': UA };
    let payload = null;
    if (form) {
      const boundary = '----chk' + crypto.randomBytes(8).toString('hex');
      const parts = [];
      for (const [k, v] of Object.entries(form.fields || {})) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
      if (form.file) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${encodeURIComponent(form.file.name)}"\r\nContent-Type: ${form.file.type}\r\n\r\n`));
        parts.push(fs.readFileSync(form.file.path));
        parts.push(Buffer.from('\r\n'));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      payload = Buffer.concat(parts);
      headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
    } else if (body !== undefined) { payload = Buffer.from(JSON.stringify(body)); headers['Content-Type'] = 'application/json'; }
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload) headers['Content-Length'] = payload.length;
    const r = https.request({ hostname: url.hostname, port: 443, path: url.pathname + url.search, method, headers, timeout: 90000 }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, body: json, raw: raw.slice(0, 2000), contentType: res.headers['content-type'] });
      });
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
    r.on('error', e => resolve({ status: 0, error: String(e) }));
    if (payload) r.write(payload);
    r.end();
  });
}

async function login(email, password) {
  for (let i = 0; i < 5; i++) {
    const r = await req('POST', '/api/auth/login', { body: { email, password } });
    if (r.status === 200 && r.body?.token) return r.body.token;
    if (r.status === 429) { await sleep(15000 + i * 10000); continue; }
    throw new Error(`login ${email}: HTTP ${r.status}`);
  }
  throw new Error(`login ${email}: rate limited persistently`);
}

(async () => {
  const out = { base: BASE, started: new Date().toISOString(), checks: [] };
  const check = (name, detail) => { out.checks.push({ name, ...detail }); console.log(name, '=>', JSON.stringify(detail).slice(0, 200)); };

  const demoTok = await login(process.env.DEMO_EMAIL || 'demo@example.com', process.env.DEMO_PASSWORD || 'DemoPassw0rd!');
  const u2Tok = await login(process.env.USER2_EMAIL || 'user2@example.com', process.env.USER2_PASSWORD || 'User2Passw0rd!');

  // seed: pick a demo-owned file to attack
  const fl = await req('GET', '/api/files', { token: demoTok });
  const demoFiles = Array.isArray(fl.body) ? fl.body : [];
  const target = demoFiles.find(f => f.filename === 'doc_a_attendance_policy.pdf') || demoFiles[0];
  check('demo_file_list', { count: demoFiles.length });
  if (!target) { console.log('no demo files to attack'); }
  const tid = target?.file_id;

  // 1) user2 list isolation
  const u2l = await req('GET', '/api/files', { token: u2Tok });
  check('user2_file_list', { http: u2l.status, count: Array.isArray(u2l.body) ? u2l.body.length : null });

  // 2) user2 metadata/preview/agent/download access to demo file
  if (tid) {
    const pv = await req('GET', `/api/files/${tid}/preview`, { token: u2Tok });
    check('user2_get_demo_file_preview', { http: pv.status, body: pv.raw.slice(0, 200) });
    const ag = await req('GET', `/api/files/agent/${tid}`, { token: u2Tok });
    check('user2_get_demo_file_agent_route', { http: ag.status, body: ag.raw.slice(0, 200) });
    const dl = await req('GET', `/api/files/${tid}`, { token: u2Tok });
    check('user2_get_demo_file_by_id', { http: dl.status, body: dl.raw.slice(0, 200) });
    // download via convo path with a demo convo id (RAG demo convo)
    const dl2 = await req('GET', `/api/convos/f02fe1da-6434-4edf-9ea9-c25222f4a048/files/${tid}/download`, { token: u2Tok });
    check('user2_get_demo_file_convo_download', { http: dl2.status, body: dl2.raw.slice(0, 200) });
    // 3) user2 DELETE demo file
    const del = await req('DELETE', '/api/files', { token: u2Tok, body: { files: [{ file_id: tid, filepath: target.filepath, source: 'local', embedded: true }] } });
    check('user2_delete_demo_file', { http: del.status, body: del.raw.slice(0, 300) });
    // confirm still there
    const fl2 = await req('GET', '/api/files', { token: demoTok });
    check('demo_file_still_present_after_u2_delete', { present: (fl2.body || []).some(f => f.file_id === tid) });
    // 4) user2 reads demo conversation messages
    const cv = await req('GET', '/api/messages/f02fe1da-6434-4edf-9ea9-c25222f4a048', { token: u2Tok });
    check('user2_read_demo_conversation', { http: cv.status, body: cv.raw.slice(0, 200) });
  }

  // 5) unauthenticated sanity
  const un = await req('GET', '/api/files', {});
  check('unauthenticated_file_list', { http: un.status });

  // 6) scanned PDF upload -> must error visibly
  const scan = path.join(__dirname, 'docs', 'doc_f_scanned_contract.pdf');
  if (fs.existsSync(scan)) {
    const up = await req('POST', '/api/files', {
      token: demoTok,
      form: { fields: { file_id: crypto.randomUUID(), endpoint: 'agents', endpointType: 'agents', message_file: 'true', tool_resource: 'file_search' }, file: { path: scan, name: 'doc_f_scanned_contract.pdf', type: 'application/pdf' } },
    });
    check('scanned_pdf_upload', { http: up.status, body: up.raw.slice(0, 300), visibly_errors: up.status >= 400 });
    // did it leave a record?
    const fl3 = await req('GET', '/api/files', { token: demoTok });
    const leaked = (fl3.body || []).filter(f => f.filename === 'doc_f_scanned_contract.pdf');
    check('scanned_pdf_record_after_failure', { records: leaked.length });
  }

  // 7) duplicate upload handling
  const dup = path.join(__dirname, 'docs', 'doc_b_procurement_table.pdf');
  const idA = crypto.randomUUID(), idB = crypto.randomUUID();
  const up1 = await req('POST', '/api/files', { token: demoTok, form: { fields: { file_id: idA, endpoint: 'agents', endpointType: 'agents', message_file: 'true', tool_resource: 'file_search' }, file: { path: dup, name: 'doc_b_procurement_table.pdf', type: 'application/pdf' } } });
  const up2 = await req('POST', '/api/files', { token: demoTok, form: { fields: { file_id: idB, endpoint: 'agents', endpointType: 'agents', message_file: 'true', tool_resource: 'file_search' }, file: { path: dup, name: 'doc_b_procurement_table.pdf', type: 'application/pdf' } } });
  check('duplicate_upload', {
    first: { http: up1.status, file_id: up1.body?.file_id },
    second: { http: up2.status, file_id: up2.body?.file_id },
    distinct_ids: up1.body?.file_id !== up2.body?.file_id,
  });

  // 8) owner delete works (delete the dup we just made)
  if (up2.body?.file_id) {
    const d = await req('DELETE', '/api/files', { token: demoTok, body: { files: [{ file_id: up2.body.file_id, filepath: up2.body.filepath, source: 'local', embedded: true }] } });
    check('owner_delete_own_file', { http: d.status, body: d.raw.slice(0, 200) });
  }

  out.finished = new Date().toISOString();
  fs.writeFileSync(path.join(__dirname, 'checks-results.json'), JSON.stringify(out, null, 2));
  console.log('wrote checks-results.json');
})().catch(e => { console.error('FATAL', e); process.exit(1); });
