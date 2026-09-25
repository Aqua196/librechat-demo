// Logging reverse proxy: listens on 11435, forwards to Ollama on 11434,
// appends a one-line JSON summary of each POST body to /tmp/provider_requests.jsonl.
const http = require('http');
const fs = require('fs');
const LOG = '/tmp/provider_requests.jsonl';
const FIELDS = [
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'frequency_penalty',
  'presence_penalty',
  'stop',
  'seed',
  'n',
  'logit_bias',
  'top_k',
  'reasoning_effort',
  'reasoning',
  'verbosity',
];

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const proxy = http.request(
      {
        host: 'localhost',
        port: 11434,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: 'localhost:11434' },
      },
      (pres) => {
        res.writeHead(pres.statusCode, pres.headers);
        pres.pipe(res);
      },
    );
    proxy.on('error', () => {
      res.writeHead(502);
      res.end('proxy error');
    });
    if (req.method === 'POST' && req.url.includes('chat/completions')) {
      try {
        const j = JSON.parse(body.toString());
        const picked = {};
        for (const f of FIELDS) if (f in j) picked[f] = j[f];
        const messages = (j.messages ?? []).map((m) => ({
          role: m.role,
          name: m.name,
          tool_call_id: m.tool_call_id,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        }));
        fs.appendFileSync(
          LOG,
          JSON.stringify({
            ts: Date.now(),
            model: j.model,
            allFields: Object.keys(j).sort(),
            picked,
            messages,
          }) + '\n',
        );
      } catch (e) {
        /* not json */
      }
    }
    proxy.end(body);
  });
});
server.listen(11435, () => console.log('logging-proxy :11435 -> :11434'));
