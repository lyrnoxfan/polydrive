const fs = require('fs');
const path = require('path');

const idxPath = path.join(__dirname, 'src', 'index.js');
const fePath = path.join(__dirname, 'src', 'frontend.html');

let src = fs.readFileSync(idxPath, 'utf8');
const html = fs.readFileSync(fePath, 'utf8');

// 找到 FRONTEND_HTML 赋值的位置，替换整个 JSON 字符串
const startMarker = 'const FRONTEND_HTML = ';
const startIdx = src.indexOf(startMarker);
if (startIdx < 0) { console.error('MARKER NOT FOUND'); process.exit(1); }

const jsonStart = startIdx + startMarker.length;
// 从 jsonStart 开始，找到匹配的结束引号+分号
// JSON 字符串以 " 开头，以 "; 结尾（考虑转义）
let i = jsonStart;
if (src[i] !== '"') { console.error('NOT A STRING'); process.exit(1); }
i++; // 跳过开引号
while (i < src.length) {
  if (src[i] === '\\') { i += 2; continue; }
  if (src[i] === '"') {
    // 检查后面是不是分号
    if (src[i+1] === ';') { i += 2; break; }
  }
  i++;
}

const before = src.substring(0, jsonStart);
const after = src.substring(i);
const newSrc = before + JSON.stringify(html) + ';' + after;

fs.writeFileSync(idxPath, newSrc);
console.log('reinlined OK, size:', newSrc.length);
