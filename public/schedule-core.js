// Shared, dependency-free schedule import primitives. Time snapshots never modify Setup shift definitions.
export const TIME_PREFIX = '@time:';
export function normalizeTime(value) {
  const m = String(value ?? '').trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return m[1].padStart(2, '0') + ':' + m[2];
}
export function parseRange(value) {
  const m = String(value ?? '').trim().match(/^(\d{1,2}[:.]\d{2})\s*[-–—−]\s*(\d{1,2}[:.]\d{2})$/);
  if (!m) return null;
  const start = normalizeTime(m[1]), end = normalizeTime(m[2]);
  return start && end && start !== end ? { start, end } : null;
}
export const minutes = t => +t.slice(0, 2) * 60 + +t.slice(3);
export function customShift(code) {
  if (typeof code !== 'string' || !code.startsWith(TIME_PREFIX)) return null;
  const raw = code.slice(TIME_PREFIX.length).split('+');
  if (!raw.length || raw.length > 8) return null;
  const parts = raw.map(parseRange);
  if (parts.some(x => !x)) return null;
  const sorted = parts.map(x => ({ ...x, a: minutes(x.start), b: minutes(x.end) })).map(x => ({ ...x, b: x.b <= x.a ? x.b + 1440 : x.b })).sort((a,b) => a.a-b.a);
  // A date denotes the calendar date of the first start. Reject overlaps and days longer than 24 h.
  if (sorted.some((s,i) => i && s.a < sorted[i-1].b) || sorted.at(-1).b - sorted[0].a >= 1440) return null;
  const segs = sorted.map(({start,end}) => ({ code: start+'-'+end, start, end }));
  const canonical = TIME_PREFIX + segs.map(s => s.code).join('+');
  return { start: segs[0].start, end: segs.at(-1).end, hours: sorted.reduce((n,s) => n+(s.b-s.a)/60,0), parts: segs.map(s=>s.code), segs, double: segs.length>1, custom: true, code: canonical };
}
export const makeCustomCode = ranges => customShift(TIME_PREFIX + ranges.map(r=>r.start+'-'+r.end).join('+'))?.code || null;
export const readableCode = code => String(code ?? '').replace(/^@time:/,'').replace(/\+/g,' + ');
export function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s+'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0,10)===s;
}
const key = x => String(x??'').normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
const dateToken = x => {
  const s = String(x??'').trim();
  let m = s.match(/(?:^|\s)(\d{4})-(\d{1,2})-(\d{1,2})(?:\s|$)/);
  if(m) return {year:+m[1],month:+m[2],day:+m[3]};
  m=s.match(/(?:^|\s)(\d{1,2})\s*[\/.]\s*(\d{1,2})(?:\s*[\/.]\s*(\d{4}))?(?=$|\s|[,;▼v])/i);
  return m && +m[1]>=1 && +m[1]<=31 && +m[2]>=1 && +m[2]<=12 ? {day:+m[1],month:+m[2],year:m[3]?+m[3]:null} : null;
};
const isoParts=(y,m,d)=>[String(y).padStart(4,'0'),String(m).padStart(2,'0'),String(d).padStart(2,'0')].join('-');
const weekDay = ['minggu','senin','selasa','rabu','kamis','jumat','sabtu'];
const english = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
// Year means the year of the first displayed date; rollover into January is inferred.
export function headerDates(cells, year) {
  let last=null, inferred=Number(year);
  return cells.map(value=>{
    const t=dateToken(value);
    if(!t) return {date:'',issue:'Date could not be read'};
    if(t.year) inferred=t.year;
    else if(last && last.month===12 && t.month===1) inferred++;
    const date=isoParts(inferred,t.month,t.day);
    if(!validDate(date)) return {date:'',issue:'Invalid date'};
    const weekday=new Date(date+'T00:00:00Z').getUTCDay(), words=key(value).split(/\s+/);
    const index=weekDay.findIndex((w,i)=>words.includes(w)||words.includes(english[i]));
    const issue=index!==-1 && index!==weekday?'Weekday does not match selected year': last && date<=last.date?'Dates are not in increasing order':'';
    last={month:t.month,date}; return {date,issue};
  });
}
export function parseAssignedCell(value, fallback) {
  const raw=String(value??'').trim();
  if (!raw || /^(?:-|—|OFF)$/i.test(raw)) return null;
  const open=raw.indexOf('(');
  if(open===-1) {
    // A time-looking cell without parentheses might be damaged OCR; never silently use default hours.
    if(/\d{1,2}[:.]\d{2}/.test(raw)) return {name:raw, start:'',end:'',issue:'Check the custom hours'};
    return {name:raw,...(fallback||{start:'',end:''}),issue:fallback?'':'Default hours could not be read'};
  }
  const name=raw.slice(0,open).trim(), rest=raw.slice(open+1).trim();
  const closed=rest.endsWith(')'), range=parseRange(closed?rest.slice(0,-1):rest.replace(/[!|\]]$/,''));
  return {name,...(range||{start:'',end:''}),issue:!range?'Check the custom hours':!closed?'Check the closing parenthesis':''};
}
// Supports the branch/time-row grid in the user's Sheets layout, even with spacer rows and multiple branches.
export function parseScheduleGrid(grid, year) {
  const items=[], issues=[], allDates=new Set(); let block=null, headers=0;
  for(let r=0;r<grid.length;r++){
    const row=Array.isArray(grid[r])?grid[r]:[];
    const dateCols=row.map((v,i)=>dateToken(v)?i:-1).filter(i=>i>=0);
    if(dateCols.length>=2 && dateCols[0]>0) {
      const firstText=row.findIndex(v=>String(v??'').trim()), left=firstText>=0 && firstText<dateCols[0]?firstText:dateCols[0]-1;
      const last=row.findLastIndex(v=>String(v??'').trim()), cols=Array.from({length:last-left},(_,j)=>left+j+1), branch=String(row[left]??'').trim();
      const dates=headerDates(cols.map(i=>row[i]),year);
      block={left,cols,branch,dates}; headers++; dates.forEach(d=>{if(d.date)allDates.add(d.date)});
      if(!branch) issues.push('A branch header was empty; choose its location in the preview.');
      dates.forEach((d,i)=>{if(d.issue)issues.push('Header '+String(row[cols[i]])+': '+d.issue);});
      continue;
    }
    if(!block) continue;
    const {left,cols,branch,dates}=block, label=String(row[left]??'').trim();
    const fallback=parseRange(label);
    // Ignore sheet decorations/spacer rows, but never silently discard a populated schedule row.
    const populated=cols.some(i=>String(row[i]??'').trim());
    if(fallback && row.slice(cols.at(-1)+1).some(v=>String(v??'').trim())) issues.push('Check row '+(r+1)+': values extend beyond the detected date headers.');
    if(!label && !populated) continue;
    if (!fallback && !populated) continue;
    if(!fallback && !/\d|[-–—]/.test(label)) {
      if(populated) issues.push('Check row '+(r+1)+' (unrecognized shift row).');
      // A new malformed branch header must not be treated as a person's shift row.
      if(populated) block=null;
      continue;
    }
    cols.forEach((col,i)=>{
      const p=parseAssignedCell(row[col],fallback);
      if(p) items.push({...p,raw:String(row[col]),date:dates[i].date,branch,issue:[p.issue,dates[i].issue].filter(Boolean).join('; '),sourceRow:r+1,sourceCol:col+1});
    });
  }
  if(!headers) issues.push('No date header found. Include the branch, dates, shift times and employee cells.');
  if(!items.length)issues.push('No assigned shifts found.');
  return {items,issues,headers,dates:[...allDates].sort()};
}
export function matchPerson(name, people) {
  const n=key(name);
  if(!n)return {id:'',suggested:false};
  const exact=people.filter(p=>[p.name,p.login,p.id].some(x=>key(x)===n));
  if(exact.length===1)return {id:exact[0].id,suggested:false};
  if(exact.length>1)return {id:'',suggested:false};
  // Suggest a unique first-name match, never silently choose among multiple people.
  const first=people.filter(p=>key(p.name).split(' ')[0]===n);
  return first.length===1?{id:first[0].id,suggested:true}:{id:'',suggested:false};
}
export function matchBranch(name, branches) {
  const exact=branches.filter(p=>key(p.name)===key(name)||key(p.id)===key(name));
  return exact.length===1?exact[0].id:'';
}
export function groupEntries(items, {fillOff=false, dates=[]}={}) {
  const map=new Map(), errors=[];
  for(const x of items){
    if(x.include===false)continue;
    if(!x.id || !validDate(x.date) || !x.office || !parseRange(x.start+'-'+x.end)){
      errors.push('Check employee, date, branch and hours for '+(x.raw||x.name||'row')); continue;
    }
    const k=x.id+'|'+x.date;
    if(!map.has(k)) map.set(k,{id:x.id,date:x.date,segments:[],branches:[]});
    const e=map.get(k), range=parseRange(x.start+'-'+x.end);
    e.segments.push(range); if(!e.branches.includes(x.office))e.branches.push(x.office);
  }
  const entries=[];
  for(const e of map.values()){
    const code=makeCustomCode(e.segments);
    if(!code)errors.push('Overlapping or invalid shifts: '+e.id+' · '+e.date);
    else entries.push({id:e.id,date:e.date,code,branches:e.branches});
  }
  if(fillOff && !errors.length){
    const ids=[...new Set(entries.map(e=>e.id))];
    for(const id of ids)for(const date of dates)if(validDate(date)&&!map.has(id+'|'+date)) entries.push({id,date,code:'OFF',branches:[]});
  }
  return {entries,errors};
}
