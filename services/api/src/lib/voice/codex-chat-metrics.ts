const COUNT_FIELDS={inputTokens:"input_count",outputTokens:"output_count",cachedInputTokens:"cached_input_count",reasoningOutputTokens:"reasoning_output_count",totalTokens:"total_count"} as const;
/** Preserve numeric usage while the general audit redactor continues rejecting credential keys. */
export function codexAccountCounts(value:unknown):Record<string,number>{
  if(!value||typeof value!=="object"||Array.isArray(value))return {};
  const result:Record<string,number>={};
  for(const [field,name] of Object.entries(COUNT_FIELDS)){
    const count=(value as Record<string,unknown>)[field];
    if(typeof count==="number"&&Number.isSafeInteger(count)&&count>=0)result[name]=count;
  }
  return result;
}
