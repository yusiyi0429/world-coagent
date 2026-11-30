// Fast path only for an explicit, fully specified mathematical table. This is a
// deterministic tool, not a keyword-based choice of business reasoning effort.
export function explicitMathTable(question){
  if(typeof question!=='string'||question.length>180)return null;
  const q=question.replace(/[\s，,。.!！?？、]/g,'');
  const match=q.match(/^(?:(?:请|给我|帮我|请你|画|做|生成|展示|显示|渲染|一张|一个|一下|出|来|个|把))*((?:九九乘法表)|(?:(\d{1,2})到(\d{1,2})的?(加法表|乘法表)))(?:(?:出来|完整矩阵|完整|显示|三角形|只要一句话|只用一句话|不用读全部格子|不要逐格念|不要逐项念|不需要解释|就行|即可|的|吧))*$/);
  if(!match)return null;
  const isNine=match[1]==='九九乘法表',start=isNine?1:Number(match[2]),end=isNine?9:Number(match[3]),count=end-start+1;
  if(start<0||end>12||count<1||count>12)return null;
  const operation=isNine?'乘法表':match[4],title=isNine?'九九乘法表':`${start}到${end}的${operation}`;
  return {text:`${title}，结果在画面上。`,board:{kind:'grid',title,expression:operation==='加法表'?'x+y':'x*y',x:{start,step:1,count},y:{start,step:1,count},triangle:isNine&&!q.includes('完整')}};
}
