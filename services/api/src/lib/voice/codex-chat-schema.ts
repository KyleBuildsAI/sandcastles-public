import type {ProviderAction} from "./action-provider.js";
export function codexDecisionSchema(actions:ProviderAction[]):Record<string,unknown>{
  const variants=actions.map(action=>{
    const properties=Object.fromEntries(Object.entries(action.args_schema.properties).map(([key,property])=>[
      key,action.args_schema.required.includes(key)?property:{...property,type:[property.type,"null"],...(property.enum?{enum:[...property.enum,null]}:{})},
    ]));
    return {type:"object",additionalProperties:false,properties:{name:{type:"string",enum:[action.name]},args:{
      type:"object",additionalProperties:false,properties,required:Object.keys(properties),
    }},required:["name","args"]};
  });
  return {type:"object",additionalProperties:false,properties:{
    intent:{type:"string",enum:["answer","job","action","clarify","search"]},target_project:{type:["string","null"]},
    worker:{type:"string",enum:["codex","claude"]},prompt:{type:"string"},risk_level:{type:"string",enum:["low","medium","high"]},speech:{type:"string"},
    action:variants.length?{anyOf:[{type:"null"},...variants]}:{type:"null"},
    heard:{type:"string",enum:["clear","unclear","not_for_me"]},
  },required:["intent","target_project","worker","prompt","risk_level","speech","action","heard"]};
}
export function normalizeCodexDecision(raw:string,actions:ProviderAction[]):string {
  let value:any;try{value=JSON.parse(raw);}catch{return raw;}
  const action=actions.find(a=>a.name===value?.action?.name),args=value?.action?.args;
  if(action&&args&&typeof args==="object"&&!Array.isArray(args)){
    for(const key of Object.keys(args))if(args[key]===null&&Object.hasOwn(action.args_schema.properties,key)&&!action.args_schema.required.includes(key))delete args[key];
  }
  return JSON.stringify(value);
}
