// A bounded arithmetic grammar, not eval or executable model-generated code.
export function arithmetic(expression){
  if(typeof expression!=='string'||expression.length>80)throw Error('Invalid expression');
  const input=expression.replaceAll('×','*').replaceAll('÷','/'),tokens=input.match(/\d+(?:\.\d+)?|[xy()+*/^%\-]/g)||[];
  if(tokens.join('')!==input.replace(/\s/g,'')||tokens.length>64)throw Error('Invalid expression');
  let at=0;
  const primary=(depth=0)=>{
    if(depth>16)throw Error('Expression too deep');
    const token=tokens[at++];
    if(token==='+'||token==='-'){const node=primary(depth+1);return (x,y)=>(token==='-'?-1:1)*node(x,y);}
    if(token==='('){const node=sum(depth+1);if(tokens[at++]!==')')throw Error('Missing parenthesis');return node;}
    if(token==='x')return x=>x;if(token==='y')return (x,y)=>y;
    if(!token||!/^\d/.test(token)||Number(token)>1e6)throw Error('Invalid operand');
    return ()=>Number(token);
  };
  const power=depth=>{const a=primary(depth);if(tokens[at]!=='^')return a;at++;const b=power(depth+1);return (x,y)=>{const exponent=b(x,y);if(Math.abs(exponent)>12)throw Error('Exponent too large');return a(x,y)**exponent;};};
  const product=depth=>{let a=power(depth);while(['*','/','%'].includes(tokens[at])){const op=tokens[at++],left=a,b=power(depth);a=(x,y)=>op==='*'?left(x,y)*b(x,y):op==='/'?left(x,y)/b(x,y):left(x,y)%b(x,y);}return a;};
  const sum=depth=>{let a=product(depth);while(['+','-'].includes(tokens[at])){const op=tokens[at++],left=a,b=product(depth);a=(x,y)=>op==='+'?left(x,y)+b(x,y):left(x,y)-b(x,y);}return a;};
  const calculate=sum(0);if(at!==tokens.length)throw Error('Unexpected token');
  return (x,y)=>{const value=calculate(x,y);if(!Number.isFinite(value)||Math.abs(value)>1e15)throw Error('Invalid result');return Number(value.toPrecision(10));};
}
function axis(value){
  if(!value||!Number.isFinite(value.start)||!Number.isFinite(value.step)||!Number.isInteger(value.count)||value.count<1||value.count>12||Math.abs(value.start)>1e6||Math.abs(value.step)>1e6)throw Error('Invalid axis');
  return Array.from({length:value.count},(_,i)=>Number((value.start+i*value.step).toPrecision(10)));
}
export function computedGrid(candidate){
  try{
    const calculate=arithmetic(candidate.expression),xs=axis(candidate.x),ys=axis(candidate.y),triangle=candidate.triangle===true;
    const values=ys.map(y=>xs.map(x=>triangle&&x>y?null:calculate(x,y)));
    const focus=candidate.focus&&Number.isInteger(candidate.focus.column)&&Number.isInteger(candidate.focus.row)&&candidate.focus.column>=0&&candidate.focus.column<xs.length&&candidate.focus.row>=0&&candidate.focus.row<ys.length?candidate.focus:null;
    return {kind:'grid',expression:candidate.expression,xs,ys,values,triangle,focus,provenance:'calculation',caption:candidate.expression.replaceAll('*',' × ').replaceAll('/',' ÷ ')+' · 程序计算'};
  }catch{return null;}
}
