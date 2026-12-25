import { test } from "node:test";
import assert from "node:assert/strict";
import type { query } from "../lib/db.js";
import { voiceConversationHistory } from "../lib/voice/conversation-history.js";

test("conversation history is session/source scoped, durable, bounded and redacted",async()=>{
  let calls=0;
  const execute=(async(sql:string,params:unknown[])=>{
    calls++;
    assert.deepEqual(params,["dashboard","a-session"]);
    assert.match(sql,/reply.source=\$1 AND reply.session_id=\$2/);
    assert.doesNotMatch(sql,/interval '30 minutes'/);
    assert.match(sql,/LIMIT 12/);
    assert.match(sql,/reply.event='outcome'/);
    return {rows:[{user_text:"My cat is Maple",assistant_text:"Hello Maple"},{user_text:"password=private-value",assistant_text:"A previous answer"}]};
  }) as unknown as typeof query;
  const messages=await voiceConversationHistory({source:"dashboard",session_id:"a-session"},execute);
  assert.equal(calls,1);
  assert.deepEqual(messages.map(m=>m.role),["user","assistant","user","assistant"]);
  assert.equal(messages[0].content,"[redacted]");
  assert.equal(messages.at(-1)!.content,"Hello Maple");
  assert.deepEqual(await voiceConversationHistory({source:"ha"},execute),[]);
  assert.equal(calls,1);
});
