#!/usr/bin/env node
/** probe_final.js — post-run verification: file metadata + late answers for timed-out questions. */
const fs = require('fs');
const path = require('path');
const https = require('https');

const BASE = 'https://roman-oxford-carroll-introduced.trycloudflare.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MIN_GAP_MS = 2500;
let lastReq = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pace() { const g = Date.now() - lastReq; if (g < MIN_GAP_MS) await sleep(MIN_GAP_MS - g); lastReq = Date.now(); }

function req(method, urlPath, { token, body } = {}) {
  return new Promise(async (resolve) => {
    await pace();
    const url = new URL(BASE + urlPath);
    const headers = { 'User-Agent': UA };
    let payload = null;
    if (body !== undefined) { payload = Buffer.from(JSON.stringify(body)); headers['Content-Type'] = 'application/json'; }
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload) headers['Content-Length'] = payload.length;
    const r = https.request({ hostname: url.hostname, port: 443, path: url.pathname + url.search, method, headers, timeout: 90000 }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, body: json, raw: raw.slice(0, 3000) });
      });
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
    r.on('error', e => resolve({ status: 0, error: String(e) }));
    if (payload) r.write(payload);
    r.end();
  });
}

(async () => {
  const out = { started: new Date().toISOString(), files: {}, timeouts: {} };
  const lr = await req('POST', '/api/auth/login', { body: { email: 'demo@example.com', password: 'DemoPassw0rd!' } });
  const tok = lr.body.token;
  const lu = await req('POST', '/api/auth/login', { body: { email: 'user2@example.com', password: 'User2Passw0rd!' } });
  const u2tok = lu.body.token;

  const results = JSON.parse(fs.readFileSync(path.join(__dirname, 'results-final.json'), 'utf8'));
  const newIds = new Set(Object.values(results.uploads).map(u => u.file_id).filter(Boolean));

  const fl = await req('GET', '/api/files', { token: tok });
  const files = Array.isArray(fl.body) ? fl.body : [];
  for (const f of files) {
    if (newIds.has(f.file_id) || f.filename === 'doc_f_scanned_contract.pdf') {
      out.files[f.filename] = out.files[f.filename] || [];
      out.files[f.filename].push({
        file_id: f.file_id, embedded: f.embedded, bytes: f.bytes,
        rag: f.metadata?.rag ?? f.rag ?? null,
        metadataKeys: f.metadata ? Object.keys(f.metadata) : null,
      });
    }
  }
  console.log('=== FILE METADATA ===');
  console.log(JSON.stringify(out.files, null, 2).slice(0, 12000));

  // late-answer check for timed-out questions
  for (const q of results.questions) {
    if (q.error && q.error.includes('stream still active') && q.conversationId) {
      const t = q.user === 'user2' ? u2tok : tok;
      const st = await req('GET', `/api/agents/chat/status/${q.streamId}`, { token: t });
      const ms = await req('GET', `/api/messages/${q.conversationId}`, { token: t });
      const msgs = Array.isArray(ms.body) ? ms.body : (ms.body?.messages || []);
      const resp = msgs.filter(m => !m.isCreatedByUser).pop();
      const ans = (resp?.content || []).map(c => c.text || '').join('') || resp?.text || '';
      out.timeouts[q.id] = { status_active: st.body?.active, status_http: st.status, msgCount: msgs.length, answer_len: ans.length, answer: ans.slice(0, 600) };
      console.log(`timeout ${q.id}: active=${st.body?.active} msgs=${msgs.length} ans_len=${ans.length} ans=${ans.slice(0,120)}`);
    }
  }
  out.finished = new Date().toISOString();
  fs.writeFileSync(path.join(__dirname, 'probe-final.json'), JSON.stringify(out, null, 2));
  console.log('wrote probe-final.json');
})().catch(e => { console.error('FATAL', e); process.exit(1); });
