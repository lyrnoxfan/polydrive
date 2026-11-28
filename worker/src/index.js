/**
 * polydrive Worker v5 — Telegram 多机器人主库 + WebDAV 备库
 *
 * 存储模型: 文件按 CHUNK_SIZE 切块, 每块同时写入 RF 个 Telegram 机器人 (同步冗余),
 *           后台再复制到 WebDAV 备库。下载按块取, 客户端拼接。
 *
 * 免费版约束:
 *  - 每块 <= 32MB < TG Bot API 50MB 上限, 也 < CF 100MB 请求体上限
 *  - 每个 invocation <= 50 subrequests; 按块 API 天然分散
 *  - 响应体无上限, 下载按块流式透传
 */

const SESSION_COOKIE = '__Host-pdsession';
const SESSION_TTL = 30 * 24 * 3600;
const CHUNK_SIZE = 16 * 1024 * 1024; // 16MB (Telegram Bot API 下载限制 20MB)
const LOGIN_WINDOW_S = 10;
const LOGIN_MAX_ATTEMPTS = 10;

// 前端 SPA (部署时由 deploy.py 内联替换)
const FRONTEND_HTML = "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no\">\n<title>polydrive</title>\n<link rel=\"icon\" href=\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='24' fill='%233b82f6'/><circle cx='50' cy='42' r='16' fill='white' opacity='.9'/><path d='M28 78c6-14 14-20 22-20s16 6 22 20' stroke='white' stroke-width='9' fill='none' stroke-linecap='round'/></svg>\">\n<style>\n:root{\n  --blue:#3b82f6; --blue-d:#2563eb; --ink:#1e3a5f; --sub:#64748b;\n  --glass:rgba(255,255,255,.62); --glass-b:rgba(255,255,255,.75);\n  --stroke:rgba(59,130,246,.18);\n}\n*{box-sizing:border-box; -webkit-tap-highlight-color:transparent}\nhtml,body{margin:0; min-height:100%}\nbody{\n  font-family:-apple-system,BlinkMacSystemFont,\"SF Pro Text\",\"PingFang SC\",\"Hiragino Sans GB\",\"Microsoft YaHei\",sans-serif;\n  color:var(--ink);\n  background:\n    radial-gradient(1200px 600px at 85% -5%, #bfdbfe 0%, transparent 60%),\n    radial-gradient(900px 500px at -10% 20%, #e0f2fe 0%, transparent 55%),\n    radial-gradient(1000px 700px at 50% 110%, #dbeafe 0%, transparent 60%),\n    linear-gradient(180deg,#f0f7ff 0%,#e8f1fd 45%,#eef4ff 100%);\n  background-attachment:fixed;\n  min-height:100vh;\n}\n.glass{background:var(--glass); backdrop-filter:blur(18px) saturate(1.4); -webkit-backdrop-filter:blur(18px) saturate(1.4);\n  border:1px solid var(--glass-b); border-radius:20px; box-shadow:0 8px 32px rgba(59,130,246,.12), inset 0 1px 0 rgba(255,255,255,.6);}\nbutton{font-family:inherit}\n.btn{border:none; cursor:pointer; border-radius:14px; padding:10px 18px; font-size:15px; font-weight:600;\n  background:linear-gradient(135deg,var(--blue),var(--blue-d)); color:#fff;\n  box-shadow:0 4px 14px rgba(59,130,246,.35), inset 0 1px 0 rgba(255,255,255,.3);}\n.btn:active{transform:scale(.97)}\n.btn.ghost{background:rgba(59,130,246,.1); color:var(--blue-d); box-shadow:none}\n.btn.danger{background:rgba(239,68,68,.12); color:#dc2626; box-shadow:none}\n.btn.sm{padding:7px 12px; font-size:13px; border-radius:11px}\ninput,select{width:100%; padding:12px 14px; border-radius:14px; border:1px solid var(--stroke);\n  background:rgba(255,255,255,.8); font-size:15px; color:var(--ink); outline:none}\ninput:focus{border-color:var(--blue); box-shadow:0 0 0 3px rgba(59,130,246,.15)}\nlabel{display:block; font-size:13px; color:var(--sub); margin:12px 0 6px; font-weight:600}\nselect{width:auto; padding:8px 10px; font-size:13px}\n\n/* loading */\n#view-loading{display:flex; align-items:center; justify-content:center; min-height:100vh}\n.spinner{width:44px; height:44px; border-radius:50%; border:4px solid rgba(59,130,246,.2); border-top-color:var(--blue); animation:spin 0.8s linear infinite}\n@keyframes spin{to{transform:rotate(360deg)}}\n\n/* 登录 */\n#view-login{display:none; align-items:center; justify-content:center; min-height:100vh; padding:20px}\n.login-card{width:100%; max-width:360px; padding:34px 28px; text-align:center}\n.login-card .logo{width:72px; height:72px; margin:0 auto 14px; border-radius:22px;\n  background:linear-gradient(135deg,#60a5fa,#2563eb); display:flex; align-items:center; justify-content:center;\n  box-shadow:0 10px 28px rgba(59,130,246,.4), inset 0 1px 0 rgba(255,255,255,.4);\n  color:#fff; font-size:34px; font-weight:800}\n.login-card h1{margin:0 0 4px; font-size:24px; letter-spacing:.5px}\n.login-card p{color:var(--sub); font-size:13px; margin:0 0 18px}\n#login-err{color:#dc2626; font-size:13px; min-height:20px; margin-top:10px}\n\n/* 主界面 */\n#view-main{display:none; max-width:720px; margin:0 auto; padding:14px 14px 110px}\n.topbar{position:sticky; top:10px; z-index:20; padding:12px 16px; display:flex; align-items:center; gap:10px; margin-bottom:10px}\n.topbar .t{font-size:19px; font-weight:800; letter-spacing:.5px; flex:1}\n.crumb{display:flex; align-items:center; gap:4px; flex-wrap:wrap; padding:10px 14px; margin-bottom:10px; font-size:14px}\n.crumb button{border:none; background:none; color:var(--blue-d); font-size:14px; font-weight:600; cursor:pointer; padding:4px 6px; border-radius:8px}\n.crumb button:active{background:rgba(59,130,246,.12)}\n.crumb .sep{color:var(--sub)}\n.crumb .cur{color:var(--ink); font-weight:700; padding:4px 6px}\n.toolbar{display:flex; gap:8px; align-items:center; margin-bottom:12px; flex-wrap:wrap}\n.toolbar .sp{flex:1}\n.seg{display:flex; background:rgba(59,130,246,.08); border-radius:16px; padding:4px; margin-bottom:14px; gap:4px}\n.seg button{flex:1; border:none; background:transparent; padding:10px; border-radius:12px; font-size:15px; font-weight:600; color:var(--sub); cursor:pointer}\n.seg button.on{background:rgba(255,255,255,.9); color:var(--blue-d); box-shadow:0 2px 10px rgba(59,130,246,.18)}\n.file{padding:14px 16px; margin-bottom:10px; display:flex; align-items:center; gap:12px}\n.file .ic{width:44px; height:44px; border-radius:14px; flex:none; display:flex; align-items:center; justify-content:center;\n  font-size:20px; background:linear-gradient(135deg,rgba(96,165,250,.25),rgba(37,99,235,.12)); border:1px solid var(--stroke); overflow:hidden}\n.file .ic img{width:100%; height:100%; object-fit:cover}\n.file .meta{flex:1; min-width:0}\n.file .nm{font-weight:700; font-size:15px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer}\n.file .sub{font-size:12px; color:var(--sub); margin-top:3px}\n.badge{display:inline-block; font-size:11px; font-weight:700; padding:2px 8px; border-radius:20px; margin-right:5px;\n  background:rgba(59,130,246,.12); color:var(--blue-d)}\n.badge.warn{background:rgba(245,158,11,.15); color:#b45309}\n.file .acts{display:flex; gap:6px; flex:none}\n.folder{padding:13px 16px; margin-bottom:8px; display:flex; align-items:center; gap:12px; cursor:pointer}\n.folder .ic{font-size:22px}\n.folder .nm{font-weight:700; font-size:15px; flex:1}\n.grid{display:grid; grid-template-columns:repeat(3,1fr); gap:10px}\n.gcard{padding:10px; text-align:center; cursor:pointer}\n.gcard .thumb{width:100%; aspect-ratio:1; border-radius:14px; display:flex; align-items:center; justify-content:center;\n  font-size:34px; background:linear-gradient(135deg,rgba(96,165,250,.18),rgba(37,99,235,.08)); border:1px solid var(--stroke); overflow:hidden; margin-bottom:8px}\n.gcard .thumb img{width:100%; height:100%; object-fit:cover}\n.gcard .nm{font-size:12px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis}\n.gcard .sub{font-size:10px; color:var(--sub); margin-top:2px}\n.empty{text-align:center; color:var(--sub); padding:60px 20px; font-size:14px}\n.be{padding:14px 16px; margin-bottom:10px}\n.be .row1{display:flex; align-items:center; gap:10px}\n.be .nm{font-weight:700; font-size:15px; flex:1}\n.dot{width:10px; height:10px; border-radius:50%; flex:none}\n.dot.ok{background:#22c55e; box-shadow:0 0 8px rgba(34,197,94,.7)}\n.dot.bad{background:#ef4444; box-shadow:0 0 8px rgba(239,68,68,.7)}\n.be .sub{font-size:12px; color:var(--sub); margin:6px 0 10px}\n.be .acts{display:flex; gap:6px; flex-wrap:wrap}\n.fab{position:fixed; right:20px; bottom:24px; width:62px; height:62px; border-radius:22px; border:1px solid var(--glass-b);\n  background:linear-gradient(135deg,rgba(96,165,250,.85),rgba(37,99,235,.85));\n  backdrop-filter:blur(18px); -webkit-backdrop-filter:blur(18px);\n  color:#fff; font-size:30px; font-weight:300; cursor:pointer; z-index:30;\n  box-shadow:0 12px 32px rgba(59,130,246,.45), inset 0 1px 0 rgba(255,255,255,.4);}\n.fab:active{transform:scale(.94)}\n/* 弹窗 */\n.modal-bg{position:fixed; inset:0; background:rgba(30,58,95,.32); backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);\n  display:none; align-items:flex-end; justify-content:center; z-index:50}\n.modal-bg.show{display:flex}\n.modal{width:100%; max-width:520px; max-height:86vh; overflow:auto; padding:22px 20px 28px;\n  border-radius:26px 26px 0 0; background:rgba(255,255,255,.88);\n  backdrop-filter:blur(24px) saturate(1.5); -webkit-backdrop-filter:blur(24px) saturate(1.5);\n  border:1px solid var(--glass-b); border-bottom:none}\n.modal h3{margin:0 0 6px; font-size:18px}\n.modal.center{align-self:center; border-radius:26px; margin:0 20px}\n.sheet-btn{display:block; width:100%; text-align:left; border:none; background:none; padding:15px 6px;\n  font-size:16px; color:var(--ink); cursor:pointer; border-bottom:1px solid rgba(59,130,246,.1)}\n.sheet-btn:last-child{border-bottom:none}\n.sheet-btn.danger{color:#dc2626}\n.sheet-btn:active{background:rgba(59,130,246,.08)}\n.prog{height:10px; border-radius:6px; background:rgba(59,130,246,.12); overflow:hidden; margin:12px 0 6px}\n.prog>div{height:100%; width:0%; border-radius:6px; background:linear-gradient(90deg,#60a5fa,#2563eb); transition:width .2s}\n.pstat{font-size:13px; color:var(--sub); margin-bottom:8px}\n#toast{position:fixed; left:50%; bottom:100px; transform:translateX(-50%) translateY(20px); z-index:99;\n  background:rgba(30,58,95,.88); color:#fff; padding:11px 20px; border-radius:16px; font-size:14px;\n  opacity:0; pointer-events:none; transition:all .25s; backdrop-filter:blur(10px); max-width:86vw; text-align:center}\n#toast.show{opacity:1; transform:translateX(-50%) translateY(0)}\n.rowbtns{display:flex; gap:8px; margin-top:16px}\n.rowbtns .btn{flex:1}\n.hidden{display:none!important}\n#preview-body img,#preview-body video{width:100%; border-radius:14px; max-height:60vh}\n#preview-body audio{width:100%; margin-top:10px}\n.selbar{position:fixed; left:50%; transform:translateX(-50%); bottom:24px; z-index:40;\n  display:flex; gap:8px; align-items:center; padding:10px 14px; border-radius:18px}\n.selchk{width:20px; height:20px; accent-color:#3b82f6; flex:none; cursor:pointer}\n.file.sel{outline:2px solid rgba(59,130,246,.5)}\n.gcard.sel{outline:2px solid rgba(59,130,246,.5)}\n</style>\n</head>\n<body>\n\n<div id=\"view-loading\"><div class=\"spinner\"></div></div>\n\n<!-- 登录 -->\n<div id=\"view-login\">\n  <div class=\"glass login-card\">\n    <div class=\"logo\">P</div>\n    <h1>polydrive</h1>\n    <p>输入密码进入你的云盘</p>\n    <input id=\"pw\" type=\"password\" placeholder=\"密码\" autocomplete=\"current-password\">\n    <div style=\"margin-top:14px\"><button class=\"btn\" style=\"width:100%\" onclick=\"doLogin()\">进入</button></div>\n    <div id=\"login-err\"></div>\n  </div>\n</div>\n\n<!-- 主界面 -->\n<div id=\"view-main\">\n  <div class=\"glass topbar\">\n    <div class=\"t\">polydrive</div>\n    <button class=\"btn ghost sm\" onclick=\"doLogout()\">退出</button>\n  </div>\n  <div class=\"glass crumb\" id=\"crumb\"></div>\n  <div class=\"seg\">\n    <button id=\"tab-files\" class=\"on\" onclick=\"showTab('files')\">文件</button>\n    <button id=\"tab-bes\" onclick=\"showTab('bes')\">存储后端</button>\n    <button id=\"tab-tasks\" onclick=\"showTab('tasks')\">备份任务</button>\n  </div>\n  <div id=\"pane-files\">\n    <div class=\"toolbar\">\n      <button class=\"btn ghost sm\" onclick=\"newFolder()\">📁 新建文件夹</button>\n      <button class=\"btn ghost sm\" onclick=\"backupAll()\">☁️ 备份全部</button>\n      <button class=\"btn ghost sm\" onclick=\"checkDeleted()\">🔍 检测失效文件</button>\n      <button class=\"btn ghost sm\" id=\"selbtn\" onclick=\"toggleSelMode()\">☑️ 多选</button>\n      <span class=\"sp\"></span>\n      <select id=\"sortsel\" onchange=\"setSort(this.value)\">\n        <option value=\"time_desc\">时间 ↓</option>\n        <option value=\"time_asc\">时间 ↑</option>\n        <option value=\"name_asc\">名称 A-Z</option>\n        <option value=\"name_desc\">名称 Z-A</option>\n        <option value=\"size_desc\">大小 ↓</option>\n        <option value=\"size_asc\">大小 ↑</option>\n      </select>\n      <button class=\"btn ghost sm\" id=\"viewbtn\" onclick=\"toggleView()\">▦</button>\n    </div>\n    <div id=\"filelist\"></div>\n  </div>\n  <div id=\"pane-bes\" class=\"hidden\">\n    <div id=\"belist\"></div>\n    <div class=\"rowbtns\">\n      <button class=\"btn ghost\" onclick=\"openBeForm('telegram')\">+ Telegram 机器人</button>\n      <button class=\"btn ghost\" onclick=\"openBeForm('webdav')\">+ WebDAV</button>\n    </div>\n  </div>\n  <div id=\"pane-tasks\" class=\"hidden\">\n    <div class=\"toolbar\">\n      <button class=\"btn ghost sm\" onclick=\"loadTasks()\">🔄 刷新</button>\n      <button class=\"btn ghost sm\" onclick=\"clearTasks()\">🧹 清空已完成</button>\n    </div>\n    <div id=\"tasklist\"></div>\n  </div>\n</div>\n<button id=\"fab\" class=\"fab hidden\" onclick=\"pickFile()\">+</button>\n<input id=\"fileinput\" type=\"file\" class=\"hidden\">\n\n<!-- 上传/下载进度 -->\n<div class=\"modal-bg\" id=\"m-prog\"><div class=\"modal\">\n  <h3 id=\"prog-title\">上传中</h3>\n  <div class=\"prog\"><div id=\"prog-bar\"></div></div>\n  <div class=\"pstat\" id=\"prog-stat\"></div>\n  <div class=\"rowbtns\"><button class=\"btn ghost\" id=\"prog-close\" onclick=\"closeModal('m-prog')\">关闭</button></div>\n</div></div>\n\n<!-- 添加后端 -->\n<div class=\"modal-bg\" id=\"m-be\"><div class=\"modal\">\n  <h3 id=\"be-title\">添加 Telegram 机器人</h3>\n  <div id=\"be-fields\"></div>\n  <div class=\"rowbtns\">\n    <button class=\"btn ghost\" onclick=\"closeModal('m-be')\">取消</button>\n    <button class=\"btn\" onclick=\"submitBe()\">添加</button>\n  </div>\n</div></div>\n\n<!-- 操作菜单 -->\n<div class=\"modal-bg\" id=\"m-act\"><div class=\"modal\">\n  <h3 id=\"act-title\"></h3>\n  <div id=\"act-btns\"></div>\n  <div class=\"rowbtns\"><button class=\"btn ghost\" onclick=\"closeModal('m-act')\">取消</button></div>\n</div></div>\n\n<!-- 通用输入 -->\n<div class=\"modal-bg\" id=\"m-prompt\"><div class=\"modal\">\n  <h3 id=\"prompt-title\"></h3>\n  <input id=\"prompt-input\" style=\"margin-top:10px\">\n  <div class=\"rowbtns\">\n    <button class=\"btn ghost\" onclick=\"closeModal('m-prompt')\">取消</button>\n    <button class=\"btn\" id=\"prompt-ok\">确定</button>\n  </div>\n</div></div>\n\n<!-- 预览 -->\n<div class=\"modal-bg\" id=\"m-prev\"><div class=\"modal center\">\n  <h3 id=\"prev-title\" style=\"margin-bottom:12px\"></h3>\n  <div id=\"preview-body\"></div>\n  <div class=\"rowbtns\"><button class=\"btn ghost\" onclick=\"closeModal('m-prev');$('preview-body').innerHTML=''\">关闭</button></div>\n</div></div>\n\n<div id=\"toast\"></div>\n\n<script>\n\"use strict\";\nconst $=id=>document.getElementById(id);\nlet BE_TYPE='telegram';\nlet curPath='/', FILES=[], FOLDERS=[];\nlet sortKey=localStorage.getItem('pd_sort')||'time_desc';\nlet viewMode=localStorage.getItem('pd_view')||'list';\nconst linkCache={};\n/* 多选 */\nlet selMode=false; const SEL=new Set();\nfunction toggleSelMode(){selMode=!selMode; SEL.clear();\n  $('selbtn').textContent=selMode?'✖ 退出多选':'☑️ 多选';\n  renderFiles(); renderSelBar();}\nfunction toggleSel(id){SEL.has(id)?SEL.delete(id):SEL.add(id); renderSelBar();\n  const c=$('sel-'+id);\n  if(c){c.checked=SEL.has(id); const row=c.closest('.file,.gcard'); if(row)row.classList.toggle('sel',SEL.has(id));}}\nfunction selectAllFiles(){FILES.forEach(f=>SEL.add(f.id)); renderFiles(); renderSelBar();}\nfunction renderSelBar(){\n  let bar=$('selbar');\n  if(!selMode){if(bar)bar.remove();return;}\n  if(!bar){bar=document.createElement('div'); bar.id='selbar'; bar.className='selbar glass'; document.body.appendChild(bar);}\n  bar.innerHTML=`<button class=\"btn ghost sm\" onclick=\"selectAllFiles()\">全选</button>\n    <button class=\"btn sm\" onclick=\"dlSelected()\" ${SEL.size?'':'disabled style=\"opacity:.5\"'}>⬇️ 下载选中(${SEL.size})</button>\n    <button class=\"btn danger sm\" onclick=\"delSelected()\" ${SEL.size?'':'disabled style=\"opacity:.5\"'}>🗑️ 删除选中(${SEL.size})</button>\n    <button class=\"btn ghost sm\" onclick=\"toggleSelMode()\">取消</button>`;\n}\nasync function delSelected(){\n  const targets=FILES.filter(f=>SEL.has(f.id));\n  if(!targets.length){toast('请先选择文件');return;}\n  if(!confirm(`删除选中的 ${targets.length} 个文件？各存储后端上的分片也会一起删。`))return;\n  let done=0, fail=0;\n  for(const f of targets){\n    try{await api('/api/files/'+f.id,{method:'DELETE'});done++;}\n    catch(e){fail++;console.warn('delete failed',f.name,e.message);}\n  }\n  SEL.clear(); toggleSelMode(); await refreshFiles();\n  toast(`批量删除完成：成功 ${done}，失败 ${fail}`);\n}\nasync function checkDeleted(){\n  if(!confirm('通过协议号批量检查 Telegram 频道消息是否存在？失效文件会被列出来。'))return;\n  toast('检查中…');\n  try{\n    const j=await api('/api/files/check-deleted',{method:'POST'});\n    const miss=j.missing||[];\n    if(!miss.length){toast(`检查完成，共 ${j.checked} 个，无失效文件 ✅`);return;}\n    const names=miss.slice(0,10).map(m=>m.name).join('\\n');\n    const more=miss.length>10?`\\n…等共 ${miss.length} 个`:'';\n    if(confirm(`发现 ${miss.length} 个失效文件（频道已删除）：\\n${names}${more}\\n\\n是否从网站删除这些记录？`)){\n      let done=0;\n      for(const m of miss){try{await api('/api/files/'+m.id,{method:'DELETE'});done++;}catch{}}\n      await refreshFiles();\n      toast(`已清理 ${done}/${miss.length} 个失效记录`);\n    }\n  }catch(e){toast('检查失败: '+e.message);}\n}\n\n/* ---------- 工具 ---------- */\nfunction toast(m){const t=$('toast');t.textContent=m;t.classList.add('show');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),2600);}\nfunction fmtSize(n){if(n<1024)return n+' B';const u=['KB','MB','GB','TB'];let i=-1;do{n/=1024;i++;}while(n>=1024&&i<u.length-1);return n.toFixed(n>=100?0:1)+' '+u[i];}\nfunction fmtTime(t){const d=new Date(t);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');}\nfunction esc(s){return String(s).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));}\nfunction mimeKind(f){const m=(f.mime||'').toLowerCase(), e=(f.name.split('.').pop()||'').toLowerCase();\n  if(m.startsWith('image/')||['jpg','jpeg','png','gif','webp','bmp','svg'].includes(e))return'image';\n  if(m.startsWith('video/')||['mp4','mkv','mov','avi','webm'].includes(e))return'video';\n  if(m.startsWith('audio/')||['mp3','flac','wav','ogg','m4a'].includes(e))return'audio';\n  if(m==='application/pdf'||e==='pdf')return'pdf';\n  if(['txt','md'].includes(e))return'text';\n  return'other';}\nfunction ficon(name){const k=mimeKind({name});\n  return{image:'🖼️',video:'🎬',audio:'🎵',pdf:'📄',text:'📝'}[k]||({apk:'🤖',zip:'📦',rar:'📦','7z':'📦'}[(name.split('.').pop()||'').toLowerCase()]||'📁');}\nasync function api(path,opt={}){\n  const r=await fetch(path,{credentials:'same-origin',headers:{'Content-Type':'application/json'},...opt});\n  if(r.status===401){showLogin();throw new Error('unauth');}\n  const t=await r.text(); let j={}; try{j=JSON.parse(t);}catch{}\n  if(!r.ok)throw new Error(j.error||('HTTP '+r.status));\n  return j;\n}\nfunction openModal(id){$(id).classList.add('show');}\nfunction closeModal(id){$(id).classList.remove('show');if(id==='m-act'&&typeof bkTimer!=='undefined'){clearInterval(bkTimer);bkTimer=null;}}\nfunction promptBox(title,val,cb){\n  $('prompt-title').textContent=title; $('prompt-input').value=val||'';\n  $('prompt-ok').onclick=()=>{const v=$('prompt-input').value.trim(); if(!v)return; closeModal('m-prompt'); cb(v);};\n  openModal('m-prompt'); setTimeout(()=>$('prompt-input').focus(),100);\n}\n\n/* ---------- SHA256 (流式, 纯 JS) ---------- */\nconst SHA256_K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];\nfunction sha256Init(){return{h:[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19],len:0,buf:new Uint8Array(64),buflen:0};}\nfunction sha256Block(s,w){\n  let[a,b,c,d,e,f,g,h]=s.h;\n  for(let i=0;i<16;i++)w[i]=(s.buf[i*4]<<24)|(s.buf[i*4+1]<<16)|(s.buf[i*4+2]<<8)|s.buf[i*4+3];\n  for(let i=16;i<64;i++){const s0=((w[i-15]>>>7)|(w[i-15]<<25))^((w[i-15]>>>18)|(w[i-15]<<14))^(w[i-15]>>>3);\n    const s1=((w[i-2]>>>17)|(w[i-2]<<15))^((w[i-2]>>>19)|(w[i-2]<<13))^(w[i-2]>>>10);\n    w[i]=(w[i-16]+s0+w[i-7]+s1)|0;}\n  for(let i=0;i<64;i++){const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));\n    const ch=(e&f)^(~e&g);const t1=(h+S1+ch+SHA256_K[i]+w[i])|0;\n    const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));\n    const mj=(a&b)^(a&c)^(b&c);const t2=(S0+mj)|0;\n    h=g;g=f;f=e;e=(d+t1)|0;d=c;c=b;b=a;a=(t1+t2)|0;}\n  s.h[0]=(s.h[0]+a)|0;s.h[1]=(s.h[1]+b)|0;s.h[2]=(s.h[2]+c)|0;s.h[3]=(s.h[3]+d)|0;\n  s.h[4]=(s.h[4]+e)|0;s.h[5]=(s.h[5]+f)|0;s.h[6]=(s.h[6]+g)|0;s.h[7]=(s.h[7]+h)|0;\n}\nfunction sha256Update(s,data){s.len+=data.length;let off=0;\n  const w=new Int32Array(64);\n  while(off<data.length){const take=Math.min(64-s.buflen,data.length-off);\n    s.buf.set(data.subarray(off,off+take),s.buflen);s.buflen+=take;off+=take;\n    if(s.buflen===64){sha256Block(s,w);s.buflen=0;}}}\nfunction sha256Hex(s){\n  const bitLen=s.len*8;\n  const pad=new Uint8Array(s.buflen<56?56-s.buflen:120-s.buflen);\n  pad[0]=0x80; sha256Update(s,pad);\n  const lb=new Uint8Array(8); const dv=new DataView(lb.buffer);\n  dv.setUint32(0,Math.floor(bitLen/0x100000000)); dv.setUint32(4,bitLen>>>0);\n  sha256Update(s,lb);\n  return s.h.map(x=>(x>>>0).toString(16).padStart(8,'0')).join('');}\nasync function fileSha256(file,onprog){\n  const s=sha256Init();const SZ=4*1024*1024;let off=0;\n  while(off<file.size){const part=file.slice(off,off+SZ);\n    sha256Update(s,new Uint8Array(await part.arrayBuffer()));\n    off+=part.size; onprog&&onprog(off/file.size);}\n  return sha256Hex(s);\n}\n\n/* ---------- 登录 ---------- */\nfunction showLogin(){$('view-loading').style.display='none';$('view-login').style.display='flex';$('view-main').style.display='none';$('fab').classList.add('hidden');}\nfunction showMain(){$('view-loading').style.display='none';$('view-login').style.display='none';$('view-main').style.display='block';$('fab').classList.remove('hidden');}\nasync function doLogin(){\n  const pw=$('pw').value; $('login-err').textContent='';\n  try{const r=await fetch('/api/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw})});\n    if(!r.ok)throw new Error('密码错误');\n    $('pw').value=''; showMain(); await refreshAll();\n  }catch(e){$('login-err').textContent=e.message==='密码错误'?'密码错误':('登录失败: '+e.message);}\n}\n$('pw').addEventListener('keydown',e=>{if(e.key==='Enter')doLogin();});\nasync function doLogout(){try{await fetch('/api/logout',{method:'POST',credentials:'same-origin'});}catch{} showLogin();}\n\n/* ---------- 文件浏览 ---------- */\nfunction showTab(t){\n  $('tab-files').classList.toggle('on',t==='files');$('tab-bes').classList.toggle('on',t==='bes');$('tab-tasks').classList.toggle('on',t==='tasks');\n  $('pane-files').classList.toggle('hidden',t!=='files');$('pane-bes').classList.toggle('hidden',t!=='bes');$('pane-tasks').classList.toggle('hidden',t!=='tasks');\n  $('fab').classList.toggle('hidden',t!=='files');\n  if(t==='tasks')loadTasks();\n}\nfunction setSort(v){sortKey=v;localStorage.setItem('pd_sort',v);renderFiles();}\nfunction toggleView(){viewMode=viewMode==='list'?'grid':'list';localStorage.setItem('pd_view',viewMode);$('viewbtn').textContent=viewMode==='list'?'▦':'☰';renderFiles();}\nfunction navTo(p){curPath=p;refreshFiles();}\nfunction renderCrumb(){\n  const segs=curPath.split('/').filter(Boolean);\n  let h=`<button onclick=\"navTo('/')\">🏠 根目录</button>`;\n  let acc='';\n  segs.forEach((s,i)=>{\n    acc+='/'+s;\n    h+=`<span class=\"sep\">/</span>`;\n    h+= i===segs.length-1\n      ? `<span class=\"cur\">${esc(s)}</span><button onclick=\"renameFolder('${esc(s)}')\" title=\"重命名文件夹\" style=\"font-size:12px\">✏️</button>`\n      : `<button onclick=\"navTo('${esc(acc)}')\">${esc(s)}</button>`;\n  });\n  $('crumb').innerHTML=h;\n}\nfunction sortedFiles(){\n  const[k,d]=sortKey.split('_');const dir=d==='asc'?1:-1;\n  return [...FILES].sort((a,b)=>{\n    let r=k==='name'?a.name.localeCompare(b.name,'zh'):k==='size'?a.size-b.size:a.created_at-b.created_at;\n    return r*dir;\n  });\n}\nfunction badges(f){\n  const reps=f.replicas||[];\n  const maxPrio=reps.length?Math.max(...reps.map(r=>r.priority)):0;\n  return reps.map(r=>{\n    const ok=r.total&&r.done>=r.total;\n    const icon=r.type==='telegram'?'🤖':'💾';\n    const star=(r.priority===maxPrio&&reps.length>1)?'⭐':'';\n    const label=star+icon+' '+esc(r.name);\n    return ok?`<span class=\"badge\">${label}</span>`:`<span class=\"badge warn\">${label} ${r.done}/${r.total}</span>`;\n  }).join(' ');\n}\nasync function thumbUrl(f){\n  if(linkCache[f.id])return linkCache[f.id];\n  const reps=f.replicas||[];\n  const single=reps.length&&reps.every(r=>r.total===1);\n  if(mimeKind(f)!=='image'||!single)return null;\n  try{const j=await api('/api/files/'+f.id+'/link',{method:'POST'});linkCache[f.id]=j.url;return j.url;}\n  catch{return null;}\n}\nasync function renderFiles(){\n  renderCrumb();\n  $('sortsel').value=sortKey; $('viewbtn').textContent=viewMode==='list'?'▦':'☰';\n  const el=$('filelist');\n  const files=sortedFiles(), folders=[...FOLDERS].sort((a,b)=>a.localeCompare(b,'zh'));\n  if(!files.length&&!folders.length){el.innerHTML='<div class=\"glass empty\">空文件夹，点右下角 + 上传，或新建子文件夹</div>';return;}\n  let h='';\n  for(const fo of folders){\n    h+= viewMode==='list'\n      ? `<div class=\"glass folder\" onclick=\"navTo('${esc(curPath===\"/\"?'':curPath)}/${esc(fo)}'.replace('//','/'))\"><div class=\"ic\">📁</div><div class=\"nm\">${esc(fo)}</div><div class=\"acts\"><button class=\"iconbtn\" onclick=\"event.stopPropagation();renameFolder('${esc(fo)}')\">✏️</button></div></div>`\n      : `<div class=\"glass gcard\" onclick=\"navTo('${esc(curPath===\"/\"?'':curPath)}/${esc(fo)}'.replace('//','/'))\"><div class=\"thumb\">📁</div><div class=\"nm\">${esc(fo)}</div></div>`;\n  }\n  if(viewMode==='grid')h+='<div class=\"grid\">';\n  for(const f of files){\n    const sel=SEL.has(f.id);\n    const chk=selMode?`<input type=\"checkbox\" class=\"selchk\" id=\"sel-${f.id}\" ${sel?'checked':''} onclick=\"event.stopPropagation();toggleSel('${f.id}')\">`:'';\n    const click=selMode?`toggleSel('${f.id}')`:`openActions('${f.id}')`;\n    const selCls=sel?' sel':'';\n    if(viewMode==='list'){\n      h+=`<div class=\"glass file${selCls}\">${chk}<div class=\"ic\" id=\"ic-${f.id}\">${ficon(f.name)}</div>\n        <div class=\"meta\"><div class=\"nm\" onclick=\"${click}\">${esc(f.name)}</div>\n        <div class=\"sub\">${fmtSize(f.size)} · ${fmtTime(f.created_at)}<br>${badges(f)}</div></div>\n        ${selMode?'':'<div class=\"acts\"><button class=\"iconbtn\" onclick=\"openActions(\\''+f.id+'\\')\">⋯</button></div>'}</div>`;\n    }else{\n      h+=`<div class=\"glass gcard${selCls}\" onclick=\"${click}\"><div class=\"thumb\" id=\"th-${f.id}\">${ficon(f.name)}</div>${chk}<div class=\"nm\">${esc(f.name)}</div><div class=\"sub\">${fmtSize(f.size)}</div></div>`;\n    }\n  }\n  if(viewMode==='grid')h+='</div>';\n  el.innerHTML=h;\n  // 懒加载缩略图 (仅单分片图片)\n  if(viewMode==='grid'){\n    for(const f of files){\n      thumbUrl(f).then(u=>{\n        if(!u)return;\n        const t=$('th-'+f.id); if(t)t.innerHTML=`<img src=\"${u}\" loading=\"lazy\">`;\n        const ic=$('ic-'+f.id); if(ic)ic.innerHTML=`<img src=\"${u}\" loading=\"lazy\">`;\n      });\n    }\n  }\n}\nasync function refreshFiles(){\n  const j=await api('/api/files?path='+encodeURIComponent(curPath));\n  FILES=j.files||[]; FOLDERS=j.folders||[]; curPath=j.path||curPath;\n  SEL.clear(); if(selMode)renderSelBar(); // 换目录清空选择，避免跨目录残留\n  await renderFiles();\n}\nasync function refreshAll(){await refreshFiles();await refreshBes();}\nfunction newFolder(){\n  promptBox('新建文件夹','',v=>{\n    if(/[\\r\\n\\/]/.test(v)){toast('名称不能含 /');return;}\n    navTo((curPath==='/'?'':curPath)+'/'+v);\n  });\n}\nfunction renameFolder(old){\n  promptBox('重命名文件夹',old,v=>{\n    if(/[\\r\\n\\/]/.test(v)){toast('名称不能含 /');return;}\n    const from=(curPath==='/'?'':curPath)+'/'+old;\n    const to=(curPath==='/'?'':curPath)+'/'+v;\n    api('/api/folders/rename',{method:'POST',body:JSON.stringify({from,to})})\n      .then(()=>{toast('已重命名');refreshFiles();}).catch(e=>toast('失败: '+e.message));\n  });\n}\n\n/* ---------- 文件操作 ---------- */\nfunction openActions(id){\n  const f=FILES.find(x=>x.id===id); if(!f)return;\n  $('act-title').textContent=f.name;\n  const k=mimeKind(f), canPrev=['image','video','audio'].includes(k);\n  $('act-btns').innerHTML=`\n    ${canPrev?`<button class=\"sheet-btn\" onclick=\"closeModal('m-act');previewFile('${id}')\">👁️ 在线预览</button>`:''}\n    <button class=\"sheet-btn\" onclick=\"closeModal('m-act');dlFile('${id}')\">⬇️ 下载</button>\n    <button class=\"sheet-btn\" onclick=\"closeModal('m-act');copyLink('${id}')\">🔗 复制直链</button>\n    <button class=\"sheet-btn\" onclick=\"backupOne('${id}')\">☁️ 备份到所有仓库</button>\n    <div id=\"bk-status\" class=\"pstat\"></div>\n    <button class=\"sheet-btn\" onclick=\"closeModal('m-act');renameFile('${id}')\">✏️ 重命名</button>\n    <button class=\"sheet-btn danger\" onclick=\"closeModal('m-act');delFile('${id}')\">🗑️ 删除</button>`;\n  openModal('m-act');\n  pollBackupStatus(f.sha256);\n}\nasync function previewFile(id){\n  const f=FILES.find(x=>x.id===id); if(!f)return;\n  const k=mimeKind(f);\n  if(!['image','video','audio'].includes(k)){toast('该格式不支持预览');return;}\n  $('prev-title').textContent=f.name;\n  $('preview-body').innerHTML='<div class=\"pstat\">加载中…</div>';\n  openModal('m-prev');\n  try{\n    const u=await thumbUrl(f).then(async v=>v||(await api('/api/files/'+id+'/link',{method:'POST'})).url);\n    linkCache[id]=u;\n    const tag=k==='image'?`<img src=\"${u}\">`:k==='video'?`<video src=\"${u}\" controls preload=\"metadata\" playsinline></video>`:`<audio src=\"${u}\" controls preload=\"metadata\"></audio>`;\n    $('preview-body').innerHTML=tag;\n  }catch(e){$('preview-body').innerHTML='<div class=\"pstat\">预览失败: '+esc(e.message)+'</div>';}\n}\nasync function copyLink(id){\n  try{\n    const j=await api('/api/files/'+id+'/link',{method:'POST'});\n    linkCache[id]=j.url;\n    await navigator.clipboard.writeText(j.url).catch(async()=>{\n      const ta=document.createElement('textarea');ta.value=j.url;document.body.appendChild(ta);ta.select();\n      document.execCommand('copy');ta.remove();\n    });\n    toast('直链已复制（永久有效）');\n  }catch(e){toast('失败: '+e.message);}\n}\nlet bkTimer=null;\nasync function pollBackupStatus(sha){\n  const el=$('bk-status');\n  clearInterval(bkTimer); bkTimer=null;\n  if(!el||!sha)return;\n  const tick=async()=>{\n    const box=$('bk-status'); if(!box){clearInterval(bkTimer);return;}\n    try{\n      const j=await api('/api/backup/status?sha256='+encodeURIComponent(sha));\n      const b=j.job;\n      if(!b){box.textContent='';clearInterval(bkTimer);return;}\n      const icon=b.status==='done'?'✅':b.status==='failed'?'❌':'⏳';\n      const label=b.status==='done'?'备份完成':b.status==='failed'?'备份失败':b.status==='running'?'备份中':'已加入队列';\n      box.textContent=`${icon} ${label}${b.detail?'：'+b.detail:''}`;\n      if(b.status==='done'||b.status==='failed')clearInterval(bkTimer);\n    }catch(e){}\n  };\n  await tick();\n  bkTimer=setInterval(tick,5000);\n}\nasync function backupOne(id){\n  const f=FILES.find(x=>x.id===id);\n  try{const j=await api('/api/backup',{method:'POST',body:JSON.stringify({file_id:id})});toast(`已加入备份队列（${j.queued} 个分片）${j.repaired?`，发现 ${j.repaired} 个失效副本将重传`:''}`);}\n  catch(e){toast('失败: '+e.message);}\n  if(f)pollBackupStatus(f.sha256);\n}\nasync function backupAll(){\n  if(!confirm('把全部文件备份到所有仓库？（走 ccs 直连，不耗 Queue 额度）'))return;\n  try{\n    toast('正在提交 ccs 批量备份…');\n    const j=await api('/api/backup',{method:'POST',body:JSON.stringify({all:true})});\n    if(j.ccs){\n      toast(`已提交 ccs 批量备份（${j.queued} 个文件），后台运行中…`);\n    }else{\n      toast(`已加入备份队列（${j.queued} 个分片）`);\n    }\n  }\n  catch(e){toast('失败: '+e.message);}\n}\nconst TASK_LABEL={queued:'已加入队列',running:'进行中',done:'完成',failed:'失败',cancelled:'已取消'};\nasync function loadTasks(){\n  const el=$('tasklist');el.innerHTML='<div class=\"pstat\">加载中…</div>';\n  try{\n    const j=await api('/api/backup/status');\n    const tasks=j.jobs||[];\n    if(!tasks.length){el.innerHTML='<div class=\"pstat\">暂无备份任务</div>';return;}\n    el.innerHTML=tasks.map(t=>{\n      const dt=new Date(t.updated_at).toLocaleString('zh-CN',{hour12:false});\n      const canCancel=(t.status==='queued'||t.status==='running');\n      const stColor=t.status==='done'?'ok':(t.status==='failed'?'bad':'');\n      return `<div class=\"glass be\"><div class=\"row1\">`+\n        `<span class=\"dot ${stColor}\"></span><span class=\"nm\">${esc(t.name||t.sha256.slice(0,12))}</span>`+\n        `<span class=\"badge\">${TASK_LABEL[t.status]||t.status}</span></div>`+\n        `<div class=\"sub\">${esc(t.detail||'')} · ${dt}</div>`+\n        (canCancel?`<div class=\"acts\"><button class=\"btn danger sm\" onclick=\"cancelTask('${t.sha256}')\">✖ 取消</button></div>`:'')+\n        `</div>`;\n    }).join('');\n  }catch(e){el.innerHTML='<div class=\"pstat\">加载失败: '+esc(e.message)+'</div>';}\n}\nasync function cancelTask(sha){\n  if(!confirm('取消这个备份任务？'))return;\n  try{await api('/api/backup/cancel',{method:'POST',body:JSON.stringify({sha256:sha})});toast('已取消');}\n  catch(e){toast('失败: '+e.message);}\n  loadTasks();\n}\nasync function clearTasks(){\n  try{await api('/api/backup/tasks/clear',{method:'POST'});toast('已清空');}\n  catch(e){toast('失败: '+e.message);}\n  loadTasks();\n}\nfunction renameFile(id){\n  const f=FILES.find(x=>x.id===id); if(!f)return;\n  promptBox('重命名',f.name,v=>{\n    api('/api/files/'+id,{method:'PUT',body:JSON.stringify({name:v})})\n      .then(()=>{toast('已重命名');refreshFiles();}).catch(e=>toast('失败: '+e.message));\n  });\n}\nasync function delFile(id){\n  const f=FILES.find(x=>x.id===id);\n  if(!confirm('删除 \"'+(f?f.name:id)+'\"？各存储后端上的分片也会一起删。'))return;\n  try{await api('/api/files/'+id,{method:'DELETE'});toast('已删除');await refreshFiles();}\n  catch(e){toast('删除失败: '+e.message);}\n}\nasync function dlFileCore(f,prefix){\n  const reps=f.replicas||[];\n  const total=reps.length?Math.max(...reps.map(r=>r.total)):Math.ceil(f.size/(16*1024*1024));\n  const parts=[];\n  for(let i=0;i<total;i++){\n    setProg(i/total,prefix+'正在下载分片 '+(i+1)+'/'+total);\n    const r=await fetch(`/api/chunks/${f.sha256}/${i}`,{credentials:'same-origin'});\n    if(!r.ok)throw new Error('分片 '+i+' 下载失败 HTTP '+r.status);\n    parts.push(await r.blob());\n    setProg((i+1)/total,prefix+'正在下载分片 '+(i+1)+'/'+total);\n  }\n  setProg(1,prefix+'正在保存…');\n  const blob=new Blob(parts,{type:f.mime||'application/octet-stream'});\n  const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=f.name;\n  document.body.appendChild(a); a.click(); setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},4000);\n}\nasync function dlFile(id){\n  const f=FILES.find(x=>x.id===id); if(!f)return;\n  // TG 转发直存文件：单文件，直接导航到直链下载（经 302 到流服务，不走分片拼接）\n  if((f.sha256||'').startsWith('tgimport:')){\n    try{\n      const j=await api('/api/files/'+id+'/link',{method:'POST'});\n      const u=j.url+(j.url.includes('?')?'&':'?')+'dl=1';\n      const a=document.createElement('a'); a.href=u; a.download=f.name||'download';\n      document.body.appendChild(a); a.click(); setTimeout(()=>a.remove(),4000);\n      toast('已开始下载');\n    }catch(e){toast('下载失败: '+e.message);}\n    return;\n  }\n  $('prog-title').textContent='下载 '+f.name; setProg(0,'准备…'); $('prog-close').style.display='none'; openModal('m-prog');\n  try{\n    await dlFileCore(f,'');\n    closeModal('m-prog'); toast('下载完成');\n  }catch(e){setProg(0,'');closeModal('m-prog');toast('下载失败: '+e.message);}\n}\n/** 批量下载选中文件 */\nasync function dlSelected(){\n  const targets=FILES.filter(f=>SEL.has(f.id));\n  if(!targets.length){toast('请先选择文件');return;}\n  $('prog-close').style.display='none'; openModal('m-prog');\n  let done=0;\n  try{\n    for(let n=0;n<targets.length;n++){\n      const f=targets[n];\n      const prefix=`[${n+1}/${targets.length}] `;\n      $('prog-title').textContent=prefix+'下载 '+f.name; setProg(0,'准备…');\n      await dlFileCore(f,prefix);\n      done++;\n      await new Promise(r=>setTimeout(r,600)); // 给浏览器保存留间隔，避免多文件下载被拦截\n    }\n    closeModal('m-prog'); toast(`批量下载完成 (${done}/${targets.length})`);\n  }catch(e){setProg(0,'');closeModal('m-prog');toast(`批量下载中断，已完成 ${done}/${targets.length}: `+e.message);}\n  toggleSelMode();\n}\n\n/* ---------- 上传 ---------- */\nfunction pickFile(){$('fileinput').click();}\n$('fileinput').addEventListener('change',async e=>{\n  const file=e.target.files[0]; e.target.value=''; if(!file)return;\n  $('prog-title').textContent='上传 '+file.name; $('prog-close').style.display='none'; openModal('m-prog');\n  try{\n    setProg(0,'正在计算指纹…');\n    const sha=await fileSha256(file,p=>setProg(p*0.2,'正在计算指纹 '+Math.round(p*100)+'%'));\n    setProg(0.2,'正在初始化…');\n    const init=await api('/api/upload/init',{method:'POST',body:JSON.stringify({sha256:sha,name:file.name,path:curPath,size:file.size,mime:file.type||'application/octet-stream'})});\n    if(init.deduped){closeModal('m-prog');toast('秒传成功 🎉');await refreshFiles();return;}\n    const {token,chunkSize,totalChunks}=init;\n    for(let i=0;i<totalChunks;i++){\n      const part=file.slice(i*chunkSize,(i+1)*chunkSize);\n      let ok=false,last='';\n      for(let t=0;t<3&&!ok;t++){\n        try{\n          const r=await fetch(`/api/upload/${token}/chunk/${i}`,{method:'PUT',credentials:'same-origin',body:part});\n          const j=await r.json().catch(()=>({}));\n          if(!r.ok)throw new Error(j.error||('HTTP '+r.status));\n          ok=true;\n        }catch(err){last=err.message;await new Promise(r=>setTimeout(r,1500));}\n      }\n      if(!ok)throw new Error('分片 '+i+' 上传失败: '+last);\n      setProg(0.2+0.7*(i+1)/totalChunks,`正在上传分片 ${i+1}/${totalChunks}`);\n    }\n    setProg(0.95,'正在完成…');\n    await api('/api/upload/complete',{method:'POST',body:JSON.stringify({token})});\n    setProg(1,'完成'); closeModal('m-prog'); toast('上传完成 🎉'); await refreshFiles();\n  }catch(e){closeModal('m-prog'); if(e.message!=='unauth')toast('上传失败: '+e.message);}\n});\nfunction setProg(p,stat){$('prog-bar').style.width=Math.round(p*100)+'%';$('prog-stat').textContent=stat||'';}\n\n/* ---------- 后端管理 ---------- */\nlet BES=[];\nasync function refreshBes(){\n  const j=await api('/api/backends'); BES=j.backends||[];\n  const el=$('belist');\n  if(!BES.length){el.innerHTML='<div class=\"glass empty\">还没有存储后端，先加个 Telegram 机器人</div>';return;}\n  el.innerHTML=BES.map(b=>`\n    <div class=\"glass be\"><div class=\"row1\">\n      <span class=\"dot ${b.healthy?'ok':'bad'}\"></span>\n      <span class=\"nm\">${esc(b.name)}</span>\n      <span class=\"badge\">${b.type==='telegram'?'🤖 Telegram':'💾 WebDAV'}</span>\n    </div>\n    <div class=\"sub\">优先级 ${b.priority} · ${b.enabled?'已启用':'已停用'}${b.last_check?' · 检查于 '+fmtTime(b.last_check):''}</div>\n    <div class=\"acts\">\n      <button class=\"btn ghost sm\" onclick=\"beCheck('${b.id}')\">检查</button>\n      <button class=\"btn ghost sm\" onclick=\"beToggle('${b.id}',${b.enabled?0:1})\">${b.enabled?'停用':'启用'}</button>\n      <button class=\"btn danger sm\" onclick=\"beDel('${b.id}','${esc(b.name)}')\">删除</button>\n    </div></div>`).join('');\n}\nasync function beCheck(id){try{const j=await api('/api/backends/'+id+'/check',{method:'POST'});toast(j.ok?'连接正常 ✅':'连接失败 ❌');await refreshBes();}catch(e){toast('检查失败: '+e.message);}}\nasync function beToggle(id,en){try{await api('/api/backends/'+id,{method:'PUT',body:JSON.stringify({enabled:!!en})});await refreshBes();}catch(e){toast(e.message);}}\nasync function beDel(id,name){if(!confirm('删除后端 \"'+name+'\"？其上的分片记录会清除，文件可能丢失副本。'))return;\n  try{await api('/api/backends/'+id,{method:'DELETE'});toast('已删除');await refreshBes();}catch(e){toast(e.message);}}\nfunction openBeForm(type){\n  BE_TYPE=type;\n  $('be-title').textContent=type==='telegram'?'添加 Telegram 机器人':'添加 WebDAV 备库';\n  $('be-fields').innerHTML=type==='telegram'?`\n    <label>名称</label><input id=\"bf-name\" placeholder=\"tg-bot-2\">\n    <label>Bot Token</label><input id=\"bf-token\" placeholder=\"123456:ABC...\" autocomplete=\"off\">\n    <label>频道 ID</label><input id=\"bf-chat\" placeholder=\"-1001234567890\">\n    <label>优先级（越大越优先，最高者为主库）</label><input id=\"bf-prio\" type=\"number\" value=\"5\">`\n    :`\n    <label>名称</label><input id=\"bf-name\" placeholder=\"dav-bak\">\n    <label>WebDAV 地址</label><input id=\"bf-url\" placeholder=\"https://.../dav/\">\n    <label>用户名</label><input id=\"bf-user\" placeholder=\"\">\n    <label>密码</label><input id=\"bf-pass\" type=\"password\" autocomplete=\"new-password\">\n    <label>优先级</label><input id=\"bf-prio\" type=\"number\" value=\"1\">`;\n  openModal('m-be');\n}\nasync function submitBe(){\n  const g=id=>$(id)?$(id).value.trim():'';\n  try{\n    const body=BE_TYPE==='telegram'\n      ?{name:g('bf-name'),type:'telegram',botToken:g('bf-token'),chatId:g('bf-chat'),priority:parseInt(g('bf-prio'))||0}\n      :{name:g('bf-name'),type:'webdav',url:g('bf-url'),username:g('bf-user'),password:$('bf-pass').value,priority:parseInt(g('bf-prio'))||0};\n    if(!body.name)throw new Error('请填写名称');\n    const j=await api('/api/backends',{method:'POST',body:JSON.stringify(body)});\n    closeModal('m-be'); toast('添加成功 ✅（已有文件会自动补备份）'); await refreshBes();\n    const c=await api('/api/backends/'+j.id+'/check',{method:'POST'});\n    if(!c.ok)toast('已添加，但连接检查失败，请检查配置 ⚠️');\n  }catch(e){toast('添加失败: '+e.message);}\n}\n\n/* ---------- 启动 ---------- */\n(async()=>{\n  try{await api('/api/files?path='+encodeURIComponent(curPath));showMain();await refreshAll();}\n  catch(e){if(e.message!=='unauth')toast('加载失败: '+e.message);showLogin();}\n})();\n</script>\n</body>\n</html>\n";

const tgBase = (env) => (env.TG_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');

/* ---------------- 基础工具 ---------------- */

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function b64encodeBytes(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, arr.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function b64decodeBytes(b64) {
  const s = atob(b64);
  const arr = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
  return arr;
}

async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function getCookie(request, name) {
  const h = request.headers.get('Cookie') || '';
  for (const part of h.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// 规范化文件夹路径: 前导 /, 无尾随 /(根目录除外), 拒绝 ..
function normPath(p) {
  if (typeof p !== 'string') return null;
  let s = p.trim();
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  if (s.includes('..')) return null;
  if (/[\r\n]/.test(s) || s.length > 500) return null;
  return s;
}

/* ---------------- 凭证加解密 (AES-GCM, 主密钥放 Worker secret) ---------------- */

async function getMasterKey(env) {
  const hex = (env.MASTER_KEY || env.WEBDAV_MASTER_KEY || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('MASTER_KEY 未配置 (64 hex)');
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encJson(obj, env) {
  const key = await getMasterKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return b64encodeBytes(out);
}

async function decJson(authEnc, env) {
  const key = await getMasterKey(env);
  const raw = b64decodeBytes(authEnc);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, key, raw.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

// 直链签名 (HMAC-SHA256, 永久有效)
async function getHmacKey(env) {
  const hex = (env.MASTER_KEY || '').trim();
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function fileSig(fileId, env) {
  const key = await getHmacKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('raw:' + fileId));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Telegram 文件直链（file_id -> 下载 URL），边缘缓存 1 小时，省掉每次 getFile
async function tgFileUrl(authEnc, fileId, env) {
  const cacheKey = new Request(`https://pd-cache.internal/tg/${fileId}`);
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) {
      const u = await hit.text();
      if (u.startsWith('https://')) return u;
    }
  } catch {}
  const { botToken } = await decJson(authEnc, env);
  const info = await tgCall(botToken, 'getFile', { file_id: fileId }, env);
  if (!info.file_path) throw new Error('getFile: no file_path');
  const url = `${tgBase(env)}/file/bot${botToken}/${info.file_path}`;
  try {
    await caches.default.put(cacheKey, new Response(url, {
      headers: { 'Cache-Control': 'public, max-age=3600' },
    }));
  } catch {}
  return url;
}

// Telegram webhook 密钥（由 MASTER_KEY 派生，无需额外存储）
async function tgWebhookSecret(env) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.MASTER_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('tg-webhook'));
  return b64encodeBytes(new Uint8Array(sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// MTProto 流媒体签名 (HMAC-SHA256, 与 ccs-us streamer.py 的 sign() 一致)
async function tgStreamKey(env) {
  const hex = (env.TGSTREAM_SECRET || '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('TGSTREAM_SECRET 未配置');
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function tgStreamUrl(chatId, msgId, env, ttlSec = 7 * 86400, dl = false) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const key = await tgStreamKey(env);
  const msg = `${chatId}.${msgId}.${exp}`;
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `https://tgstream.lyrnox.com/s?chat=${encodeURIComponent(chatId)}&msg=${msgId}&exp=${exp}&sig=${hex}${dl ? '&dl=1' : ''}`;
}

// 处理 Telegram webhook 更新：频道新文件自动导入（不保留转发来源信息）
async function handleTgUpdate(update, env) {
  const post = update.channel_post;
  if (!post || (!post.document && !post.video)) return;
  const chatId = String(post.chat.id);
  // 只处理已配置的 Telegram 存储频道
  const backends = await env.DB.prepare(
    "SELECT id, auth_enc FROM backends WHERE type='telegram' AND enabled=1"
  ).all();
  let backendId = null;
  for (const b of backends.results || []) {
    try {
      const { chatId: cid } = await decJson(b.auth_enc, env);
      if (String(cid) === chatId) { backendId = b.id; break; }
    } catch {}
  }
  if (!backendId) return;
  const kind = post.document ? 'document' : 'video';
  const media = post.document || post.video;
  await importTgDocument(media, backendId, env, post.message_id, kind, post.caption);
}

// 转发导入的文件名：优先原文件名，其次消息 caption，最后按类型生成
function tgImportName(media, kind, messageId, caption) {
  const raw = String(media.file_name || '').trim();
  if (raw) return raw.slice(0, 200);
  const cap = String(caption || '').trim().split('\n')[0].slice(0, 200).replace(/[\r\n\/\\]/g, '_');
  if (cap) return cap;
  const extMap = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi' };
  const ext = extMap[String(media.mime_type || '').toLowerCase()] || (kind === 'video' ? 'mp4' : 'bin');
  return `${kind}_${messageId || Date.now()}.${ext}`;
}

// 导入 Telegram 频道的 document/video：直接引用 file_id，不重新上传；
// 用 file_unique_id 生成标识，不下载也能入库（不保留转发来源）
// 同时记录频道 message_id，供 MTProto 流媒体按 Range 拉取
async function importTgDocument(doc, backendId, env, messageId, kind, caption) {
  const fileId = doc.file_id, uniq = doc.file_unique_id;
  if (!fileId || !uniq) return;
  const sha = 'tgimport:' + uniq;
  const now = Date.now();
  const name = tgImportName(doc, kind || 'document', messageId, caption);
  const size = doc.file_size || 0;
  const mime = doc.mime_type || '';
  // 确保 object 存在
  const objExists = await env.DB.prepare('SELECT sha256 FROM objects WHERE sha256=?').bind(sha).first();
  if (!objExists) {
    await env.DB.prepare(
      'INSERT INTO objects (sha256, size, mime, chunk_size, total_chunks, created_at) VALUES (?,?,?,?,?,?)'
    ).bind(sha, size, mime, size, 1, now).run();
  }
  // 确保 chunk 存在（修复：之前只查 objects，chunk 丢失后不再重建）
  const chunkExists = await env.DB.prepare(
    'SELECT 1 FROM chunks WHERE sha256=? AND backend_id=? LIMIT 1'
  ).bind(sha, backendId).first();
  if (!chunkExists) {
    await env.DB.prepare(
      'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?)'
    ).bind(sha, 0, size, backendId, fileId, messageId || null, now).run();
  } else if (messageId) {
    // 补上之前缺失的 message_id（老数据升级）
    await env.DB.prepare(
      'UPDATE chunks SET tg_message_id=? WHERE sha256=? AND tg_message_id IS NULL'
    ).bind(messageId, sha).run();
  }
  const fexists = await env.DB.prepare('SELECT id FROM files WHERE sha256=? AND path=? LIMIT 1').bind(sha, '/').first();
  if (!fexists) {
    await env.DB.prepare(
      'INSERT INTO files (id, name, path, sha256, size, mime, created_at) VALUES (?,?,?,?,?,?,?)'
    ).bind(crypto.randomUUID(), name, '/', sha, size, mime, now).run();
  }
}

// 按字节范围从后端拉取 [a, b]（含端点）
async function backendRange(r, sha, idx, a, b, env, davName, name, total) {
  const want = b - a + 1;
  if (r.btype === 'telegram') {
    // Telegram file 接口支持 Range，直接拉需要的字节
    const url = await tgFileUrl(r.bauth, r.tg_file_id, env);
    const resp = await fetch(url, { headers: { Range: `bytes=${a}-${b}` } });
    if (resp.status === 206) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength === want) return buf;
    }
    if (resp.ok) {
      const full = new Uint8Array(await resp.arrayBuffer());
      if (full.byteLength > b) return full.slice(a, b + 1);
    }
    throw new Error('tg file download: HTTP ' + resp.status);
  }
  // WebDAV：sg 的 wsgidav 支持 Range，直接按需拉（imgbed 的 Range 不可靠，走整块）
  const isSg = (r.burl || '').includes('sg-dav.lyrnox.com');
  if (isSg) {
    const { username, password } = await decJson(r.bauth, env);
    // davName 已是完整路径（导入文件），直接拼接
    let key;
    if (davName && davName.includes('/')) {
      key = davName.split('/').map(encodeURIComponent).join('/');
    } else {
      // 回退到旧逻辑
      const keys = allWebdavKeys(davName, sha, idx, total, name);
      key = keys[0];
    }
    const url = r.burl.replace(/\/+$/, '') + '/' + key.replace(/^\/+/, '');
    const headers = new Headers();
    headers.set('Authorization', 'Basic ' + b64encodeBytes(new TextEncoder().encode(username + ':' + password)));
    headers.set('Range', `bytes=${a}-${b}`);
    const resp = await fetch(url, { headers });
    if (resp.status === 206 || resp.ok) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      // 206 返回的正好是请求范围，直接返回；200 返回全文件，需要切
      if (resp.status === 206) return buf;
      if (buf.byteLength > b) return buf.slice(a, b + 1);
      return buf;
    }
    throw new Error('sg webdav HTTP ' + resp.status);
  }
  const resp = await davGetChunk({ url: r.burl, auth_enc: r.bauth }, davName, sha, idx, total || 1, name || sha.slice(0, 12), env);
  if (!resp.ok || !resp.body) throw new Error('webdav HTTP ' + resp.status);
  const full = new Uint8Array(await resp.arrayBuffer());
  if (full.byteLength <= b) throw new Error('webdav short read');
  return full.slice(a, b + 1);
}

// 分片 Range 字节（含边缘缓存；内容按 sha 寻址不可变，可放心缓存）
// cacheTag 区分后端，避免不同后端缓存串扰
async function chunkRangeCached(cacheTag, sha, idx, a, b, r, env, davName, name, total) {
  const cacheKey = new Request(`https://pd-cache.internal/cr/${cacheTag}/${sha}/${idx}/${a}-${b}`);
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  } catch {}
  const buf = await backendRange(r, sha, idx, a, b, env, davName, name, total);
  if (buf.byteLength <= 2 * 1024 * 1024) {
    try {
      await caches.default.put(cacheKey, new Response(buf, {
        headers: { 'Cache-Control': 'public, max-age=86400', 'Content-Type': 'application/octet-stream' },
      }));
    } catch {}
  }
  return buf;
}

// 判断文件是否为视频（用于「无 Range 请求大文件只返回前 1MB」的视频起播优化）
function isVideoResource(f) {
  if (/^video\//i.test((f && f.mime) || '')) return true;
  return /\.(mp4|mkv|webm|mov|m4v|3gp|avi|ts)$/i.test((f && f.name) || '');
}

// 整文件流式输出 (支持 Range, 用于预览/直链)
async function serveFile(f, obj, request, env) {
  const size = obj.size, chunkSize = obj.chunk_size, total = obj.total_chunks;
  // 如果是 Worker 直连不上的 WebDAV（IP 直连），302 到 ccs 中转代理
  // sg-dav.lyrnox.com 走隧道，Worker 可直连，不需要中转
  const firstChunk = await env.DB.prepare(
    `SELECT b.url, b.auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
     WHERE c.sha256=? AND b.enabled=1 LIMIT 1`
  ).bind(f.sha256).first();
  if (firstChunk && firstChunk.url && firstChunk.url.includes('35.72.248.170')) {
    const { username, password } = await decJson(firstChunk.auth_enc, env);
    const davUrl = firstChunk.url.replace(/\/+$/, '') + '/' + (f.dav_name || f.name).split('/').map(encodeURIComponent).join('/');
    const proxyUrl = `https://tgstream.lyrnox.com/dav?url=${encodeURIComponent(davUrl)}&user=${encodeURIComponent(username)}&pass=${encodeURIComponent(password)}`;
    return Response.redirect(proxyUrl, 302);
  }
  const rangeH = request.headers.get('Range');
  let start = 0, end = size - 1, partial = false;
  if (rangeH) {
    const m = rangeH.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      partial = true;
      start = m[1] === '' ? Math.max(0, size - parseInt(m[2] || '0', 10)) : parseInt(m[1], 10);
      end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
      if (isNaN(start) || isNaN(end) || start >= size || end < start) {
        return new Response('Range Not Satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
    }
  } else if (size > 1024 * 1024 && isVideoResource(f)) {
    // 仅对视频做「无 Range 时先返回前 1MB」优化（moov 约 700KB，够起播；
    // 浏览器随后会继续发 Range）。图片/压缩包/文档等非视频文件若不发 Range，
    // 必须整文件返回，否则直链/下载会被截断成 1MB。
    partial = true;
    start = 0;
    end = Math.min(1024 * 1024 - 1, size - 1);
  }
  const sc = Math.floor(start / chunkSize), ec = Math.floor(end / chunkSize);
  // 一次查出范围内所有分片（含实际大小与后端凭证），每分片取最优后端
  // （原来每分片 2 次 D1 + 每次 getFile，是 Range 请求慢的主因之一）
  const rows = (await env.DB.prepare(
    `SELECT c.idx, c.size AS csize, c.tg_file_id,
            b.id AS bid, b.type AS btype, b.url AS burl, b.auth_enc AS bauth,
            b.healthy, b.priority
     FROM chunks c JOIN backends b ON c.backend_id=b.id
     WHERE c.sha256=? AND c.idx>=? AND c.idx<=? AND b.enabled=1
     ORDER BY c.idx ASC, b.healthy DESC, b.priority DESC`
  ).bind(f.sha256, sc, ec).all()).results || [];
  // 每分片按优先级保留候选后端列表，逐个尝试（故障转移）
  const cands = new Map();
  for (const r of rows) {
    if (!cands.has(r.idx)) cands.set(r.idx, []);
    cands.get(r.idx).push(r);
  }
  const body = new ReadableStream({
    async start(ctrl) {
      try {
        for (let i = sc; i <= ec; i++) {
          const list = cands.get(i);
          if (!list || !list.length) throw new Error('chunk missing: ' + i);
          const cs = i * chunkSize;
          const csize = list[0].csize || chunkSize;
          const a = Math.max(0, start - cs);
          const b = Math.min(end - cs, csize - 1);
          if (b < a) continue;
          let lastErr = '', buf = null;
          for (const r of list) {
            try {
              buf = await chunkRangeCached(r.bid, f.sha256, i, a, b, r, env, f.dav_name, f.name, total);
              break;
            } catch (e) { lastErr = e.message; }
          }
          if (!buf) throw new Error('chunk unavailable: ' + lastErr.slice(0, 100));
          ctrl.enqueue(buf);
        }
        ctrl.close();
      } catch (e) { ctrl.error(e); }
    },
  });
  const h = new Headers();
  h.set('Content-Type', f.mime || 'application/octet-stream');
  h.set('Accept-Ranges', 'bytes');
  h.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  h.set('Cache-Control', 'public, max-age=86400');
  if (partial) {
    h.set('Content-Range', `bytes ${start}-${end}/${size}`);
    h.set('Content-Length', String(end - start + 1));
    return new Response(body, { status: 206, headers: h });
  }
  h.set('Content-Length', String(size));
  return new Response(body, { status: 200, headers: h });
}

/* ---------------- 会话 ---------------- */

async function createSession(env) {
  const token = b64encodeBytes(crypto.getRandomValues(new Uint8Array(32)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await env.SESSIONS.put('sess:' + token, JSON.stringify({ c: Date.now() }), { expirationTtl: SESSION_TTL });
  return token;
}

async function getSession(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const v = await env.SESSIONS.get('sess:' + token);
  return v ? token : null;
}

function sessionCookieHeader(token, maxAge) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function requireAuth(request, env) {
  const token = await getSession(request, env);
  if (!token) return json({ error: 'unauthorized' }, 401);
  return null;
}

async function loginRateLimit(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const k = 'loginrl:' + ip;
  const raw = await env.SESSIONS.get(k);
  const now = Date.now();
  const arr = raw ? JSON.parse(raw).filter((t) => now - t < LOGIN_WINDOW_S * 1000) : [];
  if (arr.length >= LOGIN_MAX_ATTEMPTS) return false;
  arr.push(now);
  await env.SESSIONS.put(k, JSON.stringify(arr), { expirationTtl: 60 });
  return true;
}

/* ---------------- Telegram ---------------- */

// 最高优先级的健康后端 = 主库 (上传直写这里, 其余后台复制)
async function pickPrimary(env) {
  const r = await env.DB.prepare(
    'SELECT * FROM backends WHERE enabled=1 AND healthy=1 ORDER BY priority DESC LIMIT 1'
  ).first();
  return r || null;
}

// TG 上的文件名: 尽可能保留原格式
// 单分片(<=32MB)直接用原文件名; 多分片用 原名.p00000.ext
function tgFilename(name, idx, total) {
  const safe = String(name || 'file').slice(0, 200).replace(/[\r\n]/g, '');
  if (total === 1) return safe;
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  return `${base}.p${String(idx).padStart(5, '0')}${ext}`;
}

async function tgCall(botToken, method, body, env) {
  const r = await fetch(`${tgBase(env)}/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`tg ${method}: ${j.description || 'HTTP ' + r.status}`);
  return j.result;
}

// 流式构造 multipart (不经过内存全缓冲, 头+文件流+尾)
function multipartStream(boundary, fields, fileName, fileStream) {
  const enc = new TextEncoder();
  const pres = [];
  for (const [k, v] of Object.entries(fields)) {
    pres.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  }
  pres.push(`--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const preBytes = enc.encode(pres.join(''));
  const postBytes = enc.encode(`\r\n--${boundary}--\r\n`);
  return new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(preBytes);
      if (fileStream) {
        const reader = fileStream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            ctrl.enqueue(value);
          }
        } finally { reader.releaseLock(); }
      }
      ctrl.enqueue(postBytes);
      ctrl.close();
    },
  });
}

async function tgSendChunk(be, chunkBytes, filename, env) {
  const { botToken, chatId } = await decJson(be.auth_enc, env);
  const boundary = '----pd' + crypto.randomUUID().replace(/-/g, '');
  const body = multipartStream(boundary,
    { chat_id: String(chatId), disable_notification: 'true', caption: filename },
    filename, new Blob([chunkBytes]).stream());
  const r = await fetch(`${tgBase(env)}/bot${botToken}/sendDocument`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
    duplex: 'half',
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error('sendDocument: ' + (j.description || 'HTTP ' + r.status));
  return { fileId: j.result.document.file_id, messageId: j.result.message_id };
}

async function tgDownloadStream(be, fileId, env) {
  const { botToken } = await decJson(be.auth_enc, env);
  const info = await tgCall(botToken, 'getFile', { file_id: fileId }, env);
  if (!info.file_path) throw new Error('getFile: no file_path');
  const r = await fetch(`${tgBase(env)}/file/bot${botToken}/${info.file_path}`);
  if (!r.ok || !r.body) throw new Error('tg file download: HTTP ' + r.status);
  return r;
}

/* ---------------- WebDAV (备库) ---------------- */

async function davFetch(be, key, opts, env) {
  const { username, password } = await decJson(be.auth_enc, env);
  const url = be.url.replace(/\/+$/, '') + '/' + key.replace(/^\/+/, '');
  const headers = new Headers(opts.headers || {});
  headers.set('Authorization', 'Basic ' + b64encodeBytes(new TextEncoder().encode(username + ':' + password)));
  return fetch(url, { ...opts, headers, redirect: 'follow' });
}

const chunkKey = (sha, idx) => `${sha}/chunk_${String(idx).padStart(5, '0')}.bin`; // 最旧 key, 仅回退
const DAV_DIR = 'polydrive-backup';
// WebDAV 备份布局:
//   单文件: polydrive-backup/<原名>
//   多分片: polydrive-backup/<原名>/<原名>.pNNNNN.扩展名
const webdavKey = (davName, idx, total) => {
  if (total === 1) return `${DAV_DIR}/${encodeURIComponent(davName)}`;
  return `${DAV_DIR}/${encodeURIComponent(davName)}/${encodeURIComponent(tgFilename(davName, idx, total))}`;
};
// 文件在 WebDAV 上的全部 key（单文件, 或多分片按 CHUNK_SIZE 切片）。
// 必须与上传/复制时使用的 total_chunks(=ceil(size/CHUNK_SIZE)) 保持一致,
// 否则清理/存在性校验会漏删真实文件或误判分片缺失。
function webdavKeysForFile(davName, size) {
  if (!size || size <= CHUNK_SIZE) return [webdavKey(davName, 0, 1)];
  const total = Math.ceil(size / CHUNK_SIZE);
  const keys = [];
  for (let i = 0; i < total; i++) keys.push(webdavKey(davName, i, total));
  return keys;
}
// 历史 key（回退读取/清理孤儿用）
const legacyWebdavKeys = (sha, idx, name, total) => [
  `${sha}/${encodeURIComponent(tgFilename(name, idx, total))}`,
  chunkKey(sha, idx),
];
function allWebdavKeys(davName, sha, idx, total, name) {
  const keys = [];
  if (davName) keys.push(webdavKey(davName, idx, total));
  const nm = name || davName || sha.slice(0, 12);
  for (const k of legacyWebdavKeys(sha, idx, nm, total)) if (!keys.includes(k)) keys.push(k);
  return keys;
}
// 确保文件有唯一的 WebDAV 显示名（原名；重名时加短 sha 后缀）
async function ensureDavName(env, sha256, fallbackName) {
  const f = await env.DB.prepare('SELECT dav_name, name FROM files WHERE sha256=? LIMIT 1').bind(sha256).first();
  if (f && f.dav_name) return f.dav_name;
  const base = String((f && f.name) || fallbackName || 'file').slice(0, 150).replace(/[\r\n\/]/g, '_') || 'file';
  let candidate = base;
  const conflict = await env.DB.prepare('SELECT 1 FROM files WHERE dav_name=? AND sha256!=? LIMIT 1')
    .bind(candidate, sha256).first();
  if (conflict) candidate = base.slice(0, 120) + '_' + String(sha256).slice(0, 8);
  await env.DB.prepare('UPDATE files SET dav_name=? WHERE sha256=?').bind(candidate, sha256).run();
  return candidate;
}
// WebDAV 分片读取: 新 key 优先, 404 回退历史 key
async function davGetChunk(be, davName, sha, idx, total, name, env) {
  // 导入的外部文件：dav_name 已是完整路径，直接用
  if (davName && davName.includes('/')) {
    const directKey = davName.split('/').map(encodeURIComponent).join('/');
    const r = await davFetch(be, directKey, { method: 'GET' }, env);
    if (r.status !== 404) return r;
    await r.arrayBuffer().catch(() => {});
  }
  for (const k of allWebdavKeys(davName, sha, idx, total, name)) {
    const r = await davFetch(be, k, { method: 'GET' }, env);
    if (r.status !== 404) return r;
    await r.arrayBuffer().catch(() => {});
  }
  return { ok: false, status: 404 };
}
// 检查 WebDAV 上分片是否真实存在(只看状态码, 不下载内容)
// 单文件: 任一 key 存在即算存在；多分片: 全部分片存在才算存在
async function davChunkExists(be, davName, sha, idx, total, name, size, env) {
  const checkOne = async (k) => {
    try {
      const r = await davFetch(be, k, { method: 'GET' }, env);
      try { if (r.body) await r.body.cancel(); } catch {}
      if (r.ok) return true;
      return r.status !== 404 ? null : false; // 非 404 无法判断 -> null
    } catch { return null; }
  };
  if (davName && size > CHUNK_SIZE) {
    // 多分片: 逐个检查，任一 404 即不存在
    for (const k of webdavKeysForFile(davName, size)) {
      const ok = await checkOne(k);
      if (ok === false) return false;
    }
    return true;
  }
  // 单文件: 新 key / 历史 key 任一存在即可
  const nm = name || davName || sha.slice(0, 12);
  const keys = davName ? [webdavKey(davName, 0, 1)] : [];
  for (const k of legacyWebdavKeys(sha, idx, nm, total)) if (!keys.includes(k)) keys.push(k);
  for (const k of keys) {
    const ok = await checkOne(k);
    if (ok === true) return true;
  }
  return false;
}

/* ---------------- 路由 ---------------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      // 非 API 路径: 返回前端页面
      if (!path.startsWith('/api/')) {
        return new Response(FRONTEND_HTML, {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
        });
      }

      if (path === '/api/login' && method === 'POST') {
        if (!(await loginRateLimit(request, env))) return json({ error: 'too many attempts' }, 429);
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const hash = await sha256hex(String(body.password || ''));
        if (!env.PASSWORD_HASH || hash !== env.PASSWORD_HASH.trim().toLowerCase()) {
          return json({ error: 'invalid password' }, 401);
        }
        const token = await createSession(env);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader(token, SESSION_TTL) });
      }

      // 一键设置 Telegram webhook（需登录）：主 Telegram 机器人的频道新文件自动导入到网站
      if (path === '/api/telegram/setup-webhook' && method === 'POST') {
        const sess = await getSession(request, env);
        if (!sess) return json({ error: 'unauthorized' }, 401);
        const primary = await pickPrimary(env);
        if (!primary || primary.type !== 'telegram') return json({ error: 'no telegram primary backend' }, 400);
        const { botToken } = await decJson(primary.auth_enc, env);
        const secret = await tgWebhookSecret(env);
        const hookUrl = new URL('/api/tg-hook', request.url).toString();
        const r = await fetch(`${tgBase(env)}/bot${botToken}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: hookUrl, secret_token: secret, allowed_updates: ['channel_post'] }),
        });
        const j = await r.json().catch(() => ({}));
        if (!j.ok) return json({ error: 'setWebhook: ' + (j.description || ('HTTP ' + r.status)) }, 500);
        return json({ ok: true, url: hookUrl });
      }

      // Telegram webhook：频道新文件自动导入（校验 secret）
      if (path === '/api/tg-hook' && method === 'POST') {
        const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
        const expect = await tgWebhookSecret(env).catch(() => '');
        if (!expect || secret !== expect) return json({ error: 'forbidden' }, 403);
        const update = await request.json().catch(() => ({}));
        ctx.waitUntil(handleTgUpdate(update, env).catch(() => {}));
        return json({ ok: true });
      }

      if (path === '/api/logout' && method === 'POST') {
        const token = getCookie(request, SESSION_COOKIE);
        if (token) await env.SESSIONS.delete('sess:' + token);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader('', 0) });
      }

      if (path === '/api/health' && method === 'GET') return json({ ok: true, time: Date.now() });

      // 签名直链 (公开, 凭签名访问)
      const rawMatch = path.match(/^\/api\/raw\/([0-9a-fA-F-]{36})$/);
      if (rawMatch && method === 'GET') {
        const sig = url.searchParams.get('sig') || '';
        const expect = await fileSig(rawMatch[1], env).catch(() => '');
        if (!expect || !timingSafeEqual(sig.toLowerCase(), expect)) {
          return json({ error: 'bad signature' }, 403);
        }
        const f = await env.DB.prepare('SELECT * FROM files WHERE id=?').bind(rawMatch[1]).first();
        if (!f) return json({ error: 'not found' }, 404);
        const obj = await env.DB.prepare('SELECT * FROM objects WHERE sha256=?').bind(f.sha256).first();
        if (!obj) return json({ error: 'not found' }, 404);
        // 频道导入的大文件：经 MTProto 流媒体 302（支持 Range/拖动，不走 Bot API 20MB 限制）
        if (f.sha256.startsWith('tgimport:')) {
          const chunk = await env.DB.prepare(
            `SELECT c.tg_message_id, b.auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
             WHERE c.sha256=? AND c.idx=0 LIMIT 1`
          ).bind(f.sha256).first();
          const msgId = chunk && chunk.tg_message_id;
          if (msgId) {
            try {
              const { chatId } = await decJson(chunk.auth_enc, env);
              const dl = url.searchParams.get('dl') === '1';
              return Response.redirect(await tgStreamUrl(chatId, msgId, env, 7 * 86400, dl), 302);
            } catch (e) { /* 降级走原逻辑 */ }
          }
        }
        return serveFile(f, obj, request, env);
      }

      const unauth = await requireAuth(request, env);
      if (unauth) return unauth;

      /* --- 文件列表 (每个文件在每个后端上的副本进度) --- */
      if (path === '/api/files' && method === 'GET') {
        const dir = url.searchParams.get('path') || '/';
        const files = await env.DB.prepare(
          `SELECT f.*, o.total_chunks FROM files f LEFT JOIN objects o ON f.sha256=o.sha256
           WHERE f.path=? ORDER BY f.created_at DESC`
        ).bind(dir).all();
        const bes = await env.DB.prepare(
          'SELECT id, name, type, priority FROM backends WHERE enabled=1 ORDER BY priority DESC'
        ).all();
        const backends = bes.results || [];
        const counts = await env.DB.prepare(
          `SELECT c.sha256, c.backend_id, COUNT(DISTINCT c.idx) AS done FROM chunks c
           WHERE c.sha256 IN (SELECT sha256 FROM files WHERE path=?)
           GROUP BY c.sha256, c.backend_id`
        ).bind(dir).all();
        const cmap = {};
        for (const r of counts.results || []) cmap[r.sha256 + '|' + r.backend_id] = r.done;
        // 子文件夹: 当前目录下的直接子目录
        const allPaths = await env.DB.prepare('SELECT DISTINCT path FROM files').all();
        const prefix = dir === '/' ? '/' : dir + '/';
        const fset = new Set();
        for (const r of allPaths.results || []) {
          const p = r.path;
          if (!p.startsWith(prefix) || p === dir) continue;
          const seg = p.slice(prefix.length).split('/')[0];
          if (seg) fset.add(seg);
        }
        const list = [];
        for (const f of files.results || []) {
          const total = f.total_chunks || 0;
          const replicas = backends.map((b) => ({
            backend_id: b.id, name: b.name, type: b.type, priority: b.priority,
            done: cmap[f.sha256 + '|' + b.id] || 0, total,
          }));
          const { total_chunks, ...rest } = f;
          list.push({ ...rest, replicas });
        }
        return json({ files: list, folders: [...fset].sort(), path: dir });
      }

      /* --- 视频列表 (短视频 feed 用: 全库视频, 带签名直链) --- */
      if (path === '/api/videos' && method === 'GET') {
        const rows = await env.DB.prepare(
          `SELECT id, name, path, size, mime, created_at FROM files
           WHERE mime LIKE 'video/%'
              OR lower(name) LIKE '%.mp4' OR lower(name) LIKE '%.mkv'
              OR lower(name) LIKE '%.webm' OR lower(name) LIKE '%.mov'
              OR lower(name) LIKE '%.m4v' OR lower(name) LIKE '%.3gp'
              OR lower(name) LIKE '%.avi' OR lower(name) LIKE '%.ts'
           ORDER BY created_at DESC`
        ).all();
        const list = [];
        for (const f of rows.results || []) {
          const sig = await fileSig(f.id, env);
          list.push({
            id: f.id, name: f.name, path: f.path, size: f.size,
            mime: f.mime, created_at: f.created_at,
            url: `${url.origin}/api/raw/${f.id}?sig=${sig}`,
          });
        }
        return json(list);
      }

      /* --- 上传初始化 --- */
      if (path === '/api/upload/init' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const { sha256, name, path: dir = '/', size, mime } = body;
        if (!/^[0-9a-fA-F]{64}$/.test(String(sha256 || ''))) return json({ error: 'sha256 required' }, 400);
        if (!name || typeof size !== 'number' || size <= 0) return json({ error: 'name and size required' }, 400);
        const sha = sha256.toLowerCase();
        const primary = await pickPrimary(env);
        if (!primary) return json({ error: 'no healthy backend' }, 503);

        const existing = await env.DB.prepare('SELECT * FROM objects WHERE sha256=?').bind(sha).first();
        if (existing) {
          const id = crypto.randomUUID();
          const now = Date.now();
          await env.DB.prepare(
            'INSERT INTO files (id, name, path, sha256, size, mime, created_at) VALUES (?,?,?,?,?,?,?)'
          ).bind(id, String(name).slice(0, 255), String(dir).slice(0, 255), sha, existing.size, mime || existing.mime || null, now).run();
          return json({ deduped: true, file: { id, name, path: dir, sha256: sha, size: existing.size, created_at: now } });
        }

        const totalChunks = Math.ceil(size / CHUNK_SIZE);
        const token = crypto.randomUUID();
        const now = Date.now();
        await env.DB.prepare(
          'INSERT INTO pending_uploads (token, sha256, name, path, size, mime, chunk_size, total_chunks, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
        ).bind(token, sha, String(name).slice(0, 255), String(dir).slice(0, 255), size, mime || null, CHUNK_SIZE, totalChunks, now, now + 3600_000).run();
        return json({ deduped: false, token, chunkSize: CHUNK_SIZE, totalChunks });
      }

      /* --- 上传分片 (直写最高优先级主库, 其余后台复制) --- */
      const chunkMatch = path.match(/^\/api\/upload\/([0-9a-fA-F-]{36})\/chunk\/(\d+)$/);
      if (chunkMatch && method === 'PUT') {
        const [, token, idxStr] = chunkMatch;
        const idx = parseInt(idxStr, 10);
        const pend = await env.DB.prepare('SELECT * FROM pending_uploads WHERE token=?').bind(token).first();
        if (!pend || Date.now() > pend.expires_at) return json({ error: 'invalid or expired token' }, 404);
        if (idx < 0 || idx >= pend.total_chunks) return json({ error: 'chunk index out of range' }, 400);
        const clen = parseInt(request.headers.get('content-length') || '0', 10);
        if (clen > pend.chunk_size) return json({ error: 'chunk too large' }, 413);
        if (!request.body) return json({ error: 'empty body' }, 400);

        // 幂等: 已传过的块直接返回
        const done = await env.DB.prepare('SELECT COUNT(*) AS c FROM chunks WHERE sha256=? AND idx=?').bind(pend.sha256, idx).first();
        if (done.c > 0) return json({ ok: true, idx, deduped: true });

        const primary = await pickPrimary(env);
        if (!primary) return json({ error: 'no healthy backend' }, 503);

        const buf = new Uint8Array(await request.arrayBuffer());
        if (buf.byteLength > pend.chunk_size) return json({ error: 'chunk too large' }, 413);
        if (buf.byteLength === 0) return json({ error: 'empty chunk' }, 400);

        const filename = tgFilename(pend.name, idx, pend.total_chunks);
        const now = Date.now();
        try {
          let fileId = null, messageId = null;
          if (primary.type === 'telegram') {
            const r = await tgSendChunk(primary, buf, filename, env);
            fileId = r.fileId; messageId = r.messageId;
          } else {
            const davName = await ensureDavName(env, pend.sha256, pend.name);
            const r = await davFetch(primary, webdavKey(davName, idx, pend.total_chunks), {
              method: 'PUT', body: buf,
              headers: { 'Content-Type': 'application/octet-stream' },
            }, env);
            await r.arrayBuffer().catch(() => {});
            if (!(r.status === 200 || r.status === 201 || r.status === 204)) {
              throw new Error('webdav PUT HTTP ' + r.status);
            }
          }
          await env.DB.prepare(
            'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(sha256, idx, backend_id) DO UPDATE SET tg_file_id=excluded.tg_file_id, tg_message_id=excluded.tg_message_id'
          ).bind(pend.sha256, idx, buf.byteLength, primary.id, fileId, messageId, now).run();
        } catch (e) {
          // 主库失败: 标记不健康, 客户端重试会自动选下一个
          await env.DB.prepare('UPDATE backends SET healthy=0, last_check=? WHERE id=?').bind(now, primary.id).run();
          return json({ error: `primary backend failed (${primary.name}): ${e.message}` }, 502);
        }
        return json({ ok: true, idx, primary: primary.name });
      }

      /* --- 上传完成 (校验块数, 落盘, 入复制队列) --- */
      if (path === '/api/upload/complete' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const pend = await env.DB.prepare('SELECT * FROM pending_uploads WHERE token=?').bind(body.token).first();
        if (!pend || Date.now() > pend.expires_at) return json({ error: 'invalid or expired token' }, 404);
        const cnt = await env.DB.prepare('SELECT COUNT(DISTINCT idx) AS c FROM chunks WHERE sha256=?').bind(pend.sha256).first();
        if (cnt.c !== pend.total_chunks) {
          return json({ error: `incomplete upload: ${cnt.c}/${pend.total_chunks} chunks`, done: cnt.c, total: pend.total_chunks }, 400);
        }
        const now = Date.now();
        const id = crypto.randomUUID();
        await env.DB.batch([
          env.DB.prepare('INSERT INTO objects (sha256, size, mime, chunk_size, total_chunks, created_at) VALUES (?,?,?,?,?,?)')
            .bind(pend.sha256, pend.size, pend.mime, pend.chunk_size, pend.total_chunks, now),
          env.DB.prepare('INSERT INTO files (id, name, path, sha256, size, mime, created_at) VALUES (?,?,?,?,?,?,?)')
            .bind(id, pend.name, pend.path, pend.sha256, pend.size, pend.mime, now),
          env.DB.prepare('DELETE FROM pending_uploads WHERE token=?').bind(body.token),
        ]);
        // 每块一条复制消息 (备库 fan-out 由 consumer 做)
        for (let i = 0; i < pend.total_chunks; i++) {
          try { await env.REPLICATE.send({ sha256: pend.sha256, idx: i }); } catch { break; }
        }
        return json({ ok: true, file: { id, name: pend.name, path: pend.path, sha256: pend.sha256, size: pend.size, created_at: now } });
      }

      /* --- 手动备份: 把指定文件或全部文件的分片入队, 后台补齐到所有后端 --- */
      if (path === '/api/backup' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        let rows;
        let fileSha = null;
        if (body.all && !body.ccs) {
          // 走 ccs 批量直连，不经过 Queue（Queue 免费额度不够）
          const webdav = await env.DB.prepare(
            "SELECT * FROM backends WHERE type='webdav' AND enabled=1 LIMIT 1"
          ).first();
          if (!webdav) return json({ error: 'no webdav enabled' }, 400);
          const { username, password } = await decJson(webdav.auth_enc, env);
          const files = await env.DB.prepare(
            `SELECT f.name, f.size, f.sha256, c.tg_message_id, b.auth_enc as tg_auth
             FROM files f
             JOIN chunks c ON c.sha256=f.sha256
             JOIN backends b ON c.backend_id=b.id AND b.type='telegram'
             LEFT JOIN chunks wc ON wc.sha256=f.sha256 AND wc.backend_id=?
             WHERE wc.sha256 IS NULL AND c.tg_message_id IS NOT NULL
             GROUP BY f.sha256`
          ).bind(webdav.id).all();
          const tasks = [];
          // 新频道 ID 写死（backend 里存的可能是旧的）
          const CHAT_ID = -1004364015512;
          for (const r of files.results || []) {
            if (!r.tg_message_id) continue;
            tasks.push({ chat_id: CHAT_ID, msg_id: r.tg_message_id, dav_name: r.name, size: r.size, sha256: r.sha256 });
          }
          if (!tasks.length) return json({ ok: true, queued: 0, total: 0 });
          const sr = await fetch('https://tgstream.lyrnox.com/bulk_copy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tasks, webdav: { url: webdav.url, username, password } }),
          });
          const sj = await sr.json().catch(() => ({}));
          // 记录 backup_jobs
          for (const t of tasks) {
            await env.DB.prepare(
              `INSERT INTO backup_jobs (sha256, name, status, detail, updated_at) VALUES (?,?,?,?,?)
               ON CONFLICT(sha256) DO UPDATE SET status='running', detail='ccs 批量备份中', updated_at=?`
            ).bind(t.sha256, t.dav_name, 'running', 'ccs 批量备份中', Date.now(), Date.now()).run().catch(() => {});
          }
          return json({ ok: true, queued: tasks.length, total: tasks.length, ccs: true, streamer: sj });
        }
        if (body.all) {
          const limit = Math.min(parseInt(body.limit) || 100, 100);
          const offset = parseInt(body.offset) || 0;
          rows = await env.DB.prepare('SELECT DISTINCT sha256, idx FROM chunks LIMIT ? OFFSET ?').bind(limit, offset).all();
        } else if (body.file_id) {
          const f = await env.DB.prepare('SELECT sha256 FROM files WHERE id=?').bind(body.file_id).first();
          if (!f) return json({ error: 'not found' }, 404);
          fileSha = f.sha256;
          rows = await env.DB.prepare('SELECT DISTINCT sha256, idx FROM chunks WHERE sha256=?').bind(f.sha256).all();
        } else {
          return json({ error: 'file_id or all required' }, 400);
        }
        const list = rows.results || [];
        // 校验: D1 有记录但对方仓库实际没有的分片, 删记录让 consumer 重传
        // (否则备份会直接跳过, 永远补不上)
        // 批量 all 时跳过逐个校验（配额不够），由 consumer 按需处理
        let repaired = 0;
        const skipVerify = !!body.all;
        const metaCache = new Map();
        const getMeta = async (sha) => {
          if (!metaCache.has(sha)) {
            const m = await env.DB.prepare(
              'SELECT f.name, f.dav_name, f.size, o.total_chunks FROM files f LEFT JOIN objects o ON f.sha256=o.sha256 WHERE f.sha256=? LIMIT 1'
            ).bind(sha).first();
            metaCache.set(sha, { name: m ? m.name : sha.slice(0, 12), davName: m ? m.dav_name : null, size: m ? m.size : 0, total: m && m.total_chunks ? m.total_chunks : 1 });
          }
          return metaCache.get(sha);
        };
        if (!skipVerify) for (const c of list) {
          const have = await env.DB.prepare(
            'SELECT c.backend_id, b.type FROM chunks c JOIN backends b ON c.backend_id=b.id WHERE c.sha256=? AND c.idx=? AND b.enabled=1'
          ).bind(c.sha256, c.idx).all();
          const meta = await getMeta(c.sha256);
          for (const h of have.results || []) {
            if (h.type !== 'webdav') continue; // Telegram 暂做信任
            const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(h.backend_id).first();
            if (!be) continue;
            const ok = await davChunkExists(be, meta.davName, c.sha256, c.idx, meta.total, meta.name, meta.size, env);
            if (!ok) {
              await env.DB.prepare('DELETE FROM chunks WHERE sha256=? AND idx=? AND backend_id=?')
                .bind(c.sha256, c.idx, h.backend_id).run();
              repaired++;
            }
          }
        }
        let n = 0;
        for (const c of list) {
          try { await env.REPLICATE.send({ sha256: c.sha256, idx: c.idx }); n++; }
          catch { break; }
        }
        // 记录备份任务(供进度查询)
        const jobShas = [...new Set(list.map((c) => c.sha256))];
        for (const js of jobShas) {
          const meta = await getMeta(js);
          await env.DB.prepare(
            `INSERT INTO backup_jobs (sha256, name, status, detail, updated_at) VALUES (?,?,?,?,?)
             ON CONFLICT(sha256) DO UPDATE SET status='queued', detail=?, updated_at=?`
          ).bind(js, meta.name, 'queued', n ? '已加入队列' : '无需备份', Date.now(), n ? '已加入队列' : '无需备份', Date.now()).run().catch(() => {});
        }
        const totalRes = body.all ? await env.DB.prepare('SELECT COUNT(*) c FROM (SELECT DISTINCT sha256, idx FROM chunks)').first() : null;
        return json({ ok: true, queued: n, repaired, total: totalRes ? totalRes.c : n, offset: body.all ? (parseInt(body.offset)||0) + n : 0 });
      }

      /* --- 备份进度查询 --- */
      if (path === '/api/backup/status' && method === 'GET') {
        const sha = url.searchParams.get('sha256');
        if (sha) {
          const j = await env.DB.prepare('SELECT * FROM backup_jobs WHERE sha256=?').bind(sha).first();
          return json({ job: j || null });
        }
        const all = await env.DB.prepare('SELECT * FROM backup_jobs ORDER BY updated_at DESC LIMIT 20').all();
        return json({ jobs: all.results || [] });
      }

      // 取消备份任务（同时通知 ccs 停掉复制）
      if (path === '/api/backup/cancel' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const sha = body.sha256 || '';
        if (!sha) return json({ error: 'missing sha256' }, 400);
        const j = await env.DB.prepare('SELECT task_id FROM backup_jobs WHERE sha256=?').bind(sha).first().catch(() => null);
        if (j && j.task_id) {
          try { await fetch(`https://tgstream.lyrnox.com/copy/cancel?task_id=${j.task_id}`, { method: 'POST' }); } catch {}
        }
        await env.DB.prepare("UPDATE backup_jobs SET status='cancelled', detail='用户手动取消', updated_at=? WHERE sha256=?")
          .bind(Date.now(), sha).run().catch(() => {});
        return json({ ok: true });
      }

      // 清空已完成/失败/已取消的任务记录
      if (path === '/api/backup/tasks/clear' && method === 'POST') {
        await env.DB.prepare("DELETE FROM backup_jobs WHERE status IN ('done','failed','cancelled')").run().catch(() => {});
        return json({ ok: true });
      }

      /* --- 文件重命名 --- */
      const renameMatch = path.match(/^\/api\/files\/([0-9a-fA-F-]{36})$/);
      if (renameMatch && method === 'PUT') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const name = String(body.name || '').trim().slice(0, 255);
        if (!name || /[\r\n\/]/.test(name)) return json({ error: 'bad name' }, 400);
        const f = await env.DB.prepare('SELECT id FROM files WHERE id=?').bind(renameMatch[1]).first();
        if (!f) return json({ error: 'not found' }, 404);
        await env.DB.prepare('UPDATE files SET name=? WHERE id=?').bind(name, renameMatch[1]).run();
        return json({ ok: true });
      }

      /* --- 生成永久直链 (签名) --- */
      const linkMatch = path.match(/^\/api\/files\/([0-9a-fA-F-]{36})\/link$/);
      if (linkMatch && method === 'POST') {
        const f = await env.DB.prepare('SELECT id FROM files WHERE id=?').bind(linkMatch[1]).first();
        if (!f) return json({ error: 'not found' }, 404);
        const sig = await fileSig(linkMatch[1], env);
        return json({ url: `${url.origin}/api/raw/${linkMatch[1]}?sig=${sig}` });
      }

      /* --- 文件夹重命名 (批量改路径) --- */
      if (path === '/api/folders/rename' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const from = normPath(body.from), to = normPath(body.to);
        if (!from || from === '/' || !to || to === '/' || from === to) return json({ error: 'bad path' }, 400);
        if (to === from || to.startsWith(from + '/')) return json({ error: 'cannot move into itself' }, 400);
        const escLike = (s) => s.replace(/[\\%_]/g, '\\$&');
        await env.DB.prepare(
          `UPDATE files SET path = CASE WHEN path = ? THEN ? ELSE ? || substr(path, ?) END
           WHERE path = ? OR path LIKE ? ESCAPE '\\'`
        ).bind(from, to, to, from.length + 1, from, escLike(from) + '/%').run();
        return json({ ok: true });
      }
      const dlMatch = path.match(/^\/api\/chunks\/([^\/]+)\/(\d+)$/);
      if (dlMatch && method === 'GET') {
        const sha = dlMatch[1].toLowerCase();
        const idx = parseInt(dlMatch[2], 10);
        // 频道导入文件：单分片，直接 302 到 MTProto 流服务（fetch 会跟随跳转拿字节）
        if (sha.startsWith('tgimport:')) {
          const chunk = await env.DB.prepare(
            `SELECT c.tg_message_id, b.auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
             WHERE c.sha256=? AND c.idx=? LIMIT 1`
          ).bind(dlMatch[1], idx).first();
          const msgId = chunk && chunk.tg_message_id;
          if (msgId) {
            try {
              const { chatId } = await decJson(chunk.auth_enc, env);
              return Response.redirect(await tgStreamUrl(chatId, msgId, env), 302);
            } catch {}
          }
          return json({ error: 'chunk not found' }, 404);
        }
        if (!/^[0-9a-f]{64}$/.test(sha)) return json({ error: 'bad sha' }, 400);
        const rows = await env.DB.prepare(
          `SELECT c.*, b.type, b.healthy, b.enabled, b.priority FROM chunks c JOIN backends b ON c.backend_id=b.id
           WHERE c.sha256=? AND c.idx=? AND b.enabled=1 ORDER BY b.healthy DESC, b.priority DESC`
        ).bind(sha, idx).all();
        const cands = rows.results || [];
        if (!cands.length) return json({ error: 'chunk not found' }, 404);
        let lastErr = '';
        const meta = await env.DB.prepare(
          'SELECT f.name, f.dav_name, o.total_chunks FROM files f LEFT JOIN objects o ON f.sha256=o.sha256 WHERE f.sha256=? LIMIT 1'
        ).bind(sha).first();
        const dname = meta ? meta.name : sha.slice(0, 12);
        const dtotal = meta && meta.total_chunks ? meta.total_chunks : 1;
        const ddav = meta ? meta.dav_name : null;
        for (const c of cands) {
          try {
            const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(c.backend_id).first();
            if (be.type === 'telegram') {
              const r = await tgDownloadStream(be, c.tg_file_id, env);
              const h = new Headers();
              h.set('Content-Type', 'application/octet-stream');
              const cl = r.headers.get('Content-Length');
              if (cl) h.set('Content-Length', cl);
              h.set('Cache-Control', 'private, max-age=3600');
              return new Response(r.body, { status: 200, headers: h });
            } else {
              const r = await davGetChunk(be, ddav, sha, idx, dtotal, dname, env);
              if (!r.ok || !r.body) { lastErr = 'webdav HTTP ' + r.status; await r.arrayBuffer().catch(() => {}); continue; }
              const h = new Headers();
              h.set('Content-Type', 'application/octet-stream');
              const cl = r.headers.get('Content-Length');
              if (cl) h.set('Content-Length', cl);
              h.set('Cache-Control', 'private, max-age=3600');
              return new Response(r.body, { status: 200, headers: h });
            }
          } catch (e) { lastErr = e.message; }
        }
        return json({ error: 'all sources failed', detail: lastErr.slice(0, 200) }, 502);
      }

      /* --- 检测 Telegram 频道已删除的文件 (经 MTProto 协议号批量查消息) --- */
      if (path === '/api/files/check-deleted' && method === 'POST') {
        const sess = await getSession(request, env);
        if (!sess) return json({ error: 'unauth' }, 401);
        // 取所有有 TG 分片的文件及其消息 ID
        const rows = await env.DB.prepare(
          `SELECT DISTINCT f.id, f.name, b.auth_enc, c.tg_message_id
           FROM files f JOIN chunks c ON c.sha256=f.sha256
           JOIN backends b ON c.backend_id=b.id
           WHERE b.type='telegram' AND b.enabled=1 AND c.tg_message_id IS NOT NULL`
        ).all();
        const list = rows.results || [];
        // 按 chat_id 分组
        const byChat = {};
        for (const r of list) {
          let chatId = null;
          try { chatId = (await decJson(r.auth_enc, env)).chatId; } catch {}
          if (!chatId) continue;
          if (!byChat[chatId]) byChat[chatId] = [];
          byChat[chatId].push(r);
        }
        const missing = [];
        for (const [chatId, items] of Object.entries(byChat)) {
          // 每批 100 个
          for (let i = 0; i < items.length; i += 100) {
            const batch = items.slice(i, i + 100);
            try {
              const cr = await fetch('https://tgstream.lyrnox.com/check_msgs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, msg_ids: batch.map(b => b.tg_message_id) }),
              });
              const cj = await cr.json();
              const missSet = new Set(cj.missing || []);
              for (const b of batch) {
                if (missSet.has(b.tg_message_id)) missing.push({ id: b.id, name: b.name, tg_message_id: b.tg_message_id });
              }
            } catch (e) {
              // 单批失败跳过，不阻断
            }
          }
        }
        return json({ missing, checked: list.length });
      }

      /* --- 删除文件 (级联删各库分片) --- */
      const delMatch = path.match(/^\/api\/files\/([0-9a-fA-F-]{36})$/);
      if (delMatch && method === 'DELETE') {
        const file = await env.DB.prepare('SELECT * FROM files WHERE id=?').bind(delMatch[1]).first();
        if (!file) return json({ error: 'not found' }, 404);
        await env.DB.prepare('DELETE FROM files WHERE id=?').bind(file.id).run();
        const ref = await env.DB.prepare('SELECT COUNT(*) AS c FROM files WHERE sha256=?').bind(file.sha256).first();
        const errs = [];
        if (ref.c === 0) {
          const rows = await env.DB.prepare(
            'SELECT c.*, b.type, b.url FROM chunks c JOIN backends b ON c.backend_id=b.id WHERE c.sha256=?'
          ).bind(file.sha256).all();
          const ob = await env.DB.prepare('SELECT total_chunks FROM objects WHERE sha256=?').bind(file.sha256).first();
          const dtotal = ob && ob.total_chunks ? ob.total_chunks : 1;
          for (const c of rows.results || []) {
            try {
              const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(c.backend_id).first();
              if (be.type === 'telegram' && c.tg_message_id) {
                const { botToken, chatId } = await decJson(be.auth_enc, env);
                await tgCall(botToken, 'deleteMessage', { chat_id: chatId, message_id: c.tg_message_id }, env);
              } else if (be.type === 'webdav') {
                // 新 key（含分片）+ 历史 key 都删
                const delKeys = file.dav_name ? webdavKeysForFile(file.dav_name, file.size) : [];
                const nm = file.name || file.dav_name || file.sha256.slice(0, 12);
                for (const k of legacyWebdavKeys(file.sha256, c.idx, nm, dtotal)) if (!delKeys.includes(k)) delKeys.push(k);
                for (const k of delKeys) {
                  try {
                    const r = await davFetch(be, k, { method: 'DELETE' }, env);
                    await r.arrayBuffer().catch(() => {});
                  } catch {}
                }
              }
            } catch (e) { errs.push(c.backend_id.slice(0, 8) + ': ' + e.message); }
          }
          await env.DB.batch([
            env.DB.prepare('DELETE FROM chunks WHERE sha256=?').bind(file.sha256),
            env.DB.prepare('DELETE FROM objects WHERE sha256=?').bind(file.sha256),
          ]);
        }
        return json({ ok: true, warning: errs.length ? errs.join('; ') : undefined });
      }

      /* --- backends 管理 --- */
      if (path === '/api/backends' && method === 'GET') {
        const r = await env.DB.prepare(
          'SELECT id, name, type, url, priority, enabled, healthy, last_check, created_at FROM backends ORDER BY priority DESC'
        ).all();
        return json({ backends: r.results || [] });
      }

      if (path === '/api/backends' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
        const { name, type, priority = 0 } = body;
        if (!name || (type !== 'telegram' && type !== 'webdav')) {
          return json({ error: "name and type ('telegram'|'webdav') required" }, 400);
        }
        let authEnc, url = '';
        if (type === 'telegram') {
          if (!body.botToken || !body.chatId) return json({ error: 'botToken and chatId required' }, 400);
          authEnc = await encJson({ botToken: String(body.botToken), chatId: String(body.chatId) }, env);
        } else {
          if (!body.url || !body.username || !body.password) return json({ error: 'url, username, password required' }, 400);
          if (!/^https?:\/\//.test(body.url)) return json({ error: 'bad url' }, 400);
          url = body.url.replace(/\/+$/, '');
          authEnc = await encJson({ username: String(body.username), password: String(body.password) }, env);
        }
        const id = crypto.randomUUID();
        await env.DB.prepare(
          'INSERT INTO backends (id, name, type, url, auth_enc, priority, enabled, healthy, created_at) VALUES (?,?,?,?,?,?,1,1,?)'
        ).bind(id, String(name).slice(0, 100), type, url, authEnc, parseInt(priority, 10) || 0, Date.now()).run();
        // 新后端加入: 把已有分片全部入队, 后台自动补齐副本
        try {
          const existing = await env.DB.prepare('SELECT DISTINCT sha256, idx FROM chunks').all();
          for (const c of existing.results || []) {
            await env.REPLICATE.send({ sha256: c.sha256, idx: c.idx });
          }
        } catch { /* 队列不可用不影响添加 */ }
        return json({ ok: true, id });
      }

      const beMatch = path.match(/^\/api\/backends\/([0-9a-fA-F-]{36})(\/(check))?$/);
      if (beMatch) {
        const beId = beMatch[1];
        const action = beMatch[3];
        const be = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(beId).first();
        if (!be) return json({ error: 'backend not found' }, 404);
        if (method === 'DELETE' && !action) {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM backends WHERE id=?').bind(beId),
            env.DB.prepare('DELETE FROM chunks WHERE backend_id=?').bind(beId),
          ]);
          return json({ ok: true });
        }
        if (method === 'PUT' && !action) {
          let body;
          try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
          const updates = [];
          const vals = [];
          if (body.name !== undefined) { updates.push('name=?'); vals.push(String(body.name).slice(0, 100)); }
          if (body.priority !== undefined) { updates.push('priority=?'); vals.push(parseInt(body.priority, 10) || 0); }
          if (body.enabled !== undefined) { updates.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
          if (body.botToken && body.chatId) { updates.push('auth_enc=?'); vals.push(await encJson({ botToken: String(body.botToken), chatId: String(body.chatId) }, env)); }
          if (body.username && body.password) { updates.push('auth_enc=?'); vals.push(await encJson({ username: String(body.username), password: String(body.password) }, env)); }
          if (!updates.length) return json({ error: 'nothing to update' }, 400);
          vals.push(beId);
          await env.DB.prepare(`UPDATE backends SET ${updates.join(', ')} WHERE id=?`).bind(...vals).run();
          return json({ ok: true });
        }
        if (method === 'POST' && action === 'check') {
          const ok = await checkBackendHealth(be, env);
          await env.DB.prepare('UPDATE backends SET healthy=?, last_check=? WHERE id=?')
            .bind(ok ? 1 : 0, Date.now(), beId).run();
          return json({ ok, healthy: ok ? 1 : 0 });
        }
        return json({ error: 'method not allowed' }, 405);
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'internal error', detail: String((e && e.message) || e).slice(0, 300) }, 500);
    }
  },

  /* ---------------- Queue consumer: 分片复制到其他后端 (后台扇出) ---------------- */
  async queue(batch, env) {
    const jobUpdate = async (sha256, status, detail) => {
      try {
        await env.DB.prepare(
          `INSERT INTO backup_jobs (sha256, status, detail, updated_at) VALUES (?,?,?,?)
           ON CONFLICT(sha256) DO UPDATE SET status=excluded.status, detail=excluded.detail, updated_at=excluded.updated_at`
        ).bind(sha256, status, String(detail || '').slice(0, 200), Date.now()).run();
      } catch {}
    };
    for (const msg of batch.messages) {
      const { sha256, idx, phase, task_id } = msg.body || {};
      if (!sha256 || idx === undefined) { msg.ack(); continue; }
      // 用户已取消的任务直接丢弃
      try {
        const cj = await env.DB.prepare("SELECT status FROM backup_jobs WHERE sha256=?").bind(sha256).first();
        if (cj && cj.status === 'cancelled') { msg.ack(); continue; }
      } catch {}
      // 第二阶段：轮询 ccs 复制任务状态
      if (phase === 'poll') {
        try {
          const cc = await env.DB.prepare("SELECT status FROM backup_jobs WHERE sha256=?").bind(sha256).first();
          if (cc && cc.status === 'cancelled') {
            try { await fetch(`https://tgstream.lyrnox.com/copy/cancel?task_id=${task_id}`, { method: 'POST' }); } catch {}
            msg.ack(); continue;
          }
          const sr = await fetch(`https://tgstream.lyrnox.com/copy/status?task_id=${task_id}`);
          const st = await sr.json().catch(() => ({}));
          if (!st.status) throw new Error('copy status lost');
          if (st.status === 'done') {
            // 写 chunk 记录 + 清理孤儿
            const fr2 = await env.DB.prepare('SELECT name, size FROM files WHERE sha256=? LIMIT 1').bind(sha256).first();
            const oro2 = await env.DB.prepare('SELECT total_chunks FROM objects WHERE sha256=?').bind(sha256).first();
            const dname2 = fr2 ? fr2.name : sha256.slice(0, 12);
            const dtotal2 = oro2 && oro2.total_chunks ? oro2.total_chunks : 1;
            const davName2 = await ensureDavName(env, sha256, dname2);
            const newKey2 = webdavKey(davName2, idx, dtotal2);
            const tgts = await env.DB.prepare('SELECT * FROM backends WHERE enabled=1 AND type!=?').bind('telegram').all();
            const now2 = Date.now();
            for (const t of (tgts.results || [])) {
              await env.DB.prepare(
                'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(sha256, idx, backend_id) DO NOTHING'
              ).bind(sha256, idx, (fr2 && fr2.size) || 0, t.id, null, null, now2).run();
              for (const ok of legacyWebdavKeys(sha256, idx, dname2, dtotal2)) {
                if (ok === newKey2) continue;
                try { await davFetch(t, ok, { method: 'DELETE' }, env); } catch {}
              }
            }
            const chk3 = await env.DB.prepare(
              'SELECT COUNT(DISTINCT idx) AS ci, COUNT(*) AS c FROM chunks WHERE sha256=?'
            ).bind(sha256).first().catch(() => null);
            const bec3 = await env.DB.prepare('SELECT COUNT(*) AS c FROM backends WHERE enabled=1').first().catch(() => null);
            if (chk3 && bec3 && chk3.ci > 0 && chk3.c >= chk3.ci * bec3.c) {
              await jobUpdate(sha256, 'done', '备份完成');
            } else {
              await jobUpdate(sha256, 'running', '分片 ' + idx + ' 已复制，等待其余');
            }
            msg.ack();
          } else if (st.status === 'failed' || st.status === 'cancelled') {
            await jobUpdate(sha256, st.status === 'cancelled' ? 'cancelled' : 'failed',
              st.status === 'cancelled' ? '用户手动取消' : ('ccs copy failed: ' + (st.error || 'unknown')).slice(0, 200));
            msg.ack();
          } else {
            await jobUpdate(sha256, 'running', `ccs 复制中 [${st.status}]: ${st.progress_mb || 0}MB / ${st.total_mb || 0}MB`);
            await env.REPLICATE.send({ sha256, idx, phase: 'poll', task_id }, { delaySeconds: 30 });
            msg.ack();
          }
        } catch (e) {
          await jobUpdate(sha256, 'failed', String((e && e.message) || e).slice(0, 200));
          msg.ack();
        }
        continue;
      }
      try {
        const have = await env.DB.prepare(
          'SELECT backend_id FROM chunks WHERE sha256=? AND idx=?'
        ).bind(sha256, idx).all();
        const haveIds = new Set((have.results || []).map((r) => r.backend_id));
        const targets = await env.DB.prepare(
          'SELECT * FROM backends WHERE enabled=1'
        ).all();
        const missing = (targets.results || []).filter((b) => !haveIds.has(b.id));
        if (!missing.length) { msg.ack(); continue; }
        let prevErr = '';
        try {
          const pj = await env.DB.prepare('SELECT status, detail FROM backup_jobs WHERE sha256=?').bind(sha256).first();
          if (pj && pj.status === 'failed' && pj.detail) prevErr = pj.detail;
        } catch {}
        await jobUpdate(sha256, 'running',
          (prevErr ? '重试中，上次失败：' + prevErr : '开始复制到 ' + missing.map((b) => b.name).join('、')));

        // 找一个健康源下载
        const src = await env.DB.prepare(
          `SELECT c.*, b.auth_enc AS src_auth_enc FROM chunks c JOIN backends b ON c.backend_id=b.id
           WHERE c.sha256=? AND c.idx=? AND b.enabled=1 AND b.healthy=1 LIMIT 1`
        ).bind(sha256, idx).first();
        if (!src) throw new Error('no healthy source for chunk');
        const srcBe = await env.DB.prepare('SELECT * FROM backends WHERE id=?').bind(src.backend_id).first();
        // 原文件名(供 WebDAV 新 key 与 Telegram 文件名使用)
        const fr = await env.DB.prepare('SELECT name FROM files WHERE sha256=? LIMIT 1').bind(sha256).first();
        const oro = await env.DB.prepare('SELECT total_chunks FROM objects WHERE sha256=?').bind(sha256).first();
        const dname = fr ? fr.name : sha256.slice(0, 12);
        const dtotal = oro && oro.total_chunks ? oro.total_chunks : 1;
        const davName = await ensureDavName(env, sha256, dname);
        const filename = tgFilename(dname, idx, dtotal);
        const now = Date.now();
        // 大文件/TG直存: 交给 ccs-us 复制（下载到本地 -> 直传 WebDAV -> 立删，5 并发）
        // (Bot API 下载上限 20MB；Worker 128MB 内存/时间也不适合跑大文件)
        const useStream = srcBe.type === 'telegram' && (sha256.startsWith('tgimport:') || (src.size || 0) > 20 * 1024 * 1024);
        const streamTargets = missing.filter((b) => b.type !== 'telegram');
        if (useStream) {
          if (!streamTargets.length) { msg.ack(); continue; }
          if (!src.tg_message_id) throw new Error('no tg message id for copy source');
          // 去重：如果已有进行中的 ccs 任务，直接复用，不开新任务
          let taskId = null;
          try {
            const ej = await env.DB.prepare('SELECT task_id FROM backup_jobs WHERE sha256=?').bind(sha256).first();
            if (ej && ej.task_id) {
              const chk = await fetch(`https://tgstream.lyrnox.com/copy/status?task_id=${ej.task_id}`);
              const cs = await chk.json().catch(() => ({}));
              if (cs.status === 'queued' || cs.status === 'downloading' || cs.status === 'uploading') {
                taskId = ej.task_id;
              }
            }
          } catch {}
          const { chatId } = await decJson(src.src_auth_enc, env);
          const dests = [];
          for (const t of streamTargets) {
            const cred = await decJson(t.auth_enc, env);
            dests.push({
              base_url: t.url.replace(/\/+$/, '') + '/' + DAV_DIR,
              dav_name: davName,
              user: cred.username,
              pass: cred.password,
            });
          }
          const exp = Math.floor(Date.now() / 1000) + 3600;
          const skey = await tgStreamKey(env);
          const cmsg = `${chatId}.${src.tg_message_id}.${exp}`;
          const csig = await crypto.subtle.sign('HMAC', skey, new TextEncoder().encode(cmsg));
          const chex = [...new Uint8Array(csig)].map((b) => b.toString(16).padStart(2, '0')).join('');
          if (!taskId) {
            const cr = await fetch(
              `https://tgstream.lyrnox.com/copy?chat=${chatId}&msg=${src.tg_message_id}&exp=${exp}&sig=${chex}`,
              { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ dests, dav_name: davName }) }
            );
            const cj = await cr.json().catch(() => ({}));
            if (!cr.ok || !cj.task_id) throw new Error('copy start failed: ' + (cj.error || ('HTTP ' + cr.status)));
            taskId = cj.task_id;
            await jobUpdate(sha256, 'running', '已提交 ccs 复制任务');
          } else {
            await jobUpdate(sha256, 'running', '复用进行中的 ccs 复制任务');
          }
          try {
            await env.DB.prepare('UPDATE backup_jobs SET task_id=?, name=? WHERE sha256=?')
              .bind(taskId, dname, sha256).run();
          } catch {}
          // 两阶段：不再长轮询，30 秒后发延迟消息回来查状态（单次调用子请求不超限）
          await env.REPLICATE.send(
            { sha256, idx, phase: 'poll', task_id: taskId },
            { delaySeconds: 30 }
          );
          msg.ack();
          continue;
        }
        let buf = null;
        if (srcBe.type === 'telegram') {
          const dl = await tgDownloadStream(srcBe, src.tg_file_id, env);
          buf = new Uint8Array(await dl.arrayBuffer());
        } else {
          const r = await davGetChunk(srcBe, davName, sha256, idx, dtotal, dname, env);
          if (!r.ok || !r.body) throw new Error('webdav source HTTP ' + r.status);
          buf = new Uint8Array(await r.arrayBuffer());
        }

        let failed = false;
        for (const t of missing) {
          try {
            let fileId = null, messageId = null;
            if (t.type === 'telegram') {
              const r = await tgSendChunk(t, buf, filename, env);
              fileId = r.fileId; messageId = r.messageId;
            } else {
              const newKey = webdavKey(davName, idx, dtotal);
              const r = await davFetch(t, newKey, {
                method: 'PUT', body: buf,
                headers: { 'Content-Type': 'application/octet-stream' },
              }, env);
              await r.arrayBuffer().catch(() => {});
              if (!(r.status === 200 || r.status === 201 || r.status === 204)) {
                throw new Error('PUT HTTP ' + r.status);
              }
              // 清理历史 key 的孤儿文件
              for (const ok of legacyWebdavKeys(sha256, idx, dname, dtotal)) {
                if (ok === newKey) continue;
                try { await davFetch(t, ok, { method: 'DELETE' }, env); } catch {}
              }
            }
            await env.DB.prepare(
              'INSERT INTO chunks (sha256, idx, size, backend_id, tg_file_id, tg_message_id, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(sha256, idx, backend_id) DO NOTHING'
            ).bind(sha256, idx, src.size || (buf ? buf.byteLength : 0), t.id, fileId, messageId, now).run();
          } catch (e) { failed = true; }
        }
        if (failed) {
          await jobUpdate(sha256, 'failed', '部分目标复制失败，将重试');
          msg.retry();
        } else {
          // 检查该文件是否已在全部启用后端上齐备
          const chk = await env.DB.prepare(
            'SELECT COUNT(DISTINCT idx) AS ci, COUNT(*) AS c FROM chunks WHERE sha256=?'
          ).bind(sha256).first().catch(() => null);
          const bec = await env.DB.prepare('SELECT COUNT(*) AS c FROM backends WHERE enabled=1').first().catch(() => null);
          if (chk && bec && chk.ci > 0 && chk.c >= chk.ci * bec.c) {
            await jobUpdate(sha256, 'done', '备份完成');
          } else {
            await jobUpdate(sha256, 'running', '分片 ' + idx + ' 已复制，等待其余');
          }
          msg.ack();
        }
      } catch (e) {
        await jobUpdate(sha256, 'failed', String((e && e.message) || e).slice(0, 200));
        msg.retry();
      }
    }
  },

  /* ---------------- Cron: 健康检查 ---------------- */
  async scheduled(event, env, ctx) {
    const bes = await env.DB.prepare('SELECT * FROM backends WHERE enabled=1').all();
    const now = Date.now();
    for (const be of bes.results || []) {
      const ok = await checkBackendHealth(be, env);
      await env.DB.prepare('UPDATE backends SET healthy=?, last_check=? WHERE id=?')
        .bind(ok ? 1 : 0, now, be.id).run();
    }
  },
};

async function checkBackendHealth(be, env) {
  try {
    if (be.type === 'telegram') {
      const { botToken } = await decJson(be.auth_enc, env);
      const r = await fetch(`${tgBase(env)}/bot${botToken}/getMe`);
      const j = await r.json().catch(() => ({}));
      return j.ok === true;
    }
    const { username, password } = await decJson(be.auth_enc, env);
    const r = await fetch(be.url.replace(/\/+$/, '') + '/', {
      method: 'PROPFIND',
      headers: {
        'Authorization': 'Basic ' + b64encodeBytes(new TextEncoder().encode(username + ':' + password)),
        'Depth': '0',
      },
    });
    await r.arrayBuffer().catch(() => {});
    return r.status === 207 || r.status === 200 || r.status === 301;
  } catch {
    return false;
  }
}
