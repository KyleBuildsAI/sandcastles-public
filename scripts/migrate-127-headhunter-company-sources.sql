-- 127: Headhunter - expose every company career page as its own toggleable
-- source (id `co:<slug>`), replacing the old aggregate "aicompanies"/"toptech"
-- sources. Enables the full no-auth set (9 boards + 67 companies) by default.

-- Fresh installs get the whole set enabled.
ALTER TABLE headhunter_config
  ALTER COLUMN sources SET DEFAULT
    '["remoteok","remotive","arbeitnow","jobicy","themuse","hnhiring","weworkremotely","himalayas","workingnomads","co:openai","co:anthropic","co:databricks","co:scaleai","co:cohere","co:mistral","co:character","co:elevenlabs","co:deepgram","co:assemblyai","co:langchain","co:pinecone","co:weaviate","co:modal","co:baseten","co:anyscale","co:fireworksai","co:cerebras","co:sambanovasystems","co:harvey","co:sierra","co:cresta","co:writer","co:synthesia","co:imbue","co:abridge","co:cursor","co:poolside","co:suno","co:perplexity","co:decagon","co:togetherai","co:lovable","co:stripe","co:figma","co:gitlab","co:reddit","co:coinbase","co:robinhood","co:brex","co:discord","co:dropbox","co:airtable","co:palantir","co:datadog","co:cloudflare","co:instacart","co:affirm","co:gusto","co:mongodb","co:elastic","co:grafanalabs","co:amplitude","co:samsara","co:verkada","co:faire","co:nuro","co:vanta","co:webflow","co:twilio","co:asana","co:notion","co:linear","co:vercel","co:ramp","co:ashby","co:sardine"]'::jsonb;

-- Upgrade any existing config still on the old aggregate sources to the full
-- individual-company set. No-op (idempotent) once upgraded, so it never clobbers
-- a user's later customization.
UPDATE headhunter_config
SET sources =
    '["remoteok","remotive","arbeitnow","jobicy","themuse","hnhiring","weworkremotely","himalayas","workingnomads","co:openai","co:anthropic","co:databricks","co:scaleai","co:cohere","co:mistral","co:character","co:elevenlabs","co:deepgram","co:assemblyai","co:langchain","co:pinecone","co:weaviate","co:modal","co:baseten","co:anyscale","co:fireworksai","co:cerebras","co:sambanovasystems","co:harvey","co:sierra","co:cresta","co:writer","co:synthesia","co:imbue","co:abridge","co:cursor","co:poolside","co:suno","co:perplexity","co:decagon","co:togetherai","co:lovable","co:stripe","co:figma","co:gitlab","co:reddit","co:coinbase","co:robinhood","co:brex","co:discord","co:dropbox","co:airtable","co:palantir","co:datadog","co:cloudflare","co:instacart","co:affirm","co:gusto","co:mongodb","co:elastic","co:grafanalabs","co:amplitude","co:samsara","co:verkada","co:faire","co:nuro","co:vanta","co:webflow","co:twilio","co:asana","co:notion","co:linear","co:vercel","co:ramp","co:ashby","co:sardine"]'::jsonb,
    updated_at = now()
WHERE id = 1 AND (sources ? 'aicompanies' OR sources ? 'toptech');
