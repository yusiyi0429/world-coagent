// Nexus meeting canvas v2: an AI-native video feed rendered on a 1280x720 canvas.
// State kinds: points | table | bar | line | pie | gantt | grid | scene. Everything shown
// comes from the state; the renderer never invents data. Animations key off state.revision.
(()=>{
  const W=1280,H=720;
  const C={bg:'#060912',ink:'#eef2ff',sub:'#9aa6c4',faint:'#5d6787',line:'rgba(255,255,255,0.07)',card:'rgba(255,255,255,0.045)',cardEdge:'rgba(255,255,255,0.09)',
    violet:'#8b5cf6',cyan:'#22d3ee',teal:'#2dd4bf',amber:'#f5b54a',rose:'#f87171',emerald:'#34d399',slate:'#64748b'};
  const series=['#8b5cf6','#22d3ee','#34d399','#f5b54a','#f472b6','#60a5fa','#a3e635','#fb923c'];
  const FONT='"Noto Sans CJK SC","Noto Sans SC","PingFang SC","WenQuanYi Micro Hei","Microsoft YaHei",sans-serif';
  const safe=v=>String(v??'').replace(/[\u0000-\u001f]/g,' ');
  const font=(ctx,size,weight=400)=>{ctx.font=`${weight} ${size}px ${FONT}`;};
  const num=v=>{const n=Number(v);if(!Number.isFinite(n))return safe(v);return Math.abs(n)>=1e4?n.toLocaleString('zh-CN',{maximumFractionDigits:1}):Number(n.toPrecision(6)).toLocaleString('zh-CN',{maximumFractionDigits:2});};
  const ease=t=>t<=0?0:t>=1?1:1-Math.pow(1-t,3);
  // Animations restart only when the visible content changes (not on every state revision),
  // and progressively added points animate individually: no flicker.
  let contentKey=null,revAt=0,itemSeen=new Map();
  const since=time=>Math.max(0,time-revAt);
  const appear=(time,delay=0,dur=420)=>ease((since(time)-delay)/dur);
  const keyOf=s=>JSON.stringify([s.kind,s.title,s.columns,s.rows,s.data,s.tasks,s.panels,s.xs,s.values,(s.kind||'points')==='points'?null:s.points]);
  const itemAppear=(text,time)=>{if(!itemSeen.has(text))itemSeen.set(text,time);return ease((time-itemSeen.get(text))/420);};

  function wrap(ctx,value,width){const out=[];let line='';for(const ch of safe(value)){if(line&&ctx.measureText(line+ch).width>width){out.push(line);line=ch.trim()?ch:'';}else line+=ch;}if(line)out.push(line);return out;}
  function clampLines(ctx,value,width,max){const lines=wrap(ctx,value,width);if(lines.length<=max)return lines;const kept=lines.slice(0,max);let last=kept[max-1];while(last&&ctx.measureText(last+'…').width>width)last=last.slice(0,-1);kept[max-1]=last+'…';return kept;}
  function fitSize(ctx,value,width,size,min=14,weight=400){while(size>min){font(ctx,size,weight);if(ctx.measureText(safe(value)).width<=width)break;size--;}return size;}
  function label(ctx,value,x,y,width,size=20,weight=400,color=C.ink,align='left'){const s=fitSize(ctx,value,width,size,12,weight);font(ctx,s,weight);ctx.fillStyle=color;ctx.textAlign=align;ctx.fillText(safe(value),x,y);ctx.textAlign='left';}
  function rr(ctx,x,y,w,h,r){ctx.beginPath();ctx.roundRect(x,y,w,Math.max(0,h),r);}
  function card(ctx,x,y,w,h,r=20,alpha=1){ctx.save();ctx.globalAlpha*=alpha;rr(ctx,x,y,w,h,r);ctx.fillStyle=C.card;ctx.fill();ctx.strokeStyle=C.cardEdge;ctx.lineWidth=1;ctx.stroke();ctx.restore();}
  function grad(ctx,x0,y0,x1,y1,a=C.violet,b=C.cyan){const g=ctx.createLinearGradient(x0,y0,x1,y1);g.addColorStop(0,a);g.addColorStop(1,b);return g;}

  // Background is rendered once and never moves: the meeting encoder has a bitrate cap, and any
  // full-frame motion (drifting blobs, fine dot texture) makes it blur the whole picture, text included.
  let bgCanvas=null;
  function background(ctx){
    if(!bgCanvas){
      bgCanvas=Object.assign(document.createElement('canvas'),{width:W,height:H});const b=bgCanvas.getContext('2d');
      b.fillStyle=C.bg;b.fillRect(0,0,W,H);const t=0;
      const blobs=[[220+60*Math.sin(t*.13),140+40*Math.cos(t*.11),520,'rgba(139,92,246,0.20)'],[1080+50*Math.cos(t*.09),620+30*Math.sin(t*.12),560,'rgba(34,211,238,0.13)'],[760+80*Math.sin(t*.07),260,420,'rgba(52,211,153,0.06)']];
      for(const [x,y,r,c] of blobs){const g=b.createRadialGradient(x,y,0,x,y,r);g.addColorStop(0,c);g.addColorStop(1,'rgba(0,0,0,0)');b.fillStyle=g;b.fillRect(0,0,W,H);}
    }
    ctx.drawImage(bgCanvas,0,0);
  }

  // Nexus orb, matching the M2 decoding app: deep-blue sphere with two blurred white-blue clouds
  // drifting inside it (3.2 s / 4.1 s alternate). Phase shows only as a soft halo around it.
  function orb(ctx,x,y,r,phase,time){
    const t=time/1000,working=['thinking','retrieving','reasoning','preparing'].includes(phase),D=r*2,left=x-r,top=y-r;
    const halo=phase==='error'?'rgba(248,113,113,':working?'rgba(120,170,255,':phase==='speaking'?'rgba(140,200,255,':'rgba(60,110,255,';
    // A small, slow-breathing halo (~4 s cycle); speaking/thinking only brighten it slightly.
    const breath=0.5-0.5*Math.cos(t*Math.PI/2),haloBase=phase==='speaking'?0.24:working?0.2:0.12,pulse=haloBase+0.08*breath;
    const hg=ctx.createRadialGradient(x,y,r*0.95,x,y,r*1.35);hg.addColorStop(0,halo+pulse+')');hg.addColorStop(1,halo+'0)');ctx.fillStyle=hg;ctx.beginPath();ctx.arc(x,y,r*1.35,0,Math.PI*2);ctx.fill();
    if(working){ctx.lineWidth=Math.max(1.2,r*0.05);const a=t*0.9;ctx.strokeStyle='rgba(190,220,255,0.45)';ctx.beginPath();ctx.arc(x,y,r*1.16,a,a+1.2);ctx.stroke();}
    ctx.save();ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.clip();
    const base=ctx.createRadialGradient(left+D*0.32,top+D*0.22,0,left+D*0.32,top+D*0.22,D*0.95);
    base.addColorStop(0,'#3166ff');base.addColorStop(0.35,'#063ed1');base.addColorStop(0.65,'#002fa7');base.addColorStop(1,'#001b65');ctx.fillStyle=base;ctx.fillRect(left,top,D,D);
    const cloud=(cx,cy,dur,reverse,stops)=>{
      let c=(t/dur)%2;if(reverse)c=(c+1)%2;const tri=c<1?c:2-c,e=0.5-0.5*Math.cos(Math.PI*tri);
      const w=D*1.3,h=D*0.56,tx=(-0.12+0.42*e)*w,ty=(0.05-0.25*e)*h,rot=(-35+90*e)*Math.PI/180,sc=0.85+0.27*e;
      ctx.save();ctx.globalAlpha=0.95;ctx.translate(left+cx*D+tx,top+cy*D+ty);ctx.rotate(rot);ctx.scale(sc*w/2,sc*h/2);
      const g=ctx.createRadialGradient(0,0,0,0,0,1);stops.forEach(([o,col])=>g.addColorStop(o,col));ctx.fillStyle=g;ctx.beginPath();ctx.arc(0,0,1,0,Math.PI*2);ctx.fill();ctx.restore();
    };
    cloud(0.23,0.30,3.2,false,[[0,'#ffffff'],[0.36,'rgba(210,231,255,0.87)'],[0.69,'rgba(168,204,255,0.31)'],[1,'rgba(168,204,255,0)']]);
    cloud(0.75,0.84,4.1,true,[[0,'#ffffff'],[0.36,'rgba(220,234,255,0.69)'],[0.69,'rgba(128,184,255,0.31)'],[1,'rgba(128,184,255,0)']]);
    // inner light (top-left) and inner shadow (bottom-right)
    const hl=ctx.createRadialGradient(left+D*0.3,top+D*0.25,0,left+D*0.3,top+D*0.25,D*0.55);hl.addColorStop(0,'rgba(124,175,255,0.25)');hl.addColorStop(1,'rgba(124,175,255,0)');ctx.fillStyle=hl;ctx.fillRect(left,top,D,D);
    const sh=ctx.createRadialGradient(x,y,r*0.6,x,y,r);sh.addColorStop(0,'rgba(0,20,79,0)');sh.addColorStop(1,'rgba(0,20,79,0.45)');ctx.fillStyle=sh;ctx.fillRect(left,top,D,D);
    ctx.restore();
  }

  function header(ctx,s,time){
    const phase=s.phase||'listening';
    orb(ctx,72,60,26,phase,time);
    font(ctx,34,700);ctx.fillStyle=C.ink;ctx.fillText('Nexus',116,72);
    const pill=s.companyAccess?'公司本体 · 已连接':'公司本体 · 待核对';font(ctx,15,500);const pw=ctx.measureText(pill).width+34;
    rr(ctx,W-48-pw,38,pw,32,16);ctx.fillStyle=s.companyAccess?'rgba(52,211,153,0.12)':'rgba(148,163,184,0.12)';ctx.fill();
    ctx.fillStyle=s.companyAccess?C.emerald:C.slate;ctx.beginPath();ctx.arc(W-48-pw+16,54,4,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=s.companyAccess?'#a7f3d0':'#cbd5e1';ctx.fillText(pill,W-48-pw+26,59);
  }

  function titleBlock(ctx,title,x,y,w,time){
    if(!title)return 0;const a=appear(time,0,360);ctx.save();ctx.globalAlpha=a;
    const size=fitSize(ctx,title,w,44,24,700);font(ctx,size,700);ctx.fillStyle=C.ink;ctx.fillText(safe(title),x,y+size);
    ctx.fillStyle=grad(ctx,x,0,x+120,0);ctx.fillRect(x,y+size+12,72*a,3);ctx.restore();return size+30;
  }

  function points(ctx,s,x,y,w,h,time){
    const ps=(s.points||[]).map(p=>typeof p==='string'?{text:p}:p).filter(p=>p&&p.text);const ps3=s.title?ps.slice(0,3):ps.slice(-3);ps.length=0;ps.push(...ps3);if(!ps.length)return;
    const gap=16,ch=Math.min(150,(h-gap*(ps.length-1))/ps.length),size=34;
    ps.forEach((p,i)=>{
      const a=itemAppear(p.text,time),cy=y+i*(ch+gap)+(1-a)*18;ctx.save();ctx.globalAlpha=a;
      card(ctx,x,cy,w,ch,18);
      ctx.fillStyle=grad(ctx,x+24,cy+18,x+70,cy+64);rr(ctx,x+24,cy+ch/2-24,48,48,14);ctx.fill();
      font(ctx,24,700);ctx.fillStyle='#0b1020';ctx.textAlign='center';ctx.fillText(String(i+1),x+48,cy+ch/2+9);ctx.textAlign='left';
      let tx=x+96,tw=w-124;
      font(ctx,size,500);const lh=size+10,lines=clampLines(ctx,p.text,tw,Math.max(1,Math.floor((ch-(p.label?40:20))/lh)));
      const block=(p.label?30:0)+lines.length*lh-10,top=cy+(ch-block)/2;
      if(p.label){font(ctx,20,600);ctx.fillStyle='#a5b4fc';ctx.fillText(safe(p.label).slice(0,16),tx,top+18);}
      font(ctx,size,500);ctx.fillStyle=C.ink;lines.forEach((ln,j)=>ctx.fillText(ln,tx,top+(p.label?30:0)+size-4+j*lh));
      ctx.restore();
    });
  }

  function table(ctx,s,x,y,w,h,time,page){
    const cols=s.columns||[],rows=s.rows||[];if(!cols.length||!rows.length)return {pages:1};
    const head=58,rowH=Math.max(70,Math.min(84,Math.floor((h-head-24)/Math.max(1,rows.length)))),per=Math.max(1,Math.min(5,Math.floor((h-head-24)/rowH))),pages=Math.ceil(rows.length/per),p=((page%pages)+pages)%pages,shown=rows.slice(p*per,p*per+per);
    const widths=cols.map((c,i)=>{font(ctx,26);const longest=Math.max(ctx.measureText(safe(c)).width,...rows.map(r=>ctx.measureText(safe(r[i])).width));return Math.min(Math.max(longest,110),520);});
    const total=widths.reduce((a,b)=>a+b,0),scale=(w-32)/total,cw=widths.map(v=>v*scale);
    card(ctx,x,y,w,Math.min(h,head+shown.length*rowH+16),18);
    let cx=x+16;cols.forEach((c,i)=>{label(ctx,c,cx+12,y+38,cw[i]-24,24,600,'#c4b5fd');cx+=cw[i];});
    ctx.fillStyle=grad(ctx,x+16,0,x+w-16,0,'rgba(139,92,246,0.6)','rgba(34,211,238,0.6)');ctx.fillRect(x+16,y+head-2,w-32,1.5);
    shown.forEach((r,ri)=>{const a=appear(time,80+ri*60,300),ry=y+head+ri*rowH;ctx.save();ctx.globalAlpha=a;
      if(ri%2===1){ctx.fillStyle='rgba(255,255,255,0.025)';ctx.fillRect(x+16,ry,w-32,rowH);}
      let cx2=x+16;r.forEach((cell,ci)=>{if(ci>=cols.length)return;const n=Number(cell),isNum=cell!==''&&Number.isFinite(n);label(ctx,isNum?num(n):cell,isNum?cx2+cw[ci]-10:cx2+10,ry+rowH/2+9,cw[ci]-24,27,ci===0?600:400,ci===0?C.ink:'#cfd6ea',isNum?'right':'left');cx2+=cw[ci];});
      ctx.restore();});
    if(pages>1)label(ctx,`${p+1} / ${pages} · 共 ${rows.length} 行`,x+w,y+h-4,240,15,400,C.faint,'right');
    return {pages};
  }

  function nice(v){const e=Math.pow(10,Math.floor(Math.log10(v||1))),f=v/e;return (f<=1?1:f<=2?2:f<=2.5?2.5:f<=5?5:10)*e;}
  function axes(ctx,x,y,w,h,min,max){
    const step=nice((max-min||1)/4);min=Math.floor(min/step)*step;max=Math.ceil(max/step)*step;const n=Math.round((max-min)/step),span=max-min||1,py=v=>y+h-(v-min)/span*h;
    for(let i=0;i<=n;i++){const v=min+step*i,yy=py(v);ctx.strokeStyle=C.line;ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(x,yy);ctx.lineTo(x+w,yy);ctx.stroke();label(ctx,num(v),x-12,yy+6,64,18,400,C.faint,'right');}
    return py;
  }
  function bar(ctx,s,x,y,w,h,time){
    const data=(s.data||[]).filter(d=>Number.isFinite(Number(d.value)));if(!data.length)return;card(ctx,x,y,w,h,18);
    const L=x+84,T=y+48,B=y+h-56,Wd=w-120,min=Math.min(0,...data.map(d=>+d.value)),max=Math.max(0,...data.map(d=>+d.value))*1.08,py=axes(ctx,L,T,Wd,B-T,min,max),step=Wd/data.length,bw=Math.min(72,step*0.56);
    data.forEach((d,i)=>{const g=appear(time,100+i*90,600),cx=L+step*(i+.5),top=py(+d.value*g),base=py(0);
      ctx.fillStyle=grad(ctx,0,top,0,base,series[i%2?1:0],'rgba(34,211,238,0.35)');rr(ctx,cx-bw/2,Math.min(top,base),bw,Math.abs(base-top),10);ctx.fill();
      ctx.save();ctx.globalAlpha=g;label(ctx,num(d.value),cx,Math.min(top,base)-14,step-6,28,700,C.ink,'center');ctx.restore();
      label(ctx,d.label,cx,B+36,step-8,22,500,C.sub,'center');});
  }
  function line(ctx,s,x,y,w,h,time){
    const data=(s.data||[]).filter(d=>Number.isFinite(Number(d.value)));if(data.length<2)return bar(ctx,s,x,y,w,h,time);card(ctx,x,y,w,h,18);
    const L=x+84,T=y+40,B=y+h-56,Wd=w-120,vals=data.map(d=>+d.value),pad=(Math.max(...vals)-Math.min(...vals))*0.15||1,min=Math.min(...vals)-pad,max=Math.max(...vals)+pad,py=axes(ctx,L,T,Wd,B-T,min,max),step=Wd/(data.length-1);
    const pts=data.map((d,i)=>({x:L+step*i,y:py(+d.value),d})),prog=appear(time,100,900),upto=prog*(pts.length-1);
    const area=ctx.createLinearGradient(0,T,0,B);area.addColorStop(0,'rgba(139,92,246,0.35)');area.addColorStop(1,'rgba(34,211,238,0)');
    ctx.beginPath();ctx.moveTo(pts[0].x,B);pts.forEach((p,i)=>{if(i<=upto)ctx.lineTo(p.x,p.y);});const li=Math.floor(upto),f=upto-li;if(li<pts.length-1){const a=pts[li],b=pts[li+1];ctx.lineTo(a.x+(b.x-a.x)*f,a.y+(b.y-a.y)*f);ctx.lineTo(a.x+(b.x-a.x)*f,B);}else ctx.lineTo(pts[pts.length-1].x,B);ctx.closePath();ctx.fillStyle=area;ctx.fill();
    ctx.beginPath();pts.forEach((p,i)=>{if(i<=upto)i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y);});if(li<pts.length-1){const a=pts[li],b=pts[li+1];ctx.lineTo(a.x+(b.x-a.x)*f,a.y+(b.y-a.y)*f);}
    ctx.strokeStyle=grad(ctx,L,0,L+Wd,0);ctx.lineWidth=4;ctx.lineJoin='round';ctx.stroke();
    pts.forEach((p,i)=>{if(i>upto+0.01)return;ctx.fillStyle=C.bg;ctx.beginPath();ctx.arc(p.x,p.y,7,0,Math.PI*2);ctx.fill();ctx.strokeStyle=C.cyan;ctx.lineWidth=3;ctx.stroke();label(ctx,num(p.d.value),p.x,p.y-18,step||120,24,600,C.ink,'center');label(ctx,p.d.label,p.x,B+36,Math.max(60,step-6),21,500,C.sub,'center');});
  }
  function pie(ctx,s,x,y,w,h,time){
    const data=(s.data||[]).filter(d=>+d.value>0);if(!data.length)return;card(ctx,x,y,w,h,18);
    const total=data.reduce((a,d)=>a+ +d.value,0),r=Math.min(h*0.38,w*0.2),cx=x+40+r+20,cy=y+h/2,prog=appear(time,80,800);let a0=-Math.PI/2;
    data.forEach((d,i)=>{const a1=a0+(+d.value/total)*Math.PI*2*prog;ctx.beginPath();ctx.arc(cx,cy,r,a0+0.012,Math.max(a0+0.012,a1-0.012));ctx.arc(cx,cy,r*0.62,Math.max(a0+0.012,a1-0.012),a0+0.012,true);ctx.closePath();ctx.fillStyle=series[i%series.length];ctx.fill();a0=a1;});
    label(ctx,num(total),cx,cy+6,r*1.1,30,700,C.ink,'center');label(ctx,s.unit||'合计',cx,cy+34,r,15,400,C.sub,'center');
    const lx=cx+r+70,lw=x+w-lx-30,rowH=Math.min(66,(h-60)/data.length);
    data.forEach((d,i)=>{const a=appear(time,200+i*100),ly=y+40+i*rowH+rowH/2;ctx.save();ctx.globalAlpha=a;ctx.fillStyle=series[i%series.length];rr(ctx,lx,ly-8,14,14,4);ctx.fill();
      label(ctx,d.label,lx+30,ly+8,lw*0.55,26,500,C.ink);label(ctx,`${num(d.value)} · ${(+d.value/total*100).toFixed(1)}%`,x+w-30,ly+8,lw*0.42,24,400,C.sub,'right');ctx.restore();});
  }

  // Gantt: tasks [{name, owner, start, end, progress(0-1), status: done|in_progress|at_risk|todo, milestone}]
  function gantt(ctx,s,x,y,w,h,time,page){
    const parse=v=>{const t=Date.parse(String(v||'').length===10?v+'T00:00:00+08:00':v);return Number.isFinite(t)?t:null;};
    const tasks=(s.tasks||[]).map(t=>({...t,s:parse(t.start),e:parse(t.end)??parse(t.start)})).filter(t=>t.s!==null);if(!tasks.length)return {pages:1};
    card(ctx,x,y,w,h,18);
    const nameW=Math.min(400,w*0.34),L=x+nameW+24,R=x+w-28,T=y+70,rowH=Math.max(64,Math.min(84,Math.floor((h-90)/Math.max(1,tasks.length)))),per=Math.max(1,Math.min(6,Math.floor((h-90)/rowH))),pages=Math.ceil(tasks.length/per),p=((page%pages)+pages)%pages,shown=tasks.slice(p*per,p*per+per);
    const day=86400000;let min=Math.min(...tasks.map(t=>t.s)),max=Math.max(...tasks.map(t=>t.e));min-=day;max+=day*2;const span=max-min,px=t=>L+(t-min)/span*(R-L);
    const days=span/day,stepDays=days<=16?1:days<=45?7:days<=120?14:30;
    for(let t=Math.ceil(min/day)*day;t<=max;t+=day*stepDays){const xx=px(t);ctx.strokeStyle=C.line;ctx.beginPath();ctx.moveTo(xx,T-10);ctx.lineTo(xx,y+h-18);ctx.stroke();const d=new Date(t+8*3600000);label(ctx,`${d.getUTCMonth()+1}/${d.getUTCDate()}`,xx,y+44,80,20,500,C.sub,'center');}
    const color=st=>st==='done'?[C.emerald,'#6ee7b7']:st==='at_risk'?[C.amber,'#fcd34d']:st==='todo'?[C.slate,'#94a3b8']:[C.violet,C.cyan];
    shown.forEach((t,i)=>{const a=appear(time,100+i*80,500),ry=T+i*rowH;
      if(i%2===0){ctx.fillStyle='rgba(255,255,255,0.02)';ctx.fillRect(x+12,ry-4,w-24,rowH);}
      label(ctx,t.name,x+24,ry+(t.owner?rowH/2-2:rowH/2+8),nameW-10,25,600,C.ink);if(t.owner)label(ctx,t.owner,x+24,ry+rowH/2+24,nameW-10,19,400,C.sub);
      const [c1,c2]=color(t.status),x0=px(t.s),x1=Math.max(px(t.e),x0+8),bw=(x1-x0)*a;
      if(t.milestone){ctx.save();ctx.translate(x0,ry+rowH/2);ctx.rotate(Math.PI/4);ctx.fillStyle=c1;ctx.fillRect(-8,-8,16,16);ctx.restore();return;}
      const by=ry+rowH/2-15;rr(ctx,x0,by,bw,30,9);ctx.fillStyle='rgba(255,255,255,0.08)';ctx.fill();
      const prog=Math.max(0,Math.min(1,Number(t.progress)||0));if(prog>0){rr(ctx,x0,by,bw*prog,30,9);ctx.fillStyle=grad(ctx,x0,0,x1,0,c1,c2);ctx.fill();}
      else{rr(ctx,x0,by,bw,30,9);ctx.strokeStyle=c1;ctx.lineWidth=1.5;ctx.stroke();}
      if(bw>60)label(ctx,prog?`${Math.round(prog*100)}%`:(t.status==='todo'?'未开始':''),x0+12,by+20,bw-16,15,700,prog?'#0b1020':C.sub);
    });
    const now=Date.now();if(now>min&&now<max){const nx=px(now);ctx.setLineDash([5,5]);ctx.strokeStyle=C.rose;ctx.lineWidth=1.5;ctx.beginPath();ctx.moveTo(nx,T-14);ctx.lineTo(nx,y+h-18);ctx.stroke();ctx.setLineDash([]);
      rr(ctx,nx-22,T-34,44,20,10);ctx.fillStyle='rgba(248,113,113,0.2)';ctx.fill();label(ctx,'今天',nx,T-19,40,12,600,'#fecaca','center');}
    if(pages>1)label(ctx,`${p+1} / ${pages}`,x+w-20,y+h-6,120,14,400,C.faint,'right');
    return {pages};
  }

  function grid(ctx,s,x,y,w,h,time){
    const xs=s.xs||[],ys=s.ys||[],vals=s.values||[];if(!xs.length||!ys.length)return;card(ctx,x,y,w,h,18);
    const cw=(w-32)/(xs.length+1),rh=(h-32)/(ys.length+1),size=Math.min(22,Math.max(12,cw/4.8)),ox=x+16,oy=y+16;
    xs.forEach((v,c)=>label(ctx,v,ox+(c+1.5)*cw,oy+rh*.62,cw-8,size,600,'#c4b5fd','center'));
    ys.forEach((v,r)=>label(ctx,v,ox+cw*.5,oy+(r+1.62)*rh,cw-8,size,600,'#c4b5fd','center'));
    vals.forEach((row,r)=>row.forEach((v,c)=>{if(v===null||v===undefined)return;const a=appear(time,(r+c)*25,300);ctx.save();ctx.globalAlpha=a;const cx=ox+(c+1)*cw,cy=oy+(r+1)*rh;
      rr(ctx,cx+2,cy+2,cw-4,rh-4,6);ctx.fillStyle=(r+c)%2?'rgba(139,92,246,0.10)':'rgba(34,211,238,0.08)';ctx.fill();
      const text=String(s.expression||'').replaceAll(' ','')==='x*y'?`${xs[c]}×${ys[r]}=${num(v)}`:num(v);label(ctx,text,cx+cw/2,cy+rh*.62,cw-10,size,500,C.ink,'center');ctx.restore();}));
  }

  function stats(ctx,s,x,y,w,h,time){
    const data=(s.data||[]).slice(0,4);if(!data.length)return;const gap=18,cw=(w-gap*(data.length-1))/data.length,ch=Math.min(h,260);
    data.forEach((d,i)=>{const a=appear(time,100+i*120),cx=x+i*(cw+gap),cy=y+(1-a)*16;ctx.save();ctx.globalAlpha=a;card(ctx,cx,cy,cw,ch,22);
      const vs=fitSize(ctx,d.value,cw-48,ch>200?84:56,28,800);font(ctx,vs,800);ctx.fillStyle=grad(ctx,cx+24,0,cx+cw-24,0,'#a78bfa','#67e8f9');ctx.fillText(safe(d.value),cx+28,cy+ch*0.5+vs*0.32);
      label(ctx,d.label,cx+28,cy+ch*0.5+vs*0.32+42,cw-56,26,600,C.ink);if(d.note)label(ctx,d.note,cx+28,cy+ch*0.5+vs*0.32+76,cw-56,19,400,C.sub);ctx.restore();});
  }

  function skeleton(ctx,x,y,w,h,time){
    const t=time/1000;for(let i=0;i<3;i++){const cy=y+i*(h/3);card(ctx,x,cy,w,h/3-16,18);
      const sh=ctx.createLinearGradient(x+((t*500+i*180)%(w+400))-400,0,x+((t*500+i*180)%(w+400)),0);sh.addColorStop(0,'rgba(255,255,255,0)');sh.addColorStop(0.5,'rgba(255,255,255,0.06)');sh.addColorStop(1,'rgba(255,255,255,0)');
      ctx.fillStyle='rgba(255,255,255,0.06)';rr(ctx,x+24,cy+28,38,38,12);ctx.fill();rr(ctx,x+82,cy+30,w*(0.55-i*0.1),16,8);ctx.fill();rr(ctx,x+82,cy+58,w*(0.35+i*0.05),14,7);ctx.fill();
      ctx.fillStyle=sh;ctx.fillRect(x,cy,w,h/3-16);}
  }

  function idle(ctx,s,time){
    const t=time/1000,cx=W/2,cy=330;
    for(let i=0;i<3;i++){const r=96+i*44+4*Math.sin(t*0.6+i);ctx.strokeStyle=`rgba(139,92,246,${0.14-i*0.04})`;ctx.lineWidth=1.5;ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);ctx.stroke();}
    orb(ctx,cx,cy,64,s.phase||'listening',time);
    const main=s.phase==='hearing'?'我在，继续说。':['thinking','retrieving','reasoning'].includes(s.phase)?'正在把信息连起来…':'一起听会，一起思考。';
    label(ctx,main,cx,cy+170,1000,48,600,C.ink,'center');
    label(ctx,s.question||'叫我 Nexus，随时接话',cx,cy+222,1100,28,400,C.sub,'center');
  }

  function content(ctx,s,x,y,w,h,time,page){
    const k=s.kind||'points';
    if(k==='table')return table(ctx,s,x,y,w,h,time,page);
    if(k==='bar'){bar(ctx,s,x,y,w,h,time);return {pages:1};}
    if(k==='line'){line(ctx,s,x,y,w,h,time);return {pages:1};}
    if(k==='pie'){pie(ctx,s,x,y,w,h,time);return {pages:1};}
    if(k==='gantt')return gantt(ctx,s,x,y,w,h,time,page);
    if(k==='grid'){grid(ctx,s,x,y,w,h,time);return {pages:1};}
    if(k==='stats'){stats(ctx,s,x,y,w,h,time);return {pages:1};}
    points(ctx,s,x,y,w,h,time);return {pages:1};
  }
  function hasContent(s){const k=s.kind||'points';return k==='scene'?(s.panels||[]).length>0:k==='points'?(s.points||[]).length>0:k==='table'?(s.rows||[]).length>0:k==='gantt'?(s.tasks||[]).length>0:k==='grid'?(s.values||[]).length>0:(s.data||[]).length>0;}

  function draw(ctx,state={},time=0,options={}){
    const s=state||{},k=keyOf(s);if(k!==contentKey){contentKey=k;revAt=time;if(itemSeen.size>40)itemSeen=new Map();}
    // Once a board has settled, freeze the orb too, so the frame is fully static and the encoder sharpens it.
    const settled=hasContent(s)&&since(time)>1500;
    background(ctx);header(ctx,s,settled?revAt+1500:time);
    const top=124,page=options.page??Math.floor(since(time)/9000),working=['thinking','retrieving','reasoning','preparing'].includes(s.phase);
    let pagination={pages:1};
    if(hasContent(s)){
      const tb=titleBlock(ctx,s.title,48,top,1184,time),y=top+tb+(s.title?8:0),h=H-36-y;
      if(s.kind==='scene'){const ps=s.panels.slice(0,2),gap=18,w=(1184-gap)/ps.length;ps.forEach((p,i)=>{label(ctx,p.title||'',48+i*(w+gap)+4,y+24,w-8,24,600,C.sub);content(ctx,p,48+i*(w+gap),y+40,w,h-40,time,page);});}
      else pagination=content(ctx,s,48,y,1184,h,time,page);
      if(s.caption)label(ctx,s.caption,48,H-12,1184,18,400,C.sub);
    }else if(working){titleBlock(ctx,'正在思考',48,top,1184,time);skeleton(ctx,48,top+64,1184,H-36-top-64,time);}
    else idle(ctx,s,time);
    return pagination;
  }
  window.NexusMeetingBoard={draw};
})();
