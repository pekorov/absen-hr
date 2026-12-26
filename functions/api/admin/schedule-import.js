import { json, rp, r1, jget, getOffices, locsOf, gate, today, shiftOf } from '../../_lib.js';
import { customShift, validDate, readableCode } from '../../../public/schedule-core.js';

const MAX=500;
async function directory(env) {
  const [ids,offices,shifts,paysettings]=await Promise.all([r1(env,'SMEMBERS','emps'),getOffices(env),jget(env,'shifts'),jget(env,'paysettings')]);
  const values=ids.length?await rp(env,ids.map(id=>['GET','emp:'+id])):[];
  return {
    people:ids.flatMap((id,i)=>{ const p=JSON.parse(values[i]||'null'); return p&&!p.archived?[{id,name:p.name||id,login:p.login||'',locations:locsOf(p.loc)}]:[]; }).sort((a,b)=>a.name.localeCompare(b.name)),
    branches:offices.map(({id,name})=>({id,name})),
    shifts:shifts||{}, today:today(), maxHours:paysettings?.maxHours>0?paysettings.maxHours:9
  };
}
export async function onRequestGet({request,env}) {
  const adm=await gate(request,env,'ops'); if(adm instanceof Response)return adm;
  return json(await directory(env));
}
function validate(entries,dir) {
  if(!Array.isArray(entries)||!entries.length||entries.length>MAX)throw Error('Choose 1–500 employee-days per import.');
  const seen=new Set(), people=new Map(dir.people.map(p=>[p.id,p])), branches=new Set(dir.branches.map(b=>b.id));
  return entries.map(e=>{
    if(!e||typeof e!=='object'||typeof e.id!=='string'||!validDate(e.date)||!people.has(e.id))throw Error('Invalid date or inactive employee.');
    const key=e.date+'|'+e.id;
    if(seen.has(key))throw Error('Duplicate employee-day in import.'); seen.add(key);
    const p=people.get(e.id), off=e.code==='OFF', sh=off?null:customShift(e.code);
    if(!off&&(!sh||sh.code!==e.code||Object.hasOwn(dir.shifts,e.code)))throw Error('Invalid custom hours or a reserved code conflicts with Setup.');
    if(!Array.isArray(e.branches)||e.branches.length>8||e.branches.some(b=>typeof b!=='string'||!branches.has(b))||(!off&&!e.branches.length))throw Error('Select a configured branch for every shift.');
    if(!off&&p.locations.length&&e.branches.some(b=>!p.locations.includes(b)))throw Error(p.name+' is not allowed at one of the selected branches. Check Setup or change the branch.');
    return {id:e.id,date:e.date,code:e.code,branches:[...new Set(e.branches)],name:p.name,hours:sh?.hours||0,
      expected:e.expected,replace:e.replace===true};
  });
}
async function preview(env,entries,dir) {
  const vals=await r1(env,'MGET',...entries.flatMap(e=>['sched:'+e.date+':'+e.id,'att:'+e.date+':'+e.id,'leave:'+e.date+':'+e.id]));
  if(!Array.isArray(vals)||vals.length!==entries.length*3)throw Error('Could not read existing schedules.');
  return entries.map((e,i)=>{
    const previous=vals[3*i]??null, attended=vals[3*i+1]!==null, leave=vals[3*i+2]!==null;
    const status=previous===e.code?'unchanged':attended||leave?'protected':previous===null?'new':'replace';
    const oldShift=shiftOf(dir.shifts,previous), proposed=customShift(e.code);
    const matches=proposed&&!proposed.double?Object.entries(dir.shifts).filter(([,s])=>s.start===proposed.start&&s.end===proposed.end).map(([k])=>k):[];
    return {id:e.id,date:e.date,name:e.name,code:e.code,branches:e.branches,hours:e.hours,previous,previousLabel:oldShift?readableCode(previous)+' ('+oldShift.start+'–'+oldShift.end+')':readableCode(previous)||'—',status,past:e.date<dir.today,attended,leave,matches,overCap:e.hours>dir.maxHours};
  });
}
// All checks and the schedule writes are one Redis Lua operation. No employee, attendance,
// leave, pay settings or shift definition keys are modified. Compare the preview again at commit.
export const COMMIT_SCRIPT=`
local rows=cjson.decode(ARGV[1])
local shiftsRaw=redis.call('GET',KEYS[1])
local shifts=shiftsRaw and cjson.decode(shiftsRaw) or {}
local officesRaw=redis.call('GET',KEYS[2])
local offices=officesRaw and cjson.decode(officesRaw) or {}
if type(shifts)~='table' then shifts={} end
if type(offices)~='table' then offices={} end
local allowed={}
for _,o in ipairs(offices) do allowed[o.id]=true end
if next(allowed)==nil and redis.call('EXISTS',KEYS[3])==1 then allowed['main']=true end
for i,r in ipairs(rows) do
  local offset=5+(i-1)*4
  local key=KEYS[offset+1]
  local old=redis.call('GET',key)
  local expected=r.expected
  if expected==cjson.null then expected=false end
  if old~=expected then return {0,'Schedule changed after preview: '..r.name..' '..r.date} end
  if redis.call('SISMEMBER',KEYS[4],r.id)==0 then return {0,'Employee is no longer active: '..r.name} end
  local empRaw=redis.call('GET',KEYS[offset+2])
  if not empRaw then return {0,'Employee no longer exists: '..r.name} end
  local emp=cjson.decode(empRaw)
  if emp.archived==true then return {0,'Employee is archived: '..r.name} end
  if r.code~='OFF' then
    if shifts[r.code] then return {0,'A Setup code now conflicts with the daily shift.'} end
    for _,b in ipairs(r.branches) do
      if not allowed[b] then return {0,'A branch changed after preview.'} end
      local loc=emp.loc
      if type(loc)=='string' and loc~='' and loc~=b then return {0,'Employee location changed after preview.'} end
      if type(loc)=='table' and #loc>0 then
        local found=false
        for _,l in ipairs(loc) do if l==b then found=true end end
        if not found then return {0,'Employee location changed after preview.'} end
      end
    end
  end
  if old~=r.code then
    if redis.call('EXISTS',KEYS[offset+3])==1 or redis.call('EXISTS',KEYS[offset+4])==1 then return {0,'Attendance or leave already exists: '..r.name..' '..r.date} end
  end
end
local count=0
for i,r in ipairs(rows) do
  local offset=5+(i-1)*4
  local key=KEYS[offset+1]
  if redis.call('GET',key)~=r.code then redis.call('SET',key,r.code); count=count+1 end
end
if count>0 then
  redis.call('LPUSH',KEYS[5],ARGV[2]);redis.call('LTRIM',KEYS[5],0,999)
end
return {1,count}
`;
export async function onRequestPost({request,env}) {
  const adm=await gate(request,env,'ops'); if(adm instanceof Response)return adm;
  let b;try{b=await request.json();}catch{return json({error:'Invalid request.'},400);}
  if(!b||!['preview','commit'].includes(b.action))return json({error:'Bad import action.'},400);
  const dir=await directory(env);let entries;
  try{entries=validate(b.entries,dir);}catch(e){return json({error:e.message},400);}
  let review;try{review=await preview(env,entries,dir);}catch{return json({error:'Could not read existing schedules. No changes were saved.'},503);}
  if(b.action==='preview')return json({rows:review,maxHours:dir.maxHours});
  // Explicit conflict and historical-date consent, no changing clock-ins or approved leave.
  for(let i=0;i<entries.length;i++){
    const e=entries[i],r=review[i];
    if(!(e.expected===null||typeof e.expected==='string')||e.expected!==r.previous)return json({error:'Schedule changed after preview. Review again.'},409);
    if(r.status==='protected')return json({error:r.name+' · '+r.date+': attendance or leave exists. No changes were saved.'},409);
    if(r.status==='replace'&&!e.replace)return json({error:'Confirm replacements before saving.'},400);
    if(r.past&&r.status!=='unchanged'&&b.allowPast!==true)return json({error:'Confirm historical dates before saving.'},400);
  }
  const act=b.source==='sheets'?'Imported Google Sheets schedule':b.source==='screenshot'?'Imported screenshot schedule':'Imported custom schedule';
  const detail=entries.length+' employee-days (exact hours)';
  const record=JSON.stringify({at:Date.now(),by:adm.name,act,detail});
  const keys=['shifts','offices','office','emps','audit',...entries.flatMap(e=>['sched:'+e.date+':'+e.id,'emp:'+e.id,'att:'+e.date+':'+e.id,'leave:'+e.date+':'+e.id])];
  const result=await r1(env,'EVAL',COMMIT_SCRIPT,keys.length,...keys,JSON.stringify(entries),record);
  if(!Array.isArray(result)||result[0]!==1)return json({error:Array.isArray(result)?String(result[1]):'Import could not be committed. Review the schedule and try again.'},409);
  return json({ok:true,days:result[1],unchanged:entries.length-result[1]});
}
