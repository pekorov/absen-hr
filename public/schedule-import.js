import { parseScheduleGrid, matchPerson, matchBranch, groupEntries, readableCode } from './schedule-core.js';
import { recognizeSchedule } from './schedule-ocr.js';

export async function mountScheduleImport(root,{api,post,esc}) {
  const $=s=>root.querySelector(s);
  const E=esc, msg=(s,cls='errs')=>'<div class="'+cls+'">'+E(s)+'</div>';
  root.innerHTML=`
    <h2>Screenshot / Google Sheets</h2>
    <div class="sub">Import a branch timetable using exact daily hours. Setup shift codes, employee details and payroll rules are not changed.</div>
    <div class="acts" role="group" aria-label="Import method">
      <button type="button" class="btn p" data-mode="screenshot" aria-pressed="true">Screenshot</button>
      <button type="button" class="btn" data-mode="sheets" aria-pressed="false">Google Sheets link</button>
      <button type="button" class="btn" data-mode="paste" aria-pressed="false">Paste cells</button>
    </div>
    <label class="f" for="si-year">Year of first date</label><input id="si-year" type="number" min="2000" max="2100" style="width:125px" required>
    <div id="si-screenshot">
      <div id="si-drop" class="si-drop" tabindex="0" aria-label="Paste or drop a schedule screenshot">
        <strong>Drop or paste a screenshot here (Ctrl + V)</strong>
        <div class="sub">PNG, JPG or WebP · keep the grid, branch names, dates and left shift-time column visible.</div>
        <input id="si-file" type="file" accept="image/png,image/jpeg,image/webp">
      </div>
      <div id="si-image"></div>
      <div class="sub">Text recognition runs in your browser. Allow time for the OCR library to load on first use.</div>
    </div>
    <div id="si-sheets" hidden>
      <label class="f" for="si-link">Google Sheets URL</label><input id="si-link" type="url" placeholder="https://docs.google.com/spreadsheets/d/…/edit#gid=0">
      <label class="f" for="si-range">Cell range</label><input id="si-range" value="A1:AZ100" placeholder="A1:Z50">
      <div class="sub">Open the correct sheet tab and paste its link. Private sheets need the owner's read-only Google service account configuration. Do not make private staff schedules public.</div>
      <div class="acts"><button class="btn p" id="si-read-sheet">Load schedule</button></div>
    </div>
    <div id="si-paste" hidden><div class="sub">Select the branch timetable in Google Sheets, including dates and shift hours, copy it, then paste below and select Parse grid.</div></div>
    <div id="si-status" role="status" aria-live="polite"></div>
    <details id="si-grid-details" hidden><summary>Source cells / corrections</summary>
      <label class="f" for="si-grid">Editable source grid (tab-separated)</label><textarea id="si-grid" rows="8" spellcheck="false" style="font-family:monospace;white-space:pre;overflow:auto"></textarea>
      <div class="acts"><button class="btn" id="si-parse">Parse grid</button></div>
    </details>
    <div id="si-edit"></div><div id="si-review"></div><div id="si-result" role="status" aria-live="polite"></div>`;
  let dir;
  try{const r=await api('/api/admin/schedule-import');if(!r.ok)throw Error(r.j.error||'Employee directory unavailable.');dir=r.j;}
  catch(e){if(root.isConnected)$('#si-status').innerHTML=msg(e.message);return;}
  if(!root.isConnected)return;
  $('#si-year').value=dir.today.slice(0,4);
  let mode='screenshot', generation=0, items=[], dates=[], issues=[], low=[], parsed=false, review=[], reviewed=false, busy=false, committing=false;
  const sourceGrid=()=>$('#si-grid').value.replace(/\r\n?/g,'\n').split('\n').map(r=>r.split('\t'));
  const year=()=>{const y=Number($('#si-year').value);if(!Number.isInteger(y)||y<2000||y>2100)throw Error('Choose a valid year.');return y;};
  function invalidate(){review=[];reviewed=false;$('#si-review').innerHTML='';$('#si-result').innerHTML='';}
  function clearSource(){generation++;busy=false;items=[];dates=[];issues=[];low=[];parsed=false;$('#si-grid').value='';$('#si-image').innerHTML='';$('#si-file').value='';$('#si-edit').innerHTML='';$('#si-status').innerHTML='';invalidate();}
  function switchMode(next) {
    if(next===mode||committing)return;
    clearSource();mode=next;
    root.querySelectorAll('[data-mode]').forEach(b=>{const selected=b.dataset.mode===mode;b.classList.toggle('p',selected);b.setAttribute('aria-pressed',String(selected));});
    ['screenshot','sheets','paste'].forEach(m=>$('#si-'+m).hidden=m!==mode);
    $('#si-grid-details').hidden=mode!=='paste';$('#si-grid-details').open=mode==='paste';
  }
  root.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>switchMode(b.dataset.mode));
  function fromGrid(grid,confidence=[]) {
    invalidate();parsed=true;low=confidence;
    const result=parseScheduleGrid(grid,year());dates=result.dates;issues=result.issues;
    const lowKeys=new Set(low.map(x=>x.row+'|'+x.col));
    items=result.items.map(x=>{
      const person=matchPerson(x.name,dir.people);
      return {...x,id:person.id,office:matchBranch(x.branch,dir.branches),include:true,
        issue:[x.issue,person.suggested?'Check suggested employee match':'',lowKeys.has(x.sourceRow+'|'+x.sourceCol)?'Low OCR confidence':''].filter(Boolean).join('; ')};
    });
    drawEditor();
    $('#si-grid-details').hidden=false;
    if(issues.length||!items.length)$('#si-grid-details').open=true;
  }
  function setGrid(grid,confidence=[]){
    // Tab-separated text remains editable for correcting OCR or missing header cells.
    $('#si-grid').value=grid.map(r=>r.map(v=>String(v??'').replace(/[\t\r\n]+/g,' ')).join('\t')).join('\n');
    fromGrid(sourceGrid(),confidence);
  }
  function parseEdited(){
    if(committing)return;generation++;busy=false;
    try{fromGrid(sourceGrid(),[]);$('#si-status').innerHTML='';}catch(e){$('#si-status').innerHTML=msg(e.message);}
  }
  $('#si-parse').onclick=parseEdited;
  $('#si-year').onchange=()=>{if($('#si-grid').value)parseEdited();};
  $('#si-grid').oninput=()=>{if(committing)return;generation++;busy=false;invalidate();parsed=false;$('#si-edit').innerHTML=msg('Source cells changed. Select Parse grid before reviewing.','sub');};
  async function image(file) {
    if(!file||mode!=='screenshot'||committing)return;
    clearSource();const run=++generation;
    const active=()=>root.isConnected&&run===generation;
    if(!/^image\/(png|jpeg|webp)$/.test(file.type)||file.size>12*1024*1024){$('#si-status').innerHTML=msg('Choose a PNG, JPEG or WebP image up to 12 MB.');return;}
    const objectURL=URL.createObjectURL(file), picture=document.createElement('img');picture.alt='Uploaded schedule screenshot';picture.className='si-preview';picture.src=objectURL;picture.onload=picture.onerror=()=>URL.revokeObjectURL(objectURL);$('#si-image').append(picture);
    busy=true;$('#si-status').innerHTML=msg('Detecting table and preparing OCR…','sub');
    try{
      const result=await recognizeSchedule(file,(n,total,state)=>{
        if(active())$('#si-status').innerHTML=msg(state==='loading'?'Loading OCR engine…':'Reading cells: '+n+' / '+total,'sub');
      },()=>!active());
      if(!active())return;
      setGrid(result.grid,result.low);
      $('#si-status').innerHTML=msg('Screenshot read. Review every date, employee and time against the original.','good');
    }catch(e){if(active())$('#si-status').innerHTML=msg(e.message+' You can also paste the source cells from Google Sheets.');}
    finally{if(active())busy=false;}
  }
  $('#si-file').onchange=e=>image(e.target.files[0]);
  const drop=$('#si-drop');drop.ondragover=e=>{e.preventDefault();drop.classList.add('active');};drop.ondragleave=()=>drop.classList.remove('active');
  drop.ondrop=e=>{e.preventDefault();drop.classList.remove('active');image(e.dataTransfer.files[0]);};
  drop.onpaste=e=>{const f=[...(e.clipboardData?.files||[])].find(x=>x.type.startsWith('image/'));if(f){e.preventDefault();image(f);}};
  $('#si-read-sheet').onclick=async()=>{
    if(committing)return;
    const link=$('#si-link').value.trim(),range=$('#si-range').value.trim();if(!link){$('#si-status').innerHTML=msg('Paste a Google Sheets spreadsheet URL.');return;}
    clearSource();const run=++generation,active=()=>root.isConnected&&run===generation;
    const b=$('#si-read-sheet');b.disabled=true;busy=true;$('#si-status').innerHTML=msg('Reading Google Sheets…','sub');
    try{
      const {ok,j}=await post('/api/admin/schedule-sheets',{link,range});
      if(!active())return;
      if(!ok)throw Error(j.error||'Google Sheets could not be read.');
      setGrid(j.grid);$('#si-status').innerHTML=msg('Sheet read. Check the extracted shifts before importing.','good');
    }catch(e){if(active())$('#si-status').innerHTML=msg(e.message);}
    finally{if(root.isConnected)b.disabled=false;if(active())busy=false;}
  };
  const options=(list,value,label)=>'<option value="">'+E(label)+'</option>'+list.map(p=>'<option value="'+E(p.id)+'" '+(p.id===value?'selected':'')+'>'+E(p.name+(p.login&&p.login!==p.name?' ('+p.login+')':''))+'</option>').join('');
  function drawEditor(){
    if(!parsed)return;
    $('#si-edit').innerHTML=`
      <h3>Review extracted shifts</h3>
      <p class="sub">${items.length} entries · ${dates.length} detected dates. Custom hours in parentheses take priority over the row hours.</p>
      ${issues.length?'<div class="errs">'+issues.map(E).join('<br>')+'</div>':''}
      ${low.length?'<div class="why">Some cells have low OCR confidence. Check the source grid.</div>':''}
      <div class="scroll"><table class="si-table"><thead><tr><th>Use</th><th>Original cell</th><th>Employee</th><th>Branch</th><th>Date</th><th>Start</th><th>End</th></tr></thead><tbody>${items.map((x,i)=>`
        <tr data-row="${i}"><td><input type="checkbox" data-f="include" aria-label="Include shift" ${x.include?'checked':''}></td>
        <td class="si-original notr">${E(x.raw||x.name||'—')}${x.issue?'<div class="why">'+E(x.issue)+'</div>':''}</td>
        <td><select data-f="id" aria-label="Employee">${options(dir.people,x.id,'Choose employee')}</select></td>
        <td><select data-f="office" aria-label="Branch">${options(dir.branches,x.office,'Choose branch')}</select></td>
        <td><input data-f="date" type="date" aria-label="Date" value="${E(x.date)}"></td>
        <td><input data-f="start" type="time" aria-label="Start" value="${E(x.start)}"></td>
        <td><input data-f="end" type="time" aria-label="End" value="${E(x.end)}"></td></tr>`).join('')}</tbody></table></div>
      <div class="acts"><button class="btn s" id="si-add">+ Add missing shift</button></div>
      <div class="si-check"><label><input type="checkbox" id="si-off">Mark missing days OFF for included employees and detected dates</label><div class="sub">Only use this if the source contains the complete schedule for every relevant branch. Otherwise missing days are left unchanged.</div></div>
      <div class="si-check"><label><input type="checkbox" id="si-checked">I checked the source dates, names and working hours</label></div>
      <div class="acts"><button class="btn p" id="si-validate">Review changes</button></div><div id="si-edit-msg" role="status"></div>`;
    $('#si-edit').onchange=e=>{
      const f=e.target.dataset.f,r=e.target.closest('[data-row]');
      if(f&&r){items[+r.dataset.row][f]=f==='include'?e.target.checked:e.target.value;$('#si-checked').checked=false;}
      if(f||['si-checked','si-off'].includes(e.target.id)){generation++;busy=false;$('#si-validate').disabled=false;invalidate();}
    };
    $('#si-add').onclick=()=>{if(committing)return;generation++;busy=false;items.push({name:'',raw:'Manual row',date:dates[0]||'',start:'',end:'',id:'',office:'',include:true});invalidate();drawEditor();};
    $('#si-validate').onclick=validate;
  }
  async function validate(){
    if(busy||!parsed)return;
    invalidate();const out=$('#si-edit-msg');
    if(!$('#si-checked').checked){out.innerHTML=msg('Confirm that you checked the source first.');return;}
    const fillOff=$('#si-off').checked;
    if(fillOff&&issues.length){out.innerHTML=msg('Resolve source grid issues before automatically marking missing days OFF.');return;}
    const {entries,errors}=groupEntries(items,{fillOff,dates});
    if(errors.length){out.innerHTML=errors.slice(0,15).map(s=>msg(s)).join('');return;}
    if(!entries.length){out.innerHTML=msg('Choose at least one shift.');return;}
    const run=++generation;const b=$('#si-validate');b.disabled=true;busy=true;out.innerHTML=msg('Checking for existing schedules…','sub');
    try{
      const {ok,j}=await post('/api/admin/schedule-import',{action:'preview',entries});
      if(!root.isConnected||run!==generation)return;
      if(!ok)throw Error(j.error||'Validation failed.');
      review=j.rows.map(r=>({...r,use:r.status==='new'&&!r.past}));reviewed=true;out.innerHTML='';drawReview(j.maxHours);
    }catch(e){if(root.isConnected&&run===generation)out.innerHTML=msg(e.message);}
    finally{if(root.isConnected&&run===generation){busy=false;b.disabled=false;}}
  }
  function drawReview(maxHours){
    const labels={new:'New',replace:'Existing schedule — select to replace',unchanged:'Already imported',protected:'Locked: attendance or leave exists'};
    $('#si-review').innerHTML=`
      <h3>Confirm schedule changes</h3>
      <div class="sub">Only selected rows are saved. Existing schedules require explicit selection; attendance and leave are locked. Daily branch information is checked against existing permissions, not saved as a new location rule.</div>
      <div class="scroll"><table class="si-table"><thead><tr><th>Save</th><th>Employee</th><th>Date</th><th>Proposed hours</th><th>Existing schedule</th><th>Status</th></tr></thead><tbody>
        ${review.map((r,i)=>`<tr><td><input type="checkbox" data-save="${i}" aria-label="Save employee-day" ${r.use?'checked':''} ${['protected','unchanged'].includes(r.status)?'disabled':''}></td><td class="notr">${E(r.name)}</td><td>${E(r.date)}</td><td class="notr">${E(readableCode(r.code))}<div class="sub">${E(r.branches.map(id=>dir.branches.find(b=>b.id===id)?.name||id).join(' / '))}${r.code==='OFF'?'':' · '+r.hours+' h'}${r.matches.length?' · '+E(r.matches.join(' / ')):''}</div>${r.overCap?'<div class="why">Over paid-hours cap ('+E(maxHours)+' h)</div>':''}${r.branches.length>1?'<div class="why">Multiple branches · one clock-in/out</div>':''}</td><td class="notr">${E(r.previousLabel)}</td><td><span class="chip ${r.status==='new'?'ok':r.status==='protected'?'bad':'warn'}">${E(labels[r.status])}</span>${r.past?'<div class="why">Past date</div>':''}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="si-check"><label><input type="checkbox" id="si-past">I approve changes to past dates, which may change payroll</label></div>
      <div class="acts"><button class="btn p" id="si-commit">Import selected schedules</button><span class="sub" id="si-count"></span></div>`;
    const sync=()=>{
      const selected=review.filter(r=>r.use),past=selected.some(r=>r.past);
      $('#si-count').textContent=selected.length+' selected';
      $('#si-commit').disabled=busy||!selected.length||(past&&!$('#si-past').checked);
    };
    $('#si-review').onchange=e=>{
      if(e.target.dataset.save!==undefined)review[+e.target.dataset.save].use=e.target.checked;
      sync();
    };
    $('#si-commit').onclick=async()=>{
      if(!reviewed||busy)return;
      const entries=review.filter(r=>r.use).map(r=>({id:r.id,date:r.date,code:r.code,branches:r.branches,expected:r.previous,replace:r.status==='replace'}));
      if(!entries.length)return;
      const before=[...root.querySelectorAll('button,input,select,textarea')].map(el=>[el,el.disabled]);
      committing=true;busy=true;before.forEach(([el])=>el.disabled=true);sync();$('#si-result').innerHTML=msg('Saving schedules…','sub');
      try{
        const {ok,j}=await post('/api/admin/schedule-import',{action:'commit',source:mode,entries,allowPast:$('#si-past').checked});
        if(!root.isConnected)return;
        if(!ok)throw Error(j.error||'Schedules could not be saved.');
        $('#si-result').innerHTML=msg('Imported '+j.days+' employee-days. Shift codes and employee profiles were not changed.','good');
        reviewed=false;$('#si-review').querySelectorAll('button,input').forEach(el=>el.disabled=true);
      }catch(e){if(root.isConnected)$('#si-result').innerHTML=msg(e.message);}
      finally{busy=false;committing=false;if(root.isConnected){before.forEach(([el,was])=>el.disabled=was);if(reviewed)sync();else $('#si-review').querySelectorAll('button,input').forEach(el=>el.disabled=true);}}
    };
    sync();
  }
}
