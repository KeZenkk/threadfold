// No expression evaluator, filesystem, network, timezone or locale lookup.
const operations=new Map([['add',(a,b)=>a+b],['subtract',(a,b)=>a-b],
  ['multiply',(a,b)=>a*b],['divide',(a,b)=>a/b]]);
const samples=new Map([['reef',62],['lunar',17],['spruce',41]]);
const number={type:'number',minimum:-1e9,maximum:1e9};
const allowed=x=>Number.isFinite(x)&&Math.abs(x)<=1e9;
const exact=(a,keys)=>!!a && typeof a==='object'&&!Array.isArray(a)&&
  Object.keys(a).length===keys.length && keys.every(k=>Object.hasOwn(a,k));
const tools=new Map([
  ['calculator',{
    description:'Calculate a single operation on two numbers. Division by zero and unsafe magnitudes return an error.',
    properties:{op:{type:'string',enum:[...operations.keys()]},a:number,b:number},
    valid:({op,a,b})=>operations.has(op)&&allowed(a)&&allowed(b),
    evaluate({op,a,b}) {
      if (op==='divide' && b===0) return 'DIVISION_BY_ZERO';
      const result=operations.get(op)(a,b);
      return Number.isFinite(result)&&Math.abs(result)<=Number.MAX_SAFE_INTEGER ? result : 'OUT_OF_RANGE';
    }
  }],
  ['current_time',{
    description:'Current time from the host clock in UTC (ISO 8601). No arguments.',
    properties:{},valid:()=>true,evaluate:()=>new Date().toISOString(),
  }],
  ['sample_lookup',{
    description:'Return an integer from the built-in synthetic data set by key.',
    properties:{key:{type:'string',enum:[...samples.keys()]}},
    valid:({key})=>samples.has(key),evaluate:({key})=>samples.get(key),
  }],
]);
export const isExperienceTool=name=>tools.has(name);
export function experienceReaders() {
  return Array.from(tools,([name,tool])=>{
    const required=Object.keys(tool.properties);
    return {name,description:tool.description,
      parameters:{type:'object',properties:structuredClone(tool.properties),required,additionalProperties:false},
      read(args) {
        if (!exact(args,required)||!tool.valid(args)) throw Error('INVALID_TOOL_RUN');
        return JSON.stringify({result:tool.evaluate(args)});
      }};
  });
}
// Validate persisted cards on both the write and read paths. No opaque results.
export function validExperienceCard(c) {
  const tool=tools.get(c.name);
  if (!tool || typeof c.key!=='string' || c.key.length>128 || c.service!==undefined) return false;
  let args;
  try { args=JSON.parse(c.key); } catch {return false;}
  if (!exact(args,Object.keys(tool.properties)) || !tool.valid(args) || JSON.stringify(args)!==c.key) return false;
  if (c.state!=='ok') return !Object.hasOwn(c,'value');
  if (c.name!=='current_time') return c.value===tool.evaluate(args);
  return typeof c.value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(c.value) &&
    Number.isFinite(Date.parse(c.value)) && new Date(c.value).toISOString()===c.value;
}
