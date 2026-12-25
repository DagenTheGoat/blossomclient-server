// BlossomClient content server. Start: set ADMIN_KEY (16+ characters), then npm run server
const http=require('http'),fs=require('fs'),crypto=require('crypto');
const KEY=process.env.ADMIN_KEY||'',hash=s=>crypto.createHash('sha256').update(s).digest();
if(KEY.length<16){console.error('Set ADMIN_KEY to at least 16 characters.');process.exit(1)}
// With DATABASE_URL (Postgres) data survives restarts; without it, local files are used.
let db={news:[],store:[]},users={},pool=null;
async function load(){
  if(!process.env.DATABASE_URL){
    try{db=JSON.parse(fs.readFileSync('content.json'))}catch{}
    try{users=JSON.parse(fs.readFileSync('users.json'))}catch{}
    return;
  }
  pool=new (require('pg').Pool)({connectionString:process.env.DATABASE_URL});
  await pool.query('CREATE TABLE IF NOT EXISTS blossom (k text PRIMARY KEY, v jsonb NOT NULL)');
  for(const {k,v} of (await pool.query('SELECT k,v FROM blossom')).rows){if(k==='content')db=v;if(k==='users')users=v}
}
let queue=Promise.resolve();
function save(k,v){
  const text=JSON.stringify(v);
  if(!pool)return fs.writeFileSync(k+'.json',text);
  queue=queue.then(()=>pool.query('INSERT INTO blossom VALUES($1,$2) ON CONFLICT (k) DO UPDATE SET v=$2',[k,text])).catch(e=>console.error('Save failed',e.message));
}
const fails=new Map();
const pending=new Map(),sessions=new Map(),rand=()=>crypto.randomBytes(20).toString('hex');
function social(req,res,end){
  let raw='';req.on('data',d=>{raw+=d;if(raw.length>2000)req.destroy()});
  req.on('end',async()=>{try{
    const b=JSON.parse(raw||'{}'),ok=o=>end(200,JSON.stringify(o));
    if(req.url==='/auth/start'){const id=rand();pending.set(id,Date.now()+60000);for(const[k,t]of pending)if(t<Date.now())pending.delete(k);return ok({serverId:id})}
    if(req.url==='/auth/finish'){
      if(!(pending.get(b.serverId)>Date.now()))return end(401,'Sign in again.');pending.delete(b.serverId);
      const r=await fetch(`https://sessionserver.mojang.com/session/minecraft/hasJoined?username=${encodeURIComponent(b.name)}&serverId=${b.serverId}`);
      if(r.status!==200)return end(401,'Could not verify your Minecraft account.');
      const p=await r.json();users[p.id]={friends:[],incoming:[],...users[p.id],name:p.name};
      const token=rand();sessions.set(token,p.id);save('users',users);return ok({token});
    }
    const id=sessions.get((req.headers.authorization||'').slice(7)),me=users[id];if(!me)return end(401,'Sign in again.');
    me.seen=Date.now();
    if(req.url==='/friends/change'){
      const other=Object.keys(users).find(k=>users[k].name.toLowerCase()===String(b.name).toLowerCase()),o=users[other];
      if(!o||other===id)return end(400,'That player has not used BlossomClient yet.');
      const drop=(u,x)=>{u.friends=u.friends.filter(i=>i!==x);u.incoming=u.incoming.filter(i=>i!==x)};
      if(b.action==='remove'){drop(me,other);drop(o,id)}
      else if(me.incoming.includes(other)){drop(me,other);me.friends.push(other);o.friends.push(id)}
      else if(!me.friends.includes(other)&&!o.incoming.includes(id))o.incoming.push(id);
      save('users',users);return ok({});
    }
    ok({friends:me.friends.map(k=>({name:users[k].name,online:Date.now()-users[k].seen<70000})),incoming:me.incoming.map(k=>users[k].name),
      outgoing:Object.values(users).filter(u=>u.incoming.includes(id)).map(u=>u.name)});
  }catch{end(400,'Bad request')}});
}
load().then(()=>http.createServer((req,res)=>{
  const end=(c,t)=>{res.statusCode=c;res.end(t)};
  if(req.method==='POST'&&/^\/(auth|friends)/.test(req.url))return social(req,res,end);
  if(req.method==='GET'&&req.url==='/content')return end(200,JSON.stringify(db));
  if(req.method!=='POST'||req.url!=='/admin')return end(404,'Not found');
  const ip=req.socket.remoteAddress,f=fails.get(ip)||{n:0,until:0};
  if(f.until>Date.now())return end(429,'Locked out. Try again later.');
  if(!crypto.timingSafeEqual(hash(req.headers.authorization||''),hash('Bearer '+KEY))){
    if(++f.n>=5){f.n=0;f.until=Date.now()+15*60000}fails.set(ip,f);
    fs.appendFileSync('audit.log',`${new Date().toISOString()} FAILED ${ip}\n`);return end(401,'Wrong admin key.');
  }
  let body='';req.on('data',d=>{body+=d;if(body.length>10000)req.destroy()});
  req.on('end',()=>{try{
    const {type,title,text}=JSON.parse(body);
    if(!['news','store'].includes(type)||!title)return end(400,'A title is required.');
    db[type].unshift({title:String(title),text:String(text||'')});save('content',db);
    fs.appendFileSync('audit.log',`${new Date().toISOString()} PUBLISH ${type} ${JSON.stringify(title)} ${ip}\n`);end(200,'ok');
  }catch{end(400,'Bad request')}});
}).listen(process.env.PORT||8787,()=>console.log('Content server running.'))).catch(e=>{console.error('Database error:',e.message);process.exit(1)});
