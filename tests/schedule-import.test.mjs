import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTime,parseRange, makeCustomCode,customShift,parseScheduleGrid,headerDates,matchPerson,matchBranch,groupEntries,validDate } from '../public/schedule-core.js';
import { shiftOf, autoOut, stillOpenFromYesterday, today, addDays } from '../functions/_lib.js';
import { calc } from '../functions/_payroll.js';
import { applyCmds, checkSwap } from '../functions/_swap.js';
import { parseSheetLink,parseA1,csvGrid,readGoogleSheet } from '../functions/api/admin/schedule-sheets.js';
import { onRequestGet,onRequestPost,COMMIT_SCRIPT } from '../functions/api/admin/schedule-import.js';

const shifts={M:{start:'08:00',end:'16:00'},Md:{start:'12:00',end:'20:00'},E:{start:'14:00',end:'22:00'},'Shift 1':{start:'09:00',end:'17:00'},'Shift 3':{start:'14:00',end:'22:00'},Night:{start:'22:00',end:'06:00'},Short:{start:'09:00',end:'12:00'}};
const people=[{id:'alex-tan',name:'Alex Tan',login:'Alex',locations:['north','south']},{id:'ria',name:'Ria Smith',login:'Ria',locations:[]},{id:'sam',name:'Sam Jones',login:'',locations:['north']}];
const branches=[{id:'north',name:'North'},{id:'south',name:'South'}];
const grid=[
 ['North','Senin 21/12','Selasa 22/12','Rabu 23/12'],
 ['09.00 - 17.00','Alex (09.00 - 15.00)','Ria',''],
 ['12.00 - 16.00','','','Sam (12.00 - 16.00)'],
 ['16.00 - 22.00','','','Sam (16.00 - 22.00)'],
 [],
 ['South','Senin 21/12','Selasa 22/12','Rabu 23/12'],
 ['10.00 - 18.00','','Alex (10.00 - 14.00)','Ria'],
];
test('time snapshots preserve exact minutes and do not depend on Setup',()=>{
  const code=makeCustomCode([{start:'09:30',end:'15:45'}]);
  assert.equal(code,'@time:09:30-15:45');assert.equal(shiftOf(shifts,code).hours,6.25);
  assert.deepEqual(shiftOf({},code),shiftOf({...shifts,M:{start:'07:00',end:'18:00'}},code));
  assert.equal(shiftOf(null,code).start,'09:30');
  assert.equal(shiftOf(shifts,'M').hours,8);
  assert.equal(shiftOf(shifts,'Shift 3').start,'14:00');
  assert.equal(shiftOf(shifts,'OFF'),null);
  assert.equal(shiftOf(shifts,'M+Night').hours,16);
  assert.equal(shiftOf(shifts,'M+Night').start,'22:00');
});
test('custom segments sum paid hours excluding breaks, support overnight and reject unsafe input',()=>{
  let c=makeCustomCode([{start:'16:00',end:'22:00'},{start:'12:00',end:'14:00'}]);
  assert.equal(c,'@time:12:00-14:00+16:00-22:00');assert.equal(shiftOf(shifts,c).hours,8);
  assert.equal(shiftOf(shifts,c).start,'12:00');assert.equal(shiftOf(shifts,c).end,'22:00');
  assert.equal(shiftOf(shifts,c).double,true);
  assert.equal(shiftOf(shifts,'@time:22:00-06:00').hours,8);
  assert.equal(customShift('@time:09:00-17:00+16:00-22:00'),null);
  assert.equal(customShift('@time:09:00-09:00'),null);
  assert.equal(customShift('@time:09:00-25:00'),null);
  assert.equal(customShift('@time:09:00-17:60'),null);
  assert.equal(customShift('@time:09:00-17:00+09:00-17:00'),null);
  assert.equal(customShift('@time:01:00-03:00+23:00-02:00'),null);
  assert.equal(normalizeTime('9.05'),'09:05');assert.equal(parseRange('12.00 - 20.00').end,'20:00');
});
test('parse stacked branch grid, custom overrides, date and midnight-year rollover',()=>{
  const p=parseScheduleGrid(grid,2026);assert.equal(p.headers,2);assert.equal(p.items.length,6);assert.deepEqual(p.issues,[]);
  assert.equal(p.items[0].start,'09:00');assert.equal(p.items[0].end,'15:00');
  const mapped=p.items.map(x=>({...x,id:matchPerson(x.name,people).id,office:matchBranch(x.branch,branches)}));
  const grouped=groupEntries(mapped);assert.deepEqual(grouped.errors,[]);assert.equal(grouped.entries.length,5);
  assert.equal(grouped.entries.find(e=>e.id==='sam').code,'@time:12:00-16:00+16:00-22:00');
  assert.equal(groupEntries(mapped,{fillOff:true,dates:p.dates}).entries.length,9);
  assert.equal(headerDates(['Kamis 31/12','Jumat 01/01'],2026)[1].date,'2027-01-01');
  assert.ok(headerDates(['Senin 21/12'],2025)[0].issue);assert.equal(validDate('2026-02-30'),false);
  assert.equal(matchPerson('Sam',[{id:'sam-jones',name:'Sam Jones',login:''}]).suggested,true);
  assert.equal(matchPerson('Alex',[...people,{id:'other',name:'Alex',login:'Other'}]).id,'');
  assert.equal(matchBranch('Unknown',branches),'');
});
test('damaged OCR is reviewable, not silently assigned default hours',()=>{
  const p=parseScheduleGrid([['North','Senin 21/12','Selasa 22/12'],['09:00-17:00','Alex (09.00 - 15.00!','Ria (broken)']],2026);
  assert.equal(p.items[0].end,'15:00');assert.ok(p.items[0].issue);
  assert.equal(p.items[1].end,'');assert.ok(p.items[1].issue);
  const g=groupEntries(p.items.map(x=>({...x,id:'alex-tan',office:'north'})));assert.ok(g.errors.length);
});
function payroll(code, type='hourly', settings={}, configured=shifts) {
  return calc({name:'Test',pay:{type,rate:10000}},'2026-12',['2026-12-21'],configured,settings,[code,JSON.stringify({in:'09:00',out:'22:00',status:'ok',late:0}),null,null,null],'2026-12-22');
}
test('named-shift payroll matches same-hours snapshots, caps, daily/monthly and late policy unchanged',()=>{
  for(const type of ['hourly','daily','monthly'])assert.deepEqual(payroll('Shift 1',type),payroll('@time:09:00-17:00',type));
  const custom='@time:12:00-16:00+16:00-22:00';
  assert.equal(payroll(custom).aHrs,9);assert.equal(payroll(custom).gross,90000);
  assert.equal(payroll(custom,'hourly',{maxHours:12}).gross,100000);
  assert.equal(payroll('@time:09:30-15:45').gross,62500);
  assert.deepEqual(payroll(custom),payroll(custom,'hourly',{},{}));
  assert.equal(payroll('M').gross,80000);
});
test('clock-out and overnight behavior use custom hours; swap moves the literal snapshot',()=>{
  let rec={in:'12:00',code:'@time:12:00-16:00+16:00-22:00',fl:[]};
  assert.equal(autoOut(rec,'2026-12-21',shifts,'2026-12-22',61).out,'22:00');
  assert.equal(stillOpenFromYesterday({in:'22:00',code:'@time:22:00-06:00'},shifts,300),true);
  assert.equal(stillOpenFromYesterday({in:'22:00',code:'@time:22:00-06:00'},shifts,600),false);
  const cmds=applyCmds({kind:'give',dA:'2026-12-25',a:'alex',b:'sam',cA:rec.code});
  assert.equal(cmds[1][2],rec.code);
});
test('Sheets link and range validation reject arbitrary hosts, giant ranges and published-ID syntax',()=>{
  const link='https://docs.google.com/spreadsheets/d/abcDEF0123456789/edit#gid=17';
  assert.deepEqual(parseSheetLink(link),{id:'abcDEF0123456789',gid:'17'});
  assert.equal(parseA1('B2:J9').c2,9);assert.throws(()=>parseA1('A1:Z10000'));
  assert.throws(()=>parseSheetLink('https://evil.example/spreadsheets/d/abcDEF0123456789/edit'));
  assert.throws(()=>parseSheetLink('https://docs.google.com/spreadsheets/d/e/abcDEF0123456789/pubhtml'));
  assert.deepEqual(csvGrid('North,"Mon, 21/12"\r\n"Alex ""A""",x\r\n'),[['North','Mon, 21/12'],['Alex "A"','x']]);
});
test('public Sheets read uses fixed Google URL, selected tab and range; no hidden write',async()=>{
  const old=globalThis.fetch;
  globalThis.fetch=async(url,opts)=>{
    const u=new URL(url);assert.equal(u.hostname,'docs.google.com');assert.equal(u.searchParams.get('gid'),'17');assert.equal(u.searchParams.get('format'),'csv');assert.equal(opts.method,undefined);
    return new Response('North,Senin 21/12,Selasa 22/12\n09.00 - 17.00,Alex,Ria',{headers:{'content-type':'text/csv'}});
  };
  try{
    const result=await readGoogleSheet({},'https://docs.google.com/spreadsheets/d/abcDEF0123456789/edit#gid=17','A1:C2');
    assert.equal(result.grid[1][1],'Alex');
    await assert.rejects(readGoogleSheet({GOOGLE_SHEETS_ALLOWED_IDS:'other'},'https://docs.google.com/spreadsheets/d/abcDEF0123456789/edit#gid=17','A1:C2'));
  }finally{globalThis.fetch=old;}
});
test('private Sheets read-only OAuth signs a JWT, selects the linked tab and fetches formatted values',async()=>{
  const key=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
  const pem='-----BEGIN PRIVATE KEY-----\n'+Buffer.from(await crypto.subtle.exportKey('pkcs8',key.privateKey)).toString('base64')+'\n-----END PRIVATE KEY-----';
  const old=globalThis.fetch, requests=[];
  globalThis.fetch=async(url,opts)=>{
    const u=new URL(url);requests.push(u);
    if(u.hostname==='oauth2.googleapis.com'){
      const parts=opts.body.get('assertion').split('.');
      const payload=JSON.parse(Buffer.from(parts[1],'base64url'));
      assert.equal(payload.scope,'https://www.googleapis.com/auth/spreadsheets.readonly');
      assert.equal(payload.iss,'schedule@example.iam.gserviceaccount.com');
      assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key.publicKey,Buffer.from(parts[2],'base64url'),new TextEncoder().encode(parts.slice(0,2).join('.'))));
      return Response.json({access_token:'mock-token'});
    }
    assert.equal(u.hostname,'sheets.googleapis.com');assert.equal(opts.headers.Authorization,'Bearer mock-token');
    if(u.pathname.includes('/values/')) {
      assert.ok(decodeURIComponent(u.pathname).endsWith("/'Week 2'!A1:C2"));assert.equal(u.searchParams.get('valueRenderOption'),'FORMATTED_VALUE');
      return Response.json({values:[['North','Senin 21/12','Selasa 22/12'],['09.00 - 17.00','Alex','Ria']]});
    }
    return Response.json({sheets:[{properties:{sheetId:1,title:'Week 1',index:0}},{properties:{sheetId:17,title:'Week 2',index:1}}]});
  };
  try{
    const env={GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'schedule@example.iam.gserviceaccount.com',private_key:pem}),GOOGLE_SHEETS_ALLOWED_IDS:'abcDEF0123456789'};
    const result=await readGoogleSheet(env,'https://docs.google.com/spreadsheets/d/abcDEF0123456789/edit#gid=17','A1:C2');
    assert.equal(result.grid[1][1],'Alex');assert.equal(requests.length,3);
  }finally{globalThis.fetch=old;}
});

// Fake the existing REST pipeline (no production credentials). The commit mock emulates Redis
// compare-and-set; the full Lua is also shipped so it can be tested against an isolated Redis.
test('admin preview/commit protects profiles, rules, existing schedules, attendance, leave and stale previews',async()=>{
  const token='a'.repeat(64),d=addDays(today(),2),past=addDays(today(),-2),env={UPSTASH_REDIS_REST_URL:'https://redis.example',UPSTASH_REDIS_REST_TOKEN:'mock'};
  const emp=JSON.stringify({name:'Alex Tan',login:'Alex',pinH:'not-a-real-hash',loc:['north','south'],pay:{type:'hourly',rate:10000}});
  const k='sched:'+d+':alex-tan', store=new Map([
    ['asess:'+token,JSON.stringify({u:'admin',name:'Test manager',role:'manager'})],['emp:alex-tan',emp],['shifts',JSON.stringify(shifts)],['offices',JSON.stringify(branches)],['paysettings',JSON.stringify({maxHours:9})],
    [k,'M']
  ]),calls=[];
  const old=globalThis.fetch;
  globalThis.fetch=async(url,opts)=>{
    const cmds=JSON.parse(opts.body);calls.push(...cmds);
    return Response.json(cmds.map(([op,...args])=>{
      let result;
      if(op==='GET')result=store.get(args[0])??null;
      else if(op==='MGET')result=args.map(k=>store.get(k)??null);
      else if(op==='EXISTS')result=store.has(args[0])?1:0;
      else if(op==='SMEMBERS')result=['alex-tan'];
      else if(op==='EXPIRE')result=1;
      else if(op==='EVAL'){
        assert.equal(args[0],COMMIT_SCRIPT);
        const rows=JSON.parse(args[2+args[1]]);let changes=0;
        for(const e of rows){
          const key='sched:'+e.date+':'+e.id;
          if((store.get(key)??null)!==e.expected||store.has('att:'+e.date+':'+e.id)||store.has('leave:'+e.date+':'+e.id))return {result:[0,'stale']};
        }
        for(const e of rows){const key='sched:'+e.date+':'+e.id;if(store.get(key)!==e.code){store.set(key,e.code);changes++;}}
        result=[1,changes];
      }else throw Error('Unexpected command '+op);
      return {result};
    }));
  };
  const req=(body,withAuth=true)=>new Request('https://example.test/api/admin/schedule-import',{method:body?'POST':'GET',headers:withAuth?{'x-admin':token}:{},...(body?{body:JSON.stringify(body)}:{})});
  const get=async()=>onRequestGet({request:req(),env});
  const post=async body=>onRequestPost({request:req(body),env});
  const e={id:'alex-tan',date:d,code:'@time:09:00-15:00',branches:['north']};
  try{
    const directory=await (await get()).json();assert.equal(directory.people[0].login,'Alex');assert.ok(!JSON.stringify(directory.people).includes('pinH'));assert.ok(!JSON.stringify(directory.people).includes('pay'));
    assert.equal((await onRequestGet({request:req(null,false),env})).status,401);
    const p=await (await post({action:'preview',entries:[e]})).json();assert.equal(p.rows[0].status,'replace');assert.equal(store.get(k),'M');
    assert.equal((await post({action:'commit',entries:[{...e,expected:'M'}]})).status,400);
    assert.equal((await post({action:'commit',entries:[{...e,expected:'E',replace:true}]})).status,409);
    store.set('att:'+d+':alex-tan','{}');assert.equal((await post({action:'commit',entries:[{...e,expected:'M',replace:true}]})).status,409);store.delete('att:'+d+':alex-tan');
    store.set('leave:'+d+':alex-tan','1');assert.equal((await post({action:'commit',entries:[{...e,expected:'M',replace:true}]})).status,409);store.delete('leave:'+d+':alex-tan');
    assert.equal((await post({action:'commit',entries:[{...e,date:past,expected:null,replace:true}]})).status,400);
    assert.equal((await post({action:'preview',entries:[e,e]})).status,400);
    assert.equal((await post({action:'preview',entries:[{...e,code:'@time:09:00-12:00+11:00-13:00'}]})).status,400);
    const c=await post({action:'commit',source:'screenshot',entries:[{...e,expected:'M',replace:true}]});assert.equal(c.status,200);assert.equal(store.get(k),e.code);
    assert.equal(store.get('emp:alex-tan'),emp);assert.equal(store.get('shifts'),JSON.stringify(shifts));assert.equal(store.get('paysettings'),JSON.stringify({maxHours:9}));
    const again=await (await post({action:'preview',entries:[e]})).json();assert.equal(again.rows[0].status,'unchanged');
    assert.equal((await post({action:'commit',entries:[{...e,expected:e.code}]})).status,200);
    assert.ok(calls.every(c=>!['SET','DEL'].includes(c[0])));
  }finally{globalThis.fetch=old;}
});
