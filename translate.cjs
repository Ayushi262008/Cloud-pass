// Adds POST /api/translate to your server without editing server.js
const http = require('http');
const cache = new Map();

async function toHindi(text) {
  if (cache.has(text)) return cache.get(text);
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=hi&dt=t&q=' + encodeURIComponent(text);
  const reply = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!reply.ok) throw new Error('Translation service replied ' + reply.status);
  const data = await reply.json();
  const result = data[0].map(part => part[0]).join('');
  cache.set(text, result);
  return result;
}

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event !== 'request' || req.method !== 'POST' || req.url !== '/api/translate') {
    return emit.apply(this, arguments);
  }
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 100000) req.destroy();
  });
  req.on('end', async () => {
    try {
      const texts = JSON.parse(body).texts.slice(0, 40);
      const out = await Promise.all(texts.map(t => toHindi(String(t).slice(0, 1000))));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ out }));
    } catch (error) {
      console.error('Translate error:', error.message);
      res.writeHead(502);
      res.end();
    }
  });
  return true;
};
