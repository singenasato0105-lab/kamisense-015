/* ===== 神センス！スタートタイミング「0.15」チャレンジ  リアルタイムリレー =====
   依存パッケージゼロ（Node標準のみ）。会場LANのホストPC1台で起動、または Render 等の公開ホストに載せる。
   （OCT謝恩会ゲームの server.js を踏襲）

   仕組み：
     GET  /events  … SSE。接続中の全端末へ配信。接続直後に最新stateを送って遅参も即同期。
     POST /send    … 端末からのメッセージ受信→中継。admin発は全端末へ、参加者(挑戦者/投票者)発はadminへ。
     静的配信      … / (役割選択) /admin /screen(投影) /player(挑戦者)  ※全員参加型（投票者枠は廃止）
   起動： node server.js  （PORT=9000 node server.js でポート変更）
*/
const http=require('http'), fs=require('fs'), path=require('path'), crypto=require('crypto');
// 運営PIN：運営の命令(type:'state'/'cmd' で src:'admin')は、ヘッダ X-Admin-Pin が環境変数 ADMIN_PIN と一致した時だけ受け付ける。
// ADMIN_PIN 未設定時は運営命令を全て拒否する（PINなしで公開されるのを防ぐ。ローカルでも ADMIN_PIN=xxxx node server.js で起動）。
const ADMIN_PIN=String(process.env.ADMIN_PIN||'').trim();
const PIN_HASH=ADMIN_PIN?crypto.createHash('sha256').update(ADMIN_PIN).digest():null;
function pinOk(v){ if(!PIN_HASH||typeof v!=='string'||!v)return false; const h=crypto.createHash('sha256').update(v.trim()).digest(); return crypto.timingSafeEqual(h,PIN_HASH); }
// 総当たり対策：同じ送り元からPIN違いが5回続いたら10分間はPINを照合しない（正しいPINでも拒否）。成功すれば失敗回数は消える。
const PIN_MAX_FAIL=5, PIN_LOCK_MS=10*60*1000; const pinFails=new Map();
function clientKey(req){ const h=req.headers; const xf=String(h['x-forwarded-for']||'').split(',').map(x=>x.trim()).filter(Boolean);
  return String(h['cf-connecting-ip']||h['true-client-ip']||xf[xf.length-1]||(req.socket&&req.socket.remoteAddress)||'?'); }
function checkPin(req){   // 戻り値: 'ok' | 'nopin'(サーバ未設定) | 'locked' | 'bad'
  if(!PIN_HASH)return 'nopin';
  const k=clientKey(req), now=Date.now(); let f=pinFails.get(k);
  if(f&&f.until>now)return 'locked';
  if(f&&now-f.last>PIN_LOCK_MS)f=null;   // ロック明け・最後の失敗から10分経過なら数え直し
  if(pinOk(req.headers['x-admin-pin'])){ pinFails.delete(k); return 'ok'; }
  const n=(f&&!f.until?f.n:0)+1;
  pinFails.set(k,{n:n, last:now, until:n>=PIN_MAX_FAIL?now+PIN_LOCK_MS:0});
  console.warn('[admin] PIN不一致 from '+k+' ('+n+'回目)'+(n>=PIN_MAX_FAIL?' → 10分ロック':''));
  if(pinFails.size>5000)pinFails.clear();
  return n>=PIN_MAX_FAIL?'locked':'bad'; }
function denyPin(res,r){ const code=r==='nopin'?503:r==='locked'?429:401;
  res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify({error:r})); }
const PORT=process.env.PORT||8080, ROOT=__dirname;
const MIME={'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon','.mp3':'audio/mpeg','.ogg':'audio/ogg','.m4a':'audio/mp4','.wav':'audio/wav','.mp4':'video/mp4','.webm':'video/webm'};
function lanIp(){const n=require('os').networkInterfaces();for(const k in n)for(const x of n[k])if(x.family==='IPv4'&&!x.internal)return x.address;return 'localhost';}
function baseUrl(req){
  if(process.env.PUBLIC_URL)return process.env.PUBLIC_URL.replace(/\/?$/,'/');
  const p=req.headers['x-forwarded-proto'], h=req.headers['x-forwarded-host']||req.headers.host;
  if(p&&h)return p.split(',')[0].trim()+'://'+h.split(',')[0].trim()+'/';
  let host=req.headers.host||'';
  if(!host||/^(localhost|127\.|\[?::1)/i.test(host))host=lanIp()+':'+PORT;
  return 'http://'+host+'/';
}
let clients=[], lastState=null, stateVer=0, seqN=0, inbox=[];
const N=11;   // 全員参加型：1ラウンド11艇（6→10→11に拡張）。※shared.jsのNと必ず一致させること
// 進行状態のクラッシュ復旧：ディスクに保存し、起動時に復元
const SAVE=path.join(ROOT,'kami-state.json');
try{ const raw=fs.readFileSync(SAVE,'utf8'); if(raw&&raw.trim()){ const st=JSON.parse(raw);
  const ok = st&&st.s&&Array.isArray(st.s.joined)&&st.s.joined.length===N&&Array.isArray(st.s.results)&&st.s.results.length===N&&Array.isArray(st.s.names)&&st.s.names.length===N;
  if(ok){ lastState=st; stateVer=1;
    // 復元フェーズが進行中/結果(countdown/result/prize)なら、Idle再起動で"起きた瞬間に古い場面"を出さないようロビーへ戻す（進行中はサーバが稼働=再起動しないので実害なし）
    if(lastState.s && ['standby','countdown','result','rank','prize'].includes(lastState.s.phase)){ lastState.s.phase='lobby'; }
    console.log('前回の進行状態を復元しました'); }
  else console.log('保存状態が現行仕様(N='+N+')と不一致のため破棄して初期化します'); } }catch(e){}
// 永続化はデバウンス：投票1票ごとにディスクへ書くと高負荷時に詰まるため最大1秒に1回へ束ねる。
// 運営操作（フェーズ/リセット等）は即時保存、プロセス終了時も必ず書き切る（下部のSIGTERM/SIGINT）。
let persistT=null, persistDirty=false;
function flushPersist(){ if(!persistDirty)return; persistDirty=false; try{ fs.writeFileSync(SAVE, lastState?JSON.stringify(lastState):''); }catch(e){} }
function persist(immediate){ persistDirty=true;
  if(immediate){ if(persistT){clearTimeout(persistT);persistT=null;} flushPersist(); return; }
  if(persistT)return; persistT=setTimeout(()=>{ persistT=null; flushPersist(); }, 1000); }
// /state 応答の直列化キャッシュ：状態は版(stateVer)が変わった時だけ1回 stringify し、
// 毎リクエストは now/seq の短い前置きだけ連結して返す（毎回の全状態stringifyを排除＝ポーリング嵐でもCPUを食わない）。
let _stateBody=null, _stateBodyVer=-1;
function stateBody(){ if(_stateBodyVer!==stateVer){ _stateBody=JSON.stringify(lastState); _stateBodyVer=stateVer; } return _stateBody; }
function defaultState(v){ return {type:'state',src:'admin',s:{phase:'lobby',round:1,gameId:Date.now(),venue:v||'naruto',names:new Array(N).fill(null),joined:new Array(N).fill(false),results:new Array(N).fill(null),goSeq:0,armSeq:0}}; }
if(!lastState||!lastState.s){ lastState=defaultState(); stateVer=Math.max(stateVer,1); }
// 参加者メッセージをサーバー側で集計（運営が閉じていても取りこぼさない）
function applyParticipant(m){ const s=lastState.s; const b=m.boat;
  if(typeof b!=='number'||b<0||b>=N) return false;
  if(m.type==='join'){ if(s.phase!=='lobby') return false; s.joined[b]=true; s.names[b]=m.name||s.names[b]||('挑戦者'+String.fromCharCode(65+b)); return true; }
  if(m.type==='result'){ if(s.results[b]==null){ s.results[b]=m.st; return true; } }   // 記録だけ。結果へは運営が手動で進める（自動遷移なし）
  return false; }
// 運営の操作コマンドを適用（フェーズ/会場/スタート/次ラウンド/リセット）
const BOOT_V=Date.now().toString(36);
const FANFARE_MS=20000;   // 発走ファンファーレ(18.83秒)＋再生開始の遅れ分。カウントはこれが鳴り終わるまで始めない
function applyCmd(m){ const s=lastState.s, a=m.action;
  if(a==='venue'){ s.venue=m.value; }
  else if(a==='phase'){ s.phase=m.value; }
  else if(a==='arm'){ s.phase='standby'; s.results=new Array(N).fill(null); s.armSeq=(s.armSeq||0)+1; s.armAt=Date.now(); }   // 発走（ファンファーレ演出）。運営が「カウントスタート」を押すまで待機
  else if(a==='go'){ s.phase='countdown'; s.results=new Array(N).fill(null); s.goSeq=(s.goSeq||0)+1; s.goAt=Math.max(Date.now()+(+m.delay||2500), (s.armAt||0)+FANFARE_MS); }   // カウントスタート：大時計(よーいドン)。ファンファーレは既にstandbyで流れているので短い間(2.5秒・同期＋よーいの間)で開始
  else if(a==='next'){ s.round=(s.round||1)+1; s.results=new Array(N).fill(null); s.phase='lobby'; }   // 次ラウンド：同メンバーのままロビーへ戻し、運営が発走。別メンバーで回すなら reset（最初から）
  else if(a==='reset'){ lastState.s=defaultState(s.venue).s; }
  return true; }
function serveFile(res,file,req){
  fs.readFile(path.join(ROOT,file),(err,buf)=>{
    if(err){res.writeHead(404);res.end('not found');return;}
    const ext=path.extname(file); let out=buf;
    if(ext==='.html'){ const url=baseUrl(req);
      out=buf.toString().replace('<script src="shared.js"></script>','<script>window.APP_SSE=true;window.APP_URL='+JSON.stringify(url)+';</script>\n<script src="shared.js"></script>');
      out=out.replace(/(src|href)="(shared\.js|bgm\.js|app\.css|qrcode\.min\.js)"/g,'$1="$2?v='+BOOT_V+'"'); }   // 起動ごとの版番号を付け、デプロイ後に古いスクリプトがブラウザに残らないようにする
    // HTMLはAPP_URL注入があるため毎回最新(no-store)。JS/CSSは5分、音源は1日キャッシュ＝QR一斉スキャン時の再ダウンロード負荷とバーストを抑える。
    const cache = ext==='.html' ? 'no-store'
      : (ext==='.mp3'||ext==='.ogg'||ext==='.m4a'||ext==='.wav') ? 'public, max-age=86400'
      : (ext==='.html'||ext==='.js'||ext==='.css'||ext==='') ? 'no-cache'   // 画面とスクリプトは毎回最新を確認（古い版と新しい版が混ざって動くのを防ぐ）
      : 'public, max-age=300';
    res.writeHead(200,{'Content-Type':MIME[ext]||'text/plain','Cache-Control':cache,'Access-Control-Allow-Origin':'*'});
    res.end(out);
  });
}
function broadcast(obj){
  const data='data: '+JSON.stringify(obj)+'\n\n';
  const adminOnly=(obj.src!=='admin');   // 参加者発はadminのみ・admin発(state等)は全端末
  clients.forEach(c=>{ if(adminOnly&&!c.admin)return; try{c.res.write(data);}catch(e){} });
}
const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://localhost');
  if(req.method==='GET'&&u.pathname==='/events'){
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive','Access-Control-Allow-Origin':'*','X-Accel-Buffering':'no'});
    if(res.flushHeaders)res.flushHeaders(); res.write(':'+Array(2049).join(' ')+'\n\n'); res.write('retry: 2000\n\n');
    const c={res,admin:u.searchParams.get('role')==='admin'}; clients.push(c);
    if(lastState)res.write('data: '+JSON.stringify(lastState)+'\n\n');
    req.on('close',()=>{clients=clients.filter(x=>x!==c);}); return;
  }
  if(req.method==='POST'&&u.pathname==='/send'){
    let b=''; req.on('data',d=>{b+=d;if(b.length>1e6)req.destroy();});
    req.on('end',()=>{ let m; try{m=JSON.parse(b);}catch(e){res.writeHead(400);res.end();return;}
      if(!m||typeof m!=='object'){res.writeHead(400);res.end();return;}
      if(m.src==='admin'){   // 運営の命令はPIN必須。名乗り(src)だけでは通さない
        const r=checkPin(req); if(r!=='ok'){ denyPin(res,r); return; }
        if(m.type==='state'){ if(!m.s||typeof m.s!=='object'){res.writeHead(400);res.end();return;} lastState={type:'state',src:'admin',s:m.s}; stateVer++; persist(true); broadcast(lastState); }
        else if(m.type==='cmd'){ applyCmd(m); stateVer++; persist(true); broadcast(lastState); }
        else { res.writeHead(400); res.end(); return; } }
      else { seqN++; m._seq=seqN; inbox.push(m); if(inbox.length>400)inbox=inbox.slice(-250);
        const changed=applyParticipant(m);   // サーバーで集計
        if(changed){ stateVer++; persist(); broadcast(lastState); } else { broadcast(m); } }   // 投票はデバウンス保存（1秒に1回）
      res.writeHead(204,{'Access-Control-Allow-Origin':'*'}); res.end(); });
    return;
  }
  // 運営画面のPIN確認（ログイン時に1回）。204=OK / 401=違う / 429=ロック中 / 503=サーバにPIN未設定
  if(req.method==='POST'&&u.pathname==='/admin-auth'){ req.resume(); req.on('end',()=>{ const r=checkPin(req); if(r!=='ok'){ denyPin(res,r); return; } res.writeHead(204,{'Cache-Control':'no-store'}); res.end(); }); return; }
  // 時刻同期専用（超軽量・低ジッタ）：クライアントのNTP風オフセット計算に使う
  if(req.method==='GET'&&u.pathname==='/time'){
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
    res.end(JSON.stringify({now:Date.now()})); return;
  }
  // 短ポーリング（プロキシ/トンネルでも確実に届く）
  if(req.method==='GET'&&u.pathname==='/state'){
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
    res.end('{"v":'+stateVer+',"seq":'+seqN+',"now":'+Date.now()+',"state":'+stateBody()+'}'); return;   // 状態は版キャッシュ・前置きだけ都度連結
  }
  if(req.method==='GET'&&u.pathname==='/inbox'){
    const since=+(u.searchParams.get('since')||0);
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Access-Control-Allow-Origin':'*'});
    res.end(JSON.stringify({seq:seqN, now:Date.now(), msgs:inbox.filter(x=>x._seq>since)})); return;
  }
  if(req.method==='OPTIONS'){res.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type'});res.end();return;}
  let p=u.pathname;
  if(p==='/')p='/index.html';
  if(p==='/admin')p='/admin.html';
  if(p==='/screen')p='/projector.html';
  if(p==='/player')p='/player.html';
  if(p==='/guide')p='/当日運営手順書.html';
  if(p==='/wall')p='/wall.html';
  if(p==='/healthz'){res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.end('ok v2-load clients='+clients.length+' pin='+(PIN_HASH?'set':'unset'));return;}
  const allow=['/index.html','/admin.html','/projector.html','/player.html','/当日運営手順書.html','/wall.html','/shared.js','/app.css','/qrcode.min.js','/bgm.js'];
  if(allow.includes(p)){serveFile(res,p.slice(1),req);return;}
  if(/^\/bgm\/[a-z]+\/[a-z0-9_]+\.(mp3|ogg|m4a|wav)$/i.test(p)){ serveFile(res,p.slice(1),req); return; }  // BGM音源
  if(/^\/img\/[a-z0-9_-]+\.(svg|png|jpg|jpeg|webp)$/i.test(p)){ serveFile(res,p.slice(1),req); return; }  // 会場キャラ等の画像
  if(/^\/vid\/[a-z0-9_-]+\.(mp4|webm)$/i.test(p)){ serveFile(res,p.slice(1),req); return; }  // 結果演出の背景動画
  res.writeHead(404); res.end('not found');
});
server.listen(PORT,()=>{
  const ip=lanIp();
  console.log('神センス0.15 リアルタイムサーバ 起動  PORT='+PORT);
  console.log('  役割選択 : http://localhost:'+PORT+'/');
  console.log('  投影     : http://localhost:'+PORT+'/screen');
  console.log('  運営     : http://localhost:'+PORT+'/admin');
  console.log('  挑戦者   : http://localhost:'+PORT+'/player');
  console.log('  会場LAN  : http://'+ip+':'+PORT+'/');
  console.log(PIN_HASH?'  運営PIN  : 設定済み':'  ⚠ 運営PIN(ADMIN_PIN)が未設定です。運営の操作はすべて拒否されます');
});
setInterval(()=>{const p='data: '+JSON.stringify({type:'ping',src:'admin'})+'\n\n';clients.forEach(c=>{try{c.res.write(p);}catch(e){}});},3000);
// 終了シグナルでデバウンス保留中の投票を書き切ってから落ちる（進行状態を取りこぼさない）
['SIGTERM','SIGINT'].forEach(sig=>process.on(sig,()=>{ try{ flushPersist(); }catch(e){} process.exit(0); }));
