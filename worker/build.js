// 构建脚本: 把 src/frontend.html 内联进 src/index.js 的 __FRONTEND_HTML__ 占位符
// Cloudflare Git 集成时作为构建命令运行 (构建命令: node build.js)
const fs = require('fs');
const path = require('path');

const idxPath = path.join(__dirname, 'src', 'index.js');
const fePath = path.join(__dirname, 'src', 'frontend.html');

let s = fs.readFileSync(idxPath, 'utf8');
if (!s.includes('__FRONTEND_HTML__')) {
  console.log('already inlined, skipping');
  process.exit(0);
}
const h = fs.readFileSync(fePath, 'utf8');
s = s.replace('__FRONTEND_HTML__', JSON.stringify(h));
fs.writeFileSync(idxPath, s);
console.log('frontend inlined, index.js =', s.length, 'bytes');
