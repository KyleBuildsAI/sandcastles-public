import {z} from "zod";
import {query} from "../db.js";
import {CODEX_CHAT_MODEL,CODEX_CHAT_MODELS} from "./codex-chat-driver.js";
export const ConversationSettingsSchema=z.object({backend:z.enum(["registry","codex_account"]),share_private_context:z.boolean(),codex_model:z.enum(CODEX_CHAT_MODELS).default(CODEX_CHAT_MODEL)}).strict();
export type ConversationSettings=z.infer<typeof ConversationSettingsSchema>;
export class ConversationSettingsError extends Error {}
export async function getConversationSettings(execute:typeof query=query):Promise<ConversationSettings>{
  const result=await execute<{settings:unknown}>("SELECT prefs->'sandy_conversation' AS settings FROM user_preferences WHERE id=1");
  const value=result.rows[0]?.settings;if(value===null||value===undefined)return {backend:"registry",share_private_context:false,codex_model:CODEX_CHAT_MODEL};
  const parsed=ConversationSettingsSchema.safeParse(value);if(!parsed.success)throw Error("Stored conversation settings are invalid");return parsed.data;
}
export function conversationSettingsView(settings:ConversationSettings){
  return {settings,model:settings.backend==="codex_account"?settings.codex_model:null,
    uses_internet:settings.backend==="codex_account",billing:settings.backend==="codex_account"?"Codex account allowance; API dollars not reported":"Configured model provider"};
}
export async function saveConversationSettings(input:unknown,execute:typeof query=query):Promise<ConversationSettings>{
  const parsed=ConversationSettingsSchema.safeParse(input);if(!parsed.success)throw new ConversationSettingsError("Choose a supported conversation source and whether saved context may be included.");
  // Cached older controls send only source/context. Preserve a selected model
  // instead of silently resetting it to the compatibility default.
  const result=await execute<{settings:unknown}>(`INSERT INTO user_preferences(id,prefs) VALUES(1,jsonb_build_object('sandy_conversation',$1::jsonb))
    ON CONFLICT(id) DO UPDATE SET prefs=jsonb_set(user_preferences.prefs,'{sandy_conversation}',
      $1::jsonb || CASE WHEN $2::boolean THEN '{}'::jsonb ELSE jsonb_build_object('codex_model',
        COALESCE(user_preferences.prefs#>>'{sandy_conversation,codex_model}',$3::text)) END,true),updated_at=now()
    RETURNING prefs->'sandy_conversation' AS settings`,[JSON.stringify(parsed.data),Object.hasOwn(input as object,"codex_model"),CODEX_CHAT_MODEL]);
  return ConversationSettingsSchema.parse(result.rows[0]?.settings);
}
