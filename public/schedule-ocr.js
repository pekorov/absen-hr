// Detect dark grid boundaries before OCR, preserving row/column relationships instead of
// treating an entire screenshot as text. Designed for clean, axis-aligned spreadsheet screenshots.
const median=a=>[...a].sort((a,b)=>a-b)[Math.floor(a.length/2)];
function peaks(values, threshold) {
  const out=[];let run=[];
  const flush=()=>{if(run.length)out.push(run.reduce((a,b)=>values[b]>=values[a]?b:a));run=[];};
  values.forEach((v,i)=>{if(v>=threshold)run.push(i);else flush();});flush();return out;
}
export function detectGrid({data,width:w,height:h}) {
  const vx=new Uint32Array(w),hy=new Uint32Array(h),gray=new Uint32Array(w);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const k=(y*w+x)*4,r=data[k],g=data[k+1],b=data[k+2],hi=Math.max(r,g,b),lo=Math.min(r,g,b);
    if(hi<100){vx[x]++;hy[y]++;}
    if(lo>125&&hi<238&&hi-lo<22)gray[x]++;
  }
  const xs=peaks(vx,h*.29), ys=peaks(hy,w*.51);
  if(xs.length<3||xs.length>17||ys.length<3||ys.length>130)throw Error('Could not find the schedule grid. Crop to the spreadsheet table, keep its dark borders visible, and use a clear screenshot.');
  const dx=xs.slice(1).map((x,i)=>x-xs[i]),dy=ys.slice(1).map((y,i)=>y-ys[i]).filter(d=>d>=12),cw=median(dx),rh=median(dy);
  if(!cw||cw<35||!rh||rh<12||dx.some(d=>d<cw*.38||d>cw*2.8))throw Error('The spreadsheet columns could not be separated. Try a tighter screenshot or Google Sheets import.');
  // A faint vertical gutter (row-number boundary) is preferred to width estimation.
  const lower=Math.max(0,Math.round(xs[0]-cw*1.7)), upper=Math.max(0,Math.round(xs[0]-cw*.55));
  let left=-1, score=0;for(let x=lower;x<=upper;x++)if(gray[x]>score&&gray[x]>h*.35){left=x;score=gray[x];}
  if(left<0)left=Math.max(0,Math.round(xs[0]-cw*1.2));
  const columns=[left,...xs];
  if(xs[0]-left<36)throw Error('The left shift-time column appears cropped out.');
  const blocks=[];let lines=[];
  const flush=()=>{if(lines.length>=3)blocks.push(lines);lines=[];};
  ys.forEach(y=>{
    if(!lines.length){lines=[y];return;}
    const dist=y-lines.at(-1);
    // Spacer rows between tables can be only ~1.6× the regular row height.
    // Distinguish them from a taller real row by checking its vertical grid borders.
    let covered=0;
    if(dist>rh*1.4)for(let yy=lines.at(-1)+2;yy<y-1;yy++)for(const xx of xs){
      const k=(yy*w+xx)*4;if(Math.max(data[k],data[k+1],data[k+2])<100)covered++;
    }
    if(dist>rh*2.8||(dist>rh*1.4&&covered/(Math.max(1,dist-3)*xs.length)<.55)){flush();lines=[y];}
    else if(dist>=rh*.5)lines.push(y);
  });flush();
  if(!blocks.length)throw Error('Could not find a complete table with a date header and shift rows.');
  // Some spreadsheets do not draw the top header border.
  if(blocks[0][0]>rh*.7&&blocks[0][0]<rh*1.5) blocks[0].unshift(0);
  const cells=[];let row=0;
  blocks.forEach((lines,b)=>{
    for(let i=0;i<lines.length-1;i++){
      for(let c=0;c<columns.length-1;c++)cells.push({row,col:c,header:i===0,box:[columns[c],lines[i],columns[c+1],lines[i+1]]});
      row++;
    }
    row++;
  });
  if(cells.length>420)throw Error('Too many cells in one screenshot; upload one or two weekly branch tables at a time.');
  return {columns,blocks,cells};
}
const LOCAL='/vendor/ocr/';
let loading;
function loadOCR(){
  if(globalThis.Tesseract)return Promise.resolve(globalThis.Tesseract);
  if(!loading)loading=new Promise((resolve,reject)=>{
    const script=document.createElement('script');script.src=LOCAL+'tesseract.min.js';script.async=true;
    script.onload=()=>globalThis.Tesseract?resolve(globalThis.Tesseract):reject(Error('OCR library did not initialize.'));
    script.onerror=()=>{loading=null;script.remove();reject(Error('OCR library could not load. Check your connection, or import from Google Sheets.'));};
    document.head.appendChild(script);
  });
  return loading;
}
export function cropCell(source,cell){
  const [x1,y1,x2,y2]=cell.box, x=x1+3,y=y1+3,h=y2-y1-6;
  let w=x2-x1-(cell.header&&cell.col>0?Math.max(22,Math.round((x2-x1)*.2)):5);
  // The time column often has a spreadsheet control icon on the far right.
  if(cell.col===0&&!cell.header)w=Math.min(w,Math.max(90,Math.round(h*5.5)));
  if(w<8||h<6)return null;
  const ctx=source.getContext('2d',{willReadFrequently:true}), pixels=ctx.getImageData(x,y,w,h),d=pixels.data;
  // Invert light lettering on the dark Google Sheets header; preserve darker labels.
  let dark=0,saturated=0;for(let i=0;i<d.length;i+=4){if(.299*d[i]+.587*d[i+1]+.114*d[i+2]<130)dark++;if(Math.max(d[i],d[i+1],d[i+2])-Math.min(d[i],d[i+1],d[i+2])>85)saturated++;}
  const invert=cell.header&&cell.col>0&&dark>w*h*.48, colored=!cell.header&&saturated>w*h*.35;
  let ink=0;
  for(let i=0;i<d.length;i+=4){
    const l=.299*d[i]+.587*d[i+1]+.114*d[i+2];
    const v=invert?(l>155?0:255):colored?(Math.max(d[i],d[i+1],d[i+2])<135?0:255):Math.max(0,Math.min(255,(l-35)*1.4));
    if(v<105)ink++;
    d[i]=d[i+1]=d[i+2]=v;d[i+3]=255;
  }
  if(ink<Math.max(6,w*h*.0015))return null;
  const crop=document.createElement('canvas');crop.width=w;crop.height=h;crop.getContext('2d').putImageData(pixels,0,0);
  const scale=Math.max(2,Math.min(4,Math.ceil(58/h))),target=document.createElement('canvas');target.width=w*scale+24;target.height=h*scale+24;
  const out=target.getContext('2d');out.fillStyle='#fff';out.fillRect(0,0,target.width,target.height);out.drawImage(crop,12,12,w*scale,h*scale);
  return target;
}
export async function recognizeSchedule(file,onProgress=()=>{},cancelled=()=>false) {
  if(!file||!/^image\/(png|jpeg|webp)$/.test(file.type)||file.size>12*1024*1024)throw Error('Choose a PNG, JPEG or WebP image up to 12 MB.');
  const img=await createImageBitmap(file);
  try{
    if(img.width<300||img.height<100||img.width*img.height>16000000)throw Error('Use a readable screenshot up to 16 megapixels.');
    const source=document.createElement('canvas');source.width=img.width;source.height=img.height;
    const ctx=source.getContext('2d',{willReadFrequently:true});ctx.fillStyle='white';ctx.fillRect(0,0,img.width,img.height);ctx.drawImage(img,0,0);
    const layout=detectGrid(ctx.getImageData(0,0,img.width,img.height)), grid=[], low=[];
    const jobs=layout.cells.map(cell=>({cell,crop:cropCell(source,cell)})).filter(j=>j.crop);
    const ocr=await loadOCR();onProgress(0,jobs.length,'loading');
    const base=new URL(LOCAL,location.origin).href;
    const worker=await ocr.createWorker('eng',1,{workerPath:base+'worker.min.js',corePath:base+'tesseract-core-lstm.js',langPath:base,workerBlobURL:false});
    try{
      await worker.setParameters({tessedit_pageseg_mode:'7',preserve_interword_spaces:'1'});
      let done=0;
      for(const {cell,crop} of jobs){
        if(cancelled())throw Error('Screenshot reading cancelled.');
        const {data}=await worker.recognize(crop);
        const text=data.text.trim().replace(/\s*\n\s*/g,' ')||'[Unreadable]';
        (grid[cell.row]??=[])[cell.col]=text;
        if(!text||text==='[Unreadable]'||data.confidence<70)low.push({row:cell.row+1,col:cell.col+1,text});
        onProgress(++done,jobs.length,'reading');
      }
    }finally{await worker.terminate();}
    // Keep spacer rows and column indexes, even if no cell text was detected.
    const rows=Array.from({length:Math.max(...layout.cells.map(c=>c.row))+1},(_,r)=>Array.from({length:layout.columns.length-1},(_,c)=>grid[r]?.[c]||''));
    return {grid:rows,low,layout};
  }finally{img.close();}
}
