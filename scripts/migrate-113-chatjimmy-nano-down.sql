-- Down migration for 113: remove the ChatJimmy nano speed tier.
-- Drops the three nano routing rules and the registry row. The LiteLLM YAML
-- entry and the jimmy-proxy systemd unit are managed outside the DB and are
-- removed separately (see docs/experimental/chatjimmy-nano.md).

DELETE FROM routing_rules WHERE name IN ('nano-summarization', 'nano-clarification', 'nano-pattern-description');
DELETE FROM model_registry WHERE name = 'chatjimmy-nano';
