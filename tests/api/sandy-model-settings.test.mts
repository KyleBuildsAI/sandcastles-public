import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getConversationSettings,saveConversationSettings} from '../../services/api/src/lib/voice/conversation-backend.js';
import pool from '../../services/api/src/lib/db.js';
test('PostgreSQL preserves omitted model choices atomically and keeps unrelated preferences',{skip:process.env.SANDY_MODEL_SETTINGS_DB_TEST!=='1'},async()=>{
 const client=await pool.connect(),execute=client.query.bind(client) as any;
 try{
  await client.query('BEGIN');
  // PostgreSQL resolves this private temporary table before the production table.
  await client.query('CREATE TEMP TABLE user_preferences (id integer PRIMARY KEY,prefs jsonb NOT NULL,updated_at timestamptz DEFAULT now()) ON COMMIT DROP');
  assert.equal((await getConversationSettings(execute)).codex_model,'gpt-6.1-sol');
  const created=await saveConversationSettings({backend:'codex_account',share_private_context:false},execute);assert.equal(created.codex_model,'gpt-6.1-sol');
  await client.query(`UPDATE user_preferences SET prefs=prefs || '{"unrelated":{"keep":true}}'::jsonb`);
  await saveConversationSettings({backend:'codex_account',share_private_context:true,codex_model:'gpt-6-luna'},execute);
  const legacy=await saveConversationSettings({backend:'registry',share_private_context:false},execute);assert.equal(legacy.codex_model,'gpt-6-luna');
  const stored=await client.query('SELECT prefs FROM user_preferences WHERE id=1');assert.deepEqual(stored.rows[0].prefs.unrelated,{keep:true});
  assert.equal((await saveConversationSettings({backend:'codex_account',share_private_context:true,codex_model:'gpt-6.1-sol'},execute)).codex_model,'gpt-6.1-sol');
  await assert.rejects(saveConversationSettings({backend:'codex_account',share_private_context:true,codex_model:'gpt-6-astra'},execute));
  await client.query('ROLLBACK');
 }finally{await client.query('ROLLBACK');client.release();await pool.end();}
});
