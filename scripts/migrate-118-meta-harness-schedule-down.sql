-- Rollback for Migration 118: drop the meta-harness scan schedule config.
DROP TABLE IF EXISTS meta_harness_config;
