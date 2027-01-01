// Resolve collisions before handing tools to Pi. Never pick a package by directory order.
export async function selectPackages(pins,reserved,load) {
  const taken=new Set(reserved), owners=new Map(), groups=[], rejected=[];
  for(const pin of pins){
    try {
      const readers=await load(pin);
      const names=readers.map(r=>r.name);
      if(!names.length || new Set(names).size!==names.length || names.some(n=>taken.has(n))) throw Error('PI_TOOL_CONFLICT');
      groups.push({pin,readers});
      for(const name of names) owners.set(name,(owners.get(name)??0)+1);
    } catch(e){rejected.push({id:pin.id,reason:e?.message==='PI_TOOL_CONFLICT'?'conflict':'unavailable'});}
  }
  const readers=[];
  for(const group of groups){
    if(group.readers.some(r=>owners.get(r.name)>1)) rejected.push({id:group.pin.id,reason:'conflict'});
    else readers.push(...group.readers);
  }
  return {readers,rejected};
}
