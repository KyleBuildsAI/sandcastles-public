-- migrate-124-apps: App Hub / Launchpad.
-- One row per launchable "app tile". kind ∈ (external, internal, widget, build):
--   external → open `url` in a new tab
--   internal → navigate to dashboard `route`
--   widget   → launch built widget `ref_id` (widgets.id) in the in-app runtime
--   build    → launch SandBar design `ref_id` (sandbar_designs.id) HTML
CREATE TABLE IF NOT EXISTS apps (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL,
  description    TEXT,
  category       TEXT NOT NULL DEFAULT 'Other',
  kind           TEXT NOT NULL DEFAULT 'external'
                   CHECK (kind IN ('external','internal','widget','build')),
  url            TEXT,          -- external
  route          TEXT,          -- internal (dashboard route)
  ref_id         UUID,          -- widget / build id
  icon           TEXT,          -- emoji (or lucide name) shown on the tile
  color          TEXT,          -- optional accent override
  favorite       BOOLEAN NOT NULL DEFAULT false,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  open_count     INTEGER NOT NULL DEFAULT 0,
  last_opened_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_apps_favorite ON apps(favorite);
CREATE INDEX IF NOT EXISTS idx_apps_sort ON apps(sort_order);

-- Seed internal tool tiles + a curated external catalog so the hub is useful on
-- day one. Only seeds when the table is empty, so re-running is safe.
INSERT INTO apps (name, description, category, kind, route, url, icon, favorite, sort_order)
SELECT * FROM (VALUES
  -- internal SandCastles tools
  ('SandBar Design','Design & build websites and apps','Create','internal','/sandbar-design',NULL,'🏖️',true,0),
  ('Widgets','Build sandboxed mini-apps','Create','internal','/widgets',NULL,'🧩',true,1),
  ('Terminal','In-browser shell','Tools','internal','/terminal',NULL,'⌨️',false,2),
  ('Chat','Talk to your assistants','AI','internal','/chat',NULL,'💬',false,3),
  ('Draw','Sketch & diagram','Create','internal','/draw',NULL,'✏️',false,4),
  -- external apps
  ('Claude','Anthropic''s AI assistant','AI','external',NULL,'https://claude.ai','🧠',true,10),
  ('ChatGPT','OpenAI conversational AI','AI','external',NULL,'https://chat.openai.com','🤖',false,11),
  ('GitHub','Code hosting & version control','Development','external',NULL,'https://github.com','🐙',true,12),
  ('Notion','Notes, docs & projects','Productivity','external',NULL,'https://notion.so','📝',false,13),
  ('Linear','Issue tracking for teams','Productivity','external',NULL,'https://linear.app','📐',false,14),
  ('Figma','Interface design & prototyping','Design','external',NULL,'https://figma.com','🎨',false,15),
  ('Slack','Team messaging','Communication','external',NULL,'https://slack.com','💬',false,16),
  ('Vercel','Frontend cloud & deploys','Cloud','external',NULL,'https://vercel.com','▲',false,17),
  ('Supabase','Postgres backend platform','Cloud','external',NULL,'https://supabase.com','⚡',false,18),
  ('Stripe','Online payments','Finance','external',NULL,'https://stripe.com','💳',false,19),
  ('Discord','Community chat & voice','Communication','external',NULL,'https://discord.com','🎮',false,20),
  ('Spotify','Music & podcasts','Media','external',NULL,'https://spotify.com','🎵',false,21),
  ('Google Calendar','Scheduling & events','Productivity','external',NULL,'https://calendar.google.com','📅',false,22),
  ('Gmail','Email by Google','Communication','external',NULL,'https://mail.google.com','✉️',false,23),
  ('AWS','Amazon cloud services','Cloud','external',NULL,'https://aws.amazon.com','☁️',false,24),
  ('Docker','Container platform','DevOps','external',NULL,'https://docker.com','🐳',false,25),
  ('Sentry','Error & performance monitoring','DevOps','external',NULL,'https://sentry.io','🛡️',false,26),
  ('Postman','API development & testing','Development','external',NULL,'https://postman.com','📮',false,27),
  ('Jira','Project tracking & agile','Productivity','external',NULL,'https://atlassian.com/jira','📊',false,28),
  ('HubSpot','CRM, marketing & sales','Sales','external',NULL,'https://hubspot.com','🧲',false,29)
) AS seed(name,description,category,kind,route,url,icon,favorite,sort_order)
WHERE NOT EXISTS (SELECT 1 FROM apps);
