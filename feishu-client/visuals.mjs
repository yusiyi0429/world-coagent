import {computedGrid} from './computed-visual.mjs';
const clean=(v,n)=>typeof v==='string'?v.replace(/[\u0000-\u001f]/g,' ').trim().slice(0,n):'';
const sourceText=s=>s?.payload?.text??s?.text??'';
export function groundedVisual(candidate,{text='',entries=[],sources=[],sourceIds=[]}={}){
  if(!candidate||!['points','scene','grid','table','bar','line','pie'].includes(candidate.kind))return null;
  const pool=new Map([...entries,...sources].map(s=>[s.id,s])),allowed=new Set(sourceIds);
  const verified=row=>{
    const quote=clean(row?.quote,600),source=pool.get(row?.sourceId);
    return source&&allowed.has(row.sourceId)&&quote&&sourceText(source).includes(quote)?quote:null;
  };
  const title=clean(candidate.title,28),supported=value=>text.includes(value)||[...pool.values()].some(s=>allowed.has(s.id)&&sourceText(s).includes(value));
  const base={kind:candidate.kind,title:title&&supported(title)?title:'',points:[]};
  if(candidate.kind==='scene'){
    if(!Array.isArray(candidate.panels)||candidate.panels.length<2||candidate.panels.length>4||candidate.panels.some(p=>p?.kind==='scene'))return null;
    const panels=candidate.panels.map(p=>groundedVisual(p,{text,entries,sources,sourceIds}));
    return panels.every(Boolean)?{...base,panels,caption:'',title:base.title||'一起看清问题'}:null;
  }
  if(candidate.kind==='grid'){
    const grid=computedGrid(candidate);return grid?{...base,...grid,title:base.title||'计算表'}:null;
  }
  if(candidate.kind==='points'){
    if(!Array.isArray(candidate.points)||!candidate.points.length||candidate.points.length>3)return null;
    const points=candidate.points.map((p,i)=>({label:String(i+1).padStart(2,'0'),text:clean(p.text,180)}));
    return points.every(p=>p.text&&supported(p.text))?{...base,title:base.title||'要点',points}:null;
  }
  if(candidate.kind==='table'){
    if(!Array.isArray(candidate.columns)||candidate.columns.length<1||candidate.columns.length>12||!Array.isArray(candidate.rows)||!candidate.rows.length||candidate.rows.length>60)return null;
    const columns=candidate.columns.map(c=>clean(c,16));if(columns.some(c=>!c))return null;
    const rows=[];for(const row of candidate.rows){if(!Array.isArray(row.cells)||row.cells.length!==columns.length)return null;
      const cells=[];for(const cell of row.cells){const value=clean(typeof cell==='string'?cell:cell?.text,120),quote=verified(typeof cell==='string'?row:cell);if(!value||!quote?.includes(value))return null;cells.push(value);}rows.push(cells);}
    return {...base,title:base.title||'资料对照',columns,rows,caption:'来源记录 · '+rows.length+'行'};
  }
  const unit=clean(candidate.unit,12);let period=clean(candidate.period,32);
  if(!unit||!Array.isArray(candidate.data)||!candidate.data.length||candidate.data.length>(candidate.kind==='pie'?8:12))return null;
  const data=[];
  for(const row of candidate.data){
    const quote=verified(row),label=clean(row.label,20),literal=clean(row.valueText,40),value=row.value;
    if(!quote||!label||!quote.includes(label)||!literal||!quote.includes(literal)||typeof value!=='number'||!Number.isFinite(value)||Math.abs(value)>1e15)return null;
    // Some model records repeat the category in valueText, e.g. 甲组10万元.
    // Strip only that exact label; the full literal must still exist in the source.
    const numericLiteral=literal.startsWith(label)?literal.slice(label.length).trim():literal;
    const number=numericLiteral.match(/^(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(.*)$/);
    if(!number||Number(number[1].replaceAll(',',''))!==value||number[2].trim()!==unit)return null;
    // Require the first numeric value after this label, preventing swapped categories
    // or a substring such as '1万元' being matched inside '11万元'.
    const labelEnd=quote.indexOf(label)+label.length,valueAt=quote.indexOf(numericLiteral,labelEnd);
    if(valueAt<0||valueAt-labelEnd>60||/\d/.test(quote.slice(labelEnd,valueAt)))return null;
    if(period&&!sourceText(pool.get(row.sourceId)).includes(period))period='';
    if(candidate.kind==='pie'&&value<0)return null;
    data.push({label,value});
  }
  if(new Set(data.map(d=>d.label)).size!==data.length||candidate.kind==='pie'&&data.every(d=>d.value===0))return null;
  return {...base,title:base.title||'数据对比',unit,period,data,caption:[period||'期间未提供','单位：'+unit,'按来源记录'].join(' · ')};
}
