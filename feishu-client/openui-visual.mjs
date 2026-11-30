import {createStreamingParser} from './vendor/openui-parser.mjs';
// Only a data-only component catalog is exposed. No queries, mutations, actions,
// arbitrary HTML, scripts or dynamic expression evaluation are registered.
process.env.OPENUI_TELEMETRY_DISABLED='1';
const components={Scene:['title','panels'],Grid:['title','expression','x','y','triangle','focus'],Table:['title','columns','rows'],Bar:['title','unit','period','data'],Line:['title','unit','period','data'],Pie:['title','unit','period','data'],Points:['title','points']};
const schema={$defs:Object.fromEntries(Object.entries(components).map(([name,fields])=>[name,{type:'object',properties:Object.fromEntries(fields.map(field=>[field,{}]))}])),properties:Object.fromEntries(Object.keys(components).map(name=>[name,{}]))};
function convert(node,depth=0){
  if(!node||node.type!=='element'||node.hasDynamicProps!==false||depth>1||!components[node.typeName])return null;
  const p=node.props;
  if(node.typeName==='Scene'){
    if(depth||!Array.isArray(p.panels)||p.panels.length>4)return null;
    const panels=p.panels.map(n=>convert(n,depth+1)).filter(Boolean);
    return panels.length===1?panels[0]:panels.length>=2?{kind:'scene',title:p.title,panels}:null;
  }
  if(node.partial)return null;
  if(node.typeName==='Grid'){
    if(!Array.isArray(p.x)||p.x.length!==3||!Array.isArray(p.y)||p.y.length!==3)return null;
    const axis=a=>({start:a[0],step:a[1],count:a[2]});
    return {kind:'grid',title:p.title,expression:p.expression,x:axis(p.x),y:axis(p.y),triangle:p.triangle,focus:p.focus};
  }
  return {...p,kind:node.typeName.toLowerCase()};
}
export function openUIStream(){
  const parser=createStreamingParser(schema);let length=0;
  return {push(code){
    if(typeof code!=='string'||(length+=code.length)>24000||code.length>12000)throw Error('OpenUI program too large');
    const result=parser.push(code+'\n');
    if(result.queryStatements?.length||result.mutationStatements?.length||Object.keys(result.stateDeclarations||{}).length)throw Error('Only static presentation components are allowed');
    return convert(result.root);
  }};
}
