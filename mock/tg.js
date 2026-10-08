const http = require('http');
const store = new Map();
let msgId = 1000;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const m = u.pathname.match(/^\/bot([^/]+)\/(.+)$/);
  const f = u.pathname.match(/^\/file\/bot([^/]+)\/(.+)$/);
  res.setHeader('Content-Type', 'application/json');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (f) {
      const fid = decodeURIComponent(f[2]).split('/').pop().replace('.bin', '');
      const data = store.get(fid);
      if (!data) { res.statusCode = 404; res.end(JSON.stringify({ ok: false })); return; }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', data.length);
      res.end(data); return;
    }
    if (!m) { res.statusCode = 404; res.end('{}'); return; }
    const method = m[2];
    if (method === 'getMe') { res.end(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: 'mock' } })); }
    else if (method === 'sendDocument') {
      const fid = 'mock_' + (++msgId);
      const text = body.toString('binary');
      const start = text.indexOf('\r\n\r\n', text.indexOf('filename='));
      const end = text.lastIndexOf('\r\n--');
      const fileData = start >= 0 && end > start ? Buffer.from(text.slice(start + 4, end), 'binary') : body;
      store.set(fid, fileData);
      console.log('SEND fid=' + fid + ' size=' + fileData.length);
      res.end(JSON.stringify({ ok: true, result: { message_id: msgId, document: { file_id: fid, file_size: fileData.length } } }));
    } else if (method === 'getFile') {
      let fid = 'unknown'; try { fid = JSON.parse(body.toString()).file_id; } catch {}
      res.end(JSON.stringify({ ok: true, result: { file_id: fid, file_path: 'mock/' + fid + '.bin' } }));
    } else if (method === 'deleteMessage') { res.end(JSON.stringify({ ok: true, result: true })); }
    else { res.statusCode = 404; res.end(JSON.stringify({ ok: false })); }
  });
});
server.listen(8899, '127.0.0.1', () => console.log('mock-tg up'));
