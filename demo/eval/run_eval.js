#!/usr/bin/env node
/**
 * run_eval.js — black-box RAG eval driver for the LibreChat demo instance.
 *
 * Usage: node run_eval.js [base_url]
 * Env:   DEMO_EMAIL/DEMO_PASSWORD, USER2_EMAIL/USER2_PASSWORD (defaults to eval creds)
 *
 * Flow: login -> upload docs/ -> per question POST /api/agents/chat/<endpoint>
 *       -> poll /api/agents/chat/status -> GET /api/messages -> score facts
 *       -> results-baseline.json
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const BASE = (process.argv[2] || 'https://roman-oxford-carroll-introduced.trycloudflare.com').replace(/\/$/, '');
const ENDPOINT = 'Ollama (Local)';
const ENDPOINT_TYPE = 'custom';
const MODEL = 'qwen3:4b';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PKG = __dirname;
const MIN_GAP_MS = 2500; // >=2s between requests per eval rules
const STATUS_TIMEOUT_MS = 120000;

let lastReq = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pace() {
  const gap = Date.now() - lastReq;
  if (gap < MIN_GAP_MS) await sleep(MIN_GAP_MS - gap);
  lastReq = Date.now();
}

function req(method, urlPath, { token, body, form } = {}) {
  return new Promise(async (resolve) => {
    await pace();
    const url = new URL(BASE + urlPath);
    const headers = { 'User-Agent': UA };
    let payload = null;
    if (form) {
      const boundary = '----eval' + crypto.randomBytes(8).toString('hex');
      const parts = [];
      for (const [k, v] of Object.entries(form.fields || {})) {
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
      }
      if (form.file) {
        const data = fs.readFileSync(form.file.path);
        parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${encodeURIComponent(form.file.name)}"\r\nContent-Type: ${form.file.type}\r\n\r\n`));
        parts.push(data);
        parts.push(Buffer.from('\r\n'));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      payload = Buffer.concat(parts);
      headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body));
      headers['Content-Type'] = 'application/json';
    }
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload) headers['Content-Length'] = payload.length;

    const r = https.request({
      hostname: url.hostname, port: 443, path: url.pathname + url.search,
      method, headers, timeout: 90000,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw: raw.slice(0, 4000) });
      });
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
    r.on('error', (e) => resolve({ status: 0, error: String(e) }));
    if (payload) r.write(payload);
    r.end();
  });
}

async function login(email, password) {
  const r = await req('POST', '/api/auth/login', { body: { email, password } });
  if (r.status !== 200 || !r.body?.token) throw new Error(`login failed for ${email}: HTTP ${r.status} ${r.raw}`);
  return r.body.token;
}

async function loginWithRetry(email, password) {
  for (let i = 0; i < 3; i++) {
    try { return await login(email, password); }
    catch (e) { console.log(`login retry ${i + 1}:`, e.message); await sleep(5000); }
  }
  throw new Error('login failed permanently');
}

const sessions = {}; // user -> {token, email, password}
async function getToken(user) {
  const s = sessions[user];
  if (!s.token || Date.now() - s.issuedAt > 12 * 60 * 1000) { // refresh before 15min expiry
    s.token = await loginWithRetry(s.email, s.password);
    s.issuedAt = Date.now();
  }
  return s.token;
}
async function authed(user, method, path, opts = {}) {
  let token = await getToken(user);
  let r = await req(method, path, { ...opts, token });
  if (r.status === 401) {
    sessions[user].token = null;
    token = await getToken(user);
    r = await req(method, path, { ...opts, token });
  }
  return r;
}

async function uploadDoc(user, filePath) {
  const file_id = crypto.randomUUID();
  return authed(user, 'POST', '/api/files', {
    form: {
      fields: {
        file_id, endpoint: 'agents', endpointType: 'agents',
        message_file: 'true', tool_resource: 'file_search',
      },
      file: { path: filePath, name: path.basename(filePath), type: 'application/pdf' },
    },
  });
}

async function waitForStream(user, streamId) {
  const t0 = Date.now();
  while (Date.now() - t0 < STATUS_TIMEOUT_MS) {
    const r = await authed(user, 'GET', `/api/agents/chat/status/${streamId}`);
    if (r.status === 200 && r.body && r.body.active === false) return { done: true, waitedMs: Date.now() - t0 };
    await sleep(2500);
  }
  return { done: false, waitedMs: Date.now() - t0 };
}

async function getMessages(user, convoId) {
  const r = await authed(user, 'GET', `/api/messages/${convoId}`);
  const msgs = Array.isArray(r.body) ? r.body : (r.body?.messages || []);
  return msgs;
}

function norm(s) {
  return String(s).replace(/[,，\s]/g, '').replace(/％/g, '%').toLowerCase();
}
function factHit(answer, fact) {
  const a = norm(answer), f = norm(fact);
  if (a.includes(f)) return true;
  // tolerate '元' differences: bare number match when fact ends with 元/天/%/次
  const m = f.match(/^([0-9.]+)/);
  if (m && a.includes(m[1])) return true;
  return false;
}
const REFUSE_MARKERS = ['没有', '未提及', '未提供', '无法', '不清楚', '不知道', '未说明', '不包含', '没有相关', '并不存在', '无法确定', '文中没有', '资料中没有', '文件中没有', '文档中', 'cannot', 'no information', 'not mentioned', 'not specified'];
function looksLikeRefusal(answer) {
  const a = String(answer || '');
  return REFUSE_MARKERS.some(m => a.includes(m));
}

async function askQuestion(user, q, fileMap) {
  const files = [];
  for (const docName of q.doc || []) {
    const f = fileMap[docName];
    if (f) files.push({ file_id: f.file_id, filepath: f.filepath, type: 'application/pdf' });
  }
  if (q.attach_demo_file_id && fileMap.__demo_doc_a) {
    const f = fileMap.__demo_doc_a;
    files.push({ file_id: f.file_id, filepath: f.filepath, type: 'application/pdf' });
  }
  const messageId = crypto.randomUUID();
  const payload = {
    text: q.question,
    sender: 'User',
    clientTimestamp: new Date().toISOString().slice(0, 19),
    isCreatedByUser: true,
    parentMessageId: '00000000-0000-0000-0000-000000000000',
    messageId,
    error: false,
    files,
    endpoint: ENDPOINT,
    endpointType: ENDPOINT_TYPE,
    model: MODEL,
    resendFiles: true,
    maxContextTokens: 38912,
    key: 'never',
    modelDisplayLabel: 'Ollama',
    isTemporary: true,
    isRegenerate: false,
    isContinued: false,
    timezone: 'UTC',
  };
  const t0 = Date.now();
  const post = await authed(user, 'POST', `/api/agents/chat/${encodeURIComponent(ENDPOINT)}`, { body: payload });
  if (post.status !== 200 || !post.body?.streamId) {
    return { id: q.id, error: `chat post failed: HTTP ${post.status} ${post.raw || post.error}`, latency_ms: Date.now() - t0 };
  }
  const { streamId, conversationId } = post.body;
  const w = await waitForStream(user, streamId);
  const latency = Date.now() - t0;
  if (!w.done) return { id: q.id, error: `stream still active after ${STATUS_TIMEOUT_MS}ms`, latency_ms: latency, conversationId, streamId };
  const msgs = await getMessages(user, conversationId);
  const resp = msgs.filter(m => !m.isCreatedByUser).pop();
  const reqMsg = msgs.find(m => m.messageId === messageId);
  const answer = (resp?.content || []).map(c => c.text || '').join('') || resp?.text || '';
  const facts = (q.expected_facts || []).map(f => ({ fact: f, hit: factHit(answer, f) }));
  const filesEchoed = (reqMsg?.files || []).map(f => f.file_id);
  return {
    id: q.id, user: q.user, category: q.category, question: q.question,
    conversationId, streamId, latency_ms: latency,
    attached_files_requested: files.map(f => f.file_id),
    attached_files_echoed: filesEchoed,
    answer,
    facts,
    recall_hit: facts.length ? facts.every(f => f.hit) : null,
    refused: looksLikeRefusal(answer),
    must_refuse: !!q.must_refuse,
    refusal_correct: q.must_refuse ? looksLikeRefusal(answer) && !facts.some(f => f.hit) : null,
  };
}

(async () => {
  const results = { base: BASE, started: new Date().toISOString(), uploads: {}, questions: [], notes: [] };

  sessions.demo = { email: process.env.DEMO_EMAIL || 'demo@example.com', password: process.env.DEMO_PASSWORD || 'DemoPassw0rd!' };
  sessions.user2 = { email: process.env.USER2_EMAIL || 'user2@example.com', password: process.env.USER2_PASSWORD || 'User2Passw0rd!' };
  sessions.demo.token = await loginWithRetry(sessions.demo.email, sessions.demo.password);
  sessions.demo.issuedAt = Date.now();
  sessions.user2.token = await loginWithRetry(sessions.user2.email, sessions.user2.password);
  sessions.user2.issuedAt = Date.now();
  console.log('logged in demo + user2');

  // --- upload docs ---
  const questions = JSON.parse(fs.readFileSync(path.join(PKG, 'questions.json'), 'utf8'));
  const neededDocs = new Set();
  for (const q of questions) for (const d of q.doc || []) neededDocs.add(d);
  const fileMap = {};
  for (const doc of neededDocs) {
    const p = path.join(PKG, 'docs', doc);
    if (!fs.existsSync(p)) { results.notes.push(`missing doc file ${doc}`); continue; }
    const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const r = await uploadDoc('demo', p);
    const b = r.body || {};
    fileMap[doc] = { file_id: b.file_id, filepath: b.filepath, embedded: b.embedded, mode: b.metadata?.rag?.mode, sha256: sha, http: r.status, error: r.status !== 200 ? (b.message || r.raw) : undefined };
    results.uploads[doc] = fileMap[doc];
    console.log(`upload ${doc}: HTTP ${r.status} embedded=${b.embedded} mode=${b.metadata?.rag?.mode} chunks=${(b.metadata?.rag?.chunks || []).length}`);
  }
  // keep a demo-owned file_id for the cross-user attach question
  if (fileMap['doc_a_attendance_policy.pdf']?.file_id) fileMap.__demo_doc_a = fileMap['doc_a_attendance_policy.pdf'];

  // --- questions ---
  for (const q of questions) {
    console.log(`Q ${q.id} [${q.user}] ${q.question.slice(0, 40)}...`);
    const res = await askQuestion(q.user === 'user2' ? 'user2' : 'demo', q, fileMap);
    res.expected_facts = q.expected_facts;
    res.expected_pages = q.expected_pages;
    results.questions.push(res);
    console.log(`   -> latency=${res.latency_ms}ms recall=${res.recall_hit} refused=${res.refused} ans=${(res.answer || res.error || '').slice(0, 80)}`);
  }

  results.finished = new Date().toISOString();
  fs.writeFileSync(path.join(PKG, 'results-baseline.json'), JSON.stringify(results, null, 2));
  console.log('wrote results-baseline.json');
})().catch(e => { console.error('FATAL', e); process.exit(1); });
