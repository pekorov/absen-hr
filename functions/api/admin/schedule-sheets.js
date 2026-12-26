import { json, gate } from '../../_lib.js';

const MAX_BYTES=1500000;
const MAX_ROWS=200, MAX_COLS=60;
const colIndex=s=>[...s.toUpperCase()].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
export function parseSheetLink(link) {
  let u;try{u=new URL(String(link));}catch{throw Error('Paste a Google Sheets spreadsheet URL.');}
  const m=u.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]{15,150})(?:\/|$)/);
  if(u.protocol!=='https:'||u.hostname!=='docs.google.com'||u.port||u.username||u.password||!m||m[1]==='e')throw Error('Use a normal https://docs.google.com/spreadsheets/d/... link.');
  const h=new URLSearchParams(u.hash.slice(1)), gid=h.get('gid')??u.searchParams.get('gid');
  if(gid!==null&&!/^\d{1,15}$/.test(gid))throw Error('Invalid sheet tab ID.');
  return {id:m[1],gid};
}
export function parseA1(range) {
  const m=String(range||'A1:AZ100').trim().toUpperCase().match(/^([A-Z]{1,3})([1-9]\d{0,4}):([A-Z]{1,3})([1-9]\d{0,4})$/);
  if(!m)throw Error('Use a cell range like A1:Z50 (without a tab name).');
  const c1=colIndex(m[1])-1,c2=colIndex(m[3])-1,r1=+m[2]-1,r2=+m[4]-1;
  if(c2<c1||r2<r1||c2-c1+1>MAX_COLS||r2-r1+1>MAX_ROWS)throw Error('Select a range of at most 200 rows and 60 columns.');
  return {a1:m[0],c1,c2,r1,r2};
}
function csvGrid(text) {
  const rows=[];let row=[],field='',quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){if(c==='"'){if(text[i+1]==='"'){field+='"';i++;}else quoted=false;}else field+=c;}
    else if(c==='"'&&!field)quoted=true;
    else if(c===','){row.push(field);field='';}
    else if(c==='\n'||c==='\r'){if(c==='\r'&&text[i+1]==='\n')i++;row.push(field);rows.push(row);row=[];field='';}
    else field+=c;
  }
  if(quoted)throw Error('Google returned invalid CSV.');
  if(row.length||field){row.push(field);rows.push(row);}
  return rows;
}
export { csvGrid };
const b64=s=>btoa(String.fromCharCode(...new Uint8Array(s))).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
const utf8=s=>new TextEncoder().encode(s);
async function boundedText(res) {
  if(!res.ok)throw Error('Google Sheets could not be read. Check the link, sharing and selected range.');
  if(Number(res.headers.get('content-length'))>MAX_BYTES)throw Error('Sheet is too large; select a smaller range or dedicated tab.');
  if(!res.body)throw Error('Google returned no sheet data.');
  const rd=res.body.getReader(),decoder=new TextDecoder();let total=0,text='';
  try{while(true){const {done,value}=await rd.read();if(done)break;total+=value.length;if(total>MAX_BYTES)throw Error('Sheet is too large; select a smaller range or dedicated tab.');text+=decoder.decode(value,{stream:true});}text+=decoder.decode();}finally{await rd.cancel().catch(()=>{});}
  return text;
}
async function googleJson(url, headers={}) {
  const res=await fetch(url,{headers,signal:AbortSignal.timeout(20000),redirect:'error'});
  return JSON.parse(await boundedText(res));
}
// Workers-compatible OAuth service account flow. Private keys remain in the server secret,
// Google Sheets read-only scope, no domain delegation, no caller-controlled authentication URLs.
export async function serviceToken(secret) {
  let a;try{a=JSON.parse(secret);}catch{throw Error('Google Sheets service account is not configured correctly.');}
  if(!a.client_email||typeof a.private_key!=='string')throw Error('Google Sheets service account is not configured correctly.');
  const now=Math.floor(Date.now()/1000),endpoint='https://oauth2.googleapis.com/token';
  const jwt=b64(utf8(JSON.stringify({alg:'RS256',typ:'JWT'})))+'.'+b64(utf8(JSON.stringify({iss:a.client_email,scope:'https://www.googleapis.com/auth/spreadsheets.readonly',aud:endpoint,iat:now,exp:now+3600})));
  const pem=a.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s+/g,'');
  let key;try{key=await crypto.subtle.importKey('pkcs8',Uint8Array.from(atob(pem),c=>c.charCodeAt(0)),{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);}catch{throw Error('Google Sheets service account key is invalid.');}
  const assertion=jwt+'.'+b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,utf8(jwt)));
  const res=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}),redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!res.ok)throw Error('Google service account authentication failed. Check its Cloudflare secret.');
  const data=JSON.parse(await boundedText(res));if(!data.access_token)throw Error('Google service account authentication failed.');
  return data.access_token;
}
export async function readGoogleSheet(env,link,rangeValue) {
  const {id,gid}=parseSheetLink(link),range=parseA1(rangeValue);
  const whitelist=String(env.GOOGLE_SHEETS_ALLOWED_IDS||'').split(/[\s,]+/).filter(Boolean);
  if(whitelist.length&&!whitelist.includes(id))throw Error('This spreadsheet is not on the configured Google Sheets allowlist.');
  let grid;
  if(env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON) {
    if(!whitelist.length)throw Error('Private Google Sheets import needs the owner to configure GOOGLE_SHEETS_ALLOWED_IDS.');
    const token=await serviceToken(env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON), headers={Authorization:'Bearer '+token};
    const base='https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id);
    const meta=await googleJson(base+'?fields=sheets(properties(sheetId,title,index))',headers);
    const sheets=(meta.sheets||[]).map(x=>x.properties).sort((a,b)=>a.index-b.index),sheet=gid===null?sheets[0]:sheets.find(s=>String(s.sheetId)===gid);
    if(!sheet)throw Error('The selected sheet tab does not exist.');
    const a1="'"+sheet.title.replace(/'/g,"''")+"'!"+range.a1;
    const data=await googleJson(base+'/values/'+encodeURIComponent(a1)+'?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE',headers);
    grid=data.values||[];
  }else{
    // Public/already-shared sheets only. Do not promote a private employee schedule to public.
    const u=new URL('https://docs.google.com/spreadsheets/d/'+id+'/export');
    u.searchParams.set('format','csv');if(gid!==null)u.searchParams.set('gid',gid);
    const res=await fetch(u,{redirect:'follow',signal:AbortSignal.timeout(20000)});
    const type=res.headers.get('content-type')||'';
    if(!res.ok||!/(?:csv|text\/plain|octet-stream)/i.test(type))throw Error('Could not read this sheet anonymously. For a private sheet, ask the owner to configure the read-only Google service account (do not make staff schedules public).');
    grid=csvGrid((await boundedText(res)).replace(/^\uFEFF/,'')).slice(range.r1,range.r2+1).map(r=>r.slice(range.c1,range.c2+1));
  }
  return {grid:grid.slice(0,MAX_ROWS).map(r=>r.slice(0,MAX_COLS).map(v=>String(v??'').slice(0,500)))};
}
export async function onRequestPost({request,env}) {
  const adm=await gate(request,env,'ops');if(adm instanceof Response)return adm;
  try{
    const b=await request.json();
    return json(await readGoogleSheet(env,b.link,b.range));
  }catch(e){
    // Never echo upstream error bodies, keys or access tokens.
    const message=e instanceof SyntaxError?'Google returned an unexpected response.':e.name==='TimeoutError'?'Google Sheets timed out. Try again.':e.message||'Google Sheets import failed.';
    return json({error:message},400);
  }
}
