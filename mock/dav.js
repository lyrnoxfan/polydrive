const http = require('http');
const store = new Map();
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (req.method === 'PUT') { store.set(u.pathname, body); console.log('PUT ' + u.pathname + ' ' + body.length); res.statusCode = 201; res.end(); }
    else if (req.method === 'GET') {
      const d = store.get(u.pathname);
      if (!d) { res.statusCode = 404; res.end(); return; }
      res.setHeader('Content-Length', d.length); res.end(d);
    } else if (req.method === 'DELETE') { store.delete(u.pathname); res.statusCode = 204; res.end(); }
    else if (req.method === 'PROPFIND') { res.statusCode = 207; res.setHeader('Content-Type', 'application/xml'); res.end('<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"/>'); }
    else { res.statusCode = 405; res.end(); }
  });
});
server.listen(8898, '127.0.0.1', () => console.log('mock-dav up'));
