-- ============================================================================
-- migrate-000-baseline-schema.sql  --  SandCastles database BASELINE (schema)
--
-- Auto-generated from `pg_dump --schema-only` of the live database (2026-07-14).
-- Captures the complete current schema: 113 tables + the pgvector extension.
--
-- The migrate runner (scripts/migrate.mjs) executes this ONLY against a fresh,
-- empty database. Against a database that already carries the schema, the
-- runner records it as applied WITHOUT executing it (baseline/resolve), so it
-- is a guaranteed no-op on an existing database.
--
-- Do NOT hand-edit. Regenerate with scripts/make-baseline.sh.
-- ============================================================================

--
-- PostgreSQL database dump
--


-- Dumped from database version 17.9 (Debian 17.9-1.pgdg12+1)
-- Dumped by pg_dump version 17.9 (Debian 17.9-1.pgdg12+1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';


--
-- Name: lifecycle_phase; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.lifecycle_phase AS ENUM (
    'intake',
    'clarify',
    'plan',
    'approve',
    'execute',
    'deliver',
    'failed',
    'cancelled',
    'blocked'
);


--
-- Name: plan_card_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.plan_card_status AS ENUM (
    'pending_approval',
    'approved',
    'edited',
    'rejected',
    'superseded'
);


--
-- Name: trust_dimension; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.trust_dimension AS ENUM (
    'source',
    'tool',
    'action'
);


--
-- Name: trust_effect; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.trust_effect AS ENUM (
    'allow',
    'deny',
    'deny_block'
);


--
-- Name: trust_event_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.trust_event_type AS ENUM (
    'grant',
    'revoke',
    'use',
    'hard_limit_block'
);


--
-- Name: trust_scope; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.trust_scope AS ENUM (
    'once',
    'task',
    'project',
    'always'
);


--
-- Name: sandcastles_core_memory_total_size(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sandcastles_core_memory_total_size() RETURNS integer
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(SUM(char_length(value)), 0)::integer FROM core_memory;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: agent_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid,
    goal text NOT NULL,
    status character varying(32) DEFAULT 'pending'::character varying NOT NULL,
    current_step integer DEFAULT 0 NOT NULL,
    total_steps integer DEFAULT 0 NOT NULL,
    plan jsonb,
    result text,
    error text,
    tokens_in integer DEFAULT 0 NOT NULL,
    tokens_out integer DEFAULT 0 NOT NULL,
    cost_usd numeric(10,6) DEFAULT 0 NOT NULL,
    context jsonb DEFAULT '{}'::jsonb NOT NULL,
    started_at timestamp with time zone,
    paused_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    max_duration_seconds integer,
    max_iterations integer,
    max_cost_usd numeric(10,4),
    total_paused_seconds integer DEFAULT 0 NOT NULL,
    CONSTRAINT agent_runs_max_cost_usd_range CHECK (((max_cost_usd IS NULL) OR ((max_cost_usd >= 0.0001) AND (max_cost_usd <= (1000)::numeric)))),
    CONSTRAINT agent_runs_max_duration_seconds_range CHECK (((max_duration_seconds IS NULL) OR ((max_duration_seconds >= 300) AND (max_duration_seconds <= 14400)))),
    CONSTRAINT agent_runs_max_iterations_range CHECK (((max_iterations IS NULL) OR ((max_iterations >= 1) AND (max_iterations <= 500)))),
    CONSTRAINT agent_runs_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'running'::character varying, 'paused'::character varying, 'completed'::character varying, 'failed'::character varying, 'cancelled'::character varying, 'awaiting_input'::character varying])::text[]))),
    CONSTRAINT agent_runs_total_paused_seconds_nonneg CHECK ((total_paused_seconds >= 0))
);


--
-- Name: COLUMN agent_runs.max_duration_seconds; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.agent_runs.max_duration_seconds IS 'Per-run wall-clock cap in seconds. v1.4.2+. NULL = no cap (legacy). Range 300–14400. Supersedes agents.timeout_minutes for runner enforcement.';


--
-- Name: COLUMN agent_runs.max_iterations; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.agent_runs.max_iterations IS 'Per-run override of agent.max_iterations. NULL = use agent default.';


--
-- Name: COLUMN agent_runs.max_cost_usd; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.agent_runs.max_cost_usd IS 'Per-run override of agent.max_cost_usd. NULL = use agent default.';


--
-- Name: COLUMN agent_runs.total_paused_seconds; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.agent_runs.total_paused_seconds IS 'Cumulative seconds the run has spent in a paused/awaiting_input state. Used to compute active_elapsed_seconds = (completed|paused|now) - started_at - total_paused_seconds.';


--
-- Name: agent_steps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_steps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    step_number integer NOT NULL,
    phase character varying(16) NOT NULL,
    thought text,
    action jsonb,
    observation text,
    plan_diff jsonb,
    status character varying(16) DEFAULT 'pending'::character varying NOT NULL,
    tokens_in integer DEFAULT 0 NOT NULL,
    tokens_out integer DEFAULT 0 NOT NULL,
    cost_usd numeric(10,6) DEFAULT 0 NOT NULL,
    duration_ms integer,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    model text,
    fallback_used boolean DEFAULT false NOT NULL,
    CONSTRAINT agent_steps_phase_check CHECK (((phase)::text = ANY ((ARRAY['think'::character varying, 'act'::character varying, 'observe'::character varying, 'replan'::character varying])::text[]))),
    CONSTRAINT agent_steps_status_check CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'running'::character varying, 'completed'::character varying, 'failed'::character varying, 'skipped'::character varying])::text[])))
);


--
-- Name: COLUMN agent_steps.model; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.agent_steps.model IS 'Resolved model name LiteLLM answered with on this step (post-fallback). NULL for non-LLM steps and legacy rows.';


--
-- Name: COLUMN agent_steps.fallback_used; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.agent_steps.fallback_used IS 'TRUE when this step came back via the fallback chain rather than the primary. Surfaces a "Fallback model used" indicator in the UI.';


--
-- Name: agents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(128) NOT NULL,
    slug character varying(128) NOT NULL,
    description text,
    system_prompt text NOT NULL,
    goal_template text,
    assistant_id character varying(64) DEFAULT 'general'::character varying NOT NULL,
    model character varying(128),
    max_iterations integer DEFAULT 50 NOT NULL,
    max_cost_usd numeric(10,4) DEFAULT 5.00,
    timeout_minutes integer DEFAULT 120 NOT NULL,
    tools text[] DEFAULT '{}'::text[] NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    is_template boolean DEFAULT false NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: alert_routes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alert_routes (
    severity text NOT NULL,
    sinks text[] NOT NULL,
    CONSTRAINT alert_routes_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warn'::text, 'critical'::text])))
);


--
-- Name: alerts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    detector_id text NOT NULL,
    dedupe_key text NOT NULL,
    severity text NOT NULL,
    title text NOT NULL,
    body text,
    context jsonb,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    occurrence_count integer DEFAULT 1 NOT NULL,
    acknowledged_at timestamp with time zone,
    acknowledged_by text,
    resolved_at timestamp with time zone,
    CONSTRAINT alerts_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warn'::text, 'critical'::text])))
);


--
-- Name: api_wallet_topups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_wallet_topups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    wallet_id uuid NOT NULL,
    amount_usd numeric(12,4) NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT api_wallet_topups_amount_usd_check CHECK ((amount_usd > (0)::numeric))
);


--
-- Name: api_wallets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_wallets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_name text NOT NULL,
    account_label text NOT NULL,
    starting_balance_usd numeric(12,4) DEFAULT 0 NOT NULL,
    warning_threshold_usd numeric(12,4) DEFAULT 10 NOT NULL,
    low_threshold_usd numeric(12,4) DEFAULT 5 NOT NULL,
    critical_threshold_usd numeric(12,4) DEFAULT 1 NOT NULL,
    auto_pause_enabled boolean DEFAULT false NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    last_synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT api_wallets_check CHECK ((warning_threshold_usd >= low_threshold_usd)),
    CONSTRAINT api_wallets_check1 CHECK ((low_threshold_usd >= critical_threshold_usd)),
    CONSTRAINT api_wallets_critical_threshold_usd_check CHECK ((critical_threshold_usd >= (0)::numeric))
);


--
-- Name: approval_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.approval_config (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pin_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: approvals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subtask_id uuid,
    tier integer NOT NULL,
    category text NOT NULL,
    summary text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    pin_required boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    target_kind text,
    target_id uuid,
    CONSTRAINT approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text]))),
    CONSTRAINT approvals_target_pair CHECK ((((target_kind IS NULL) AND (target_id IS NULL)) OR ((target_kind IS NOT NULL) AND (target_id IS NOT NULL)))),
    CONSTRAINT approvals_tier_check CHECK ((tier = ANY (ARRAY[1, 2, 3])))
);


--
-- Name: apps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.apps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    category text DEFAULT 'Other'::text NOT NULL,
    kind text DEFAULT 'external'::text NOT NULL,
    url text,
    route text,
    ref_id uuid,
    icon text,
    color text,
    favorite boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    open_count integer DEFAULT 0 NOT NULL,
    last_opened_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT apps_kind_check CHECK ((kind = ANY (ARRAY['external'::text, 'internal'::text, 'widget'::text, 'build'::text])))
);


--
-- Name: artifacts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.artifacts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    message_id uuid,
    project_id uuid,
    title text NOT NULL,
    file_path text,
    content text,
    source_file_path text,
    artifact_type text NOT NULL,
    mime_type text,
    renderer_type text NOT NULL,
    is_previewable boolean DEFAULT false NOT NULL,
    is_editable boolean DEFAULT false NOT NULL,
    auto_open_preference text DEFAULT 'button'::text NOT NULL,
    status text DEFAULT 'ready'::text NOT NULL,
    error_message text,
    version integer DEFAULT 1 NOT NULL,
    parent_artifact_id uuid,
    version_note text,
    created_by text DEFAULT 'agent'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    structured_data jsonb,
    file_extension text,
    export_paths jsonb DEFAULT '{}'::jsonb NOT NULL,
    parent_folder_id uuid,
    is_saved_to_chat boolean DEFAULT true NOT NULL,
    is_saved_to_project boolean DEFAULT false NOT NULL,
    autosave_enabled boolean DEFAULT true NOT NULL,
    last_saved_at timestamp with time zone,
    CONSTRAINT artifacts_artifact_type_check CHECK ((artifact_type = ANY (ARRAY['document'::text, 'spreadsheet'::text, 'meeting_recording'::text, 'transcript'::text, 'notes'::text, 'data_table'::text, 'html'::text, 'react'::text, 'markdown'::text, 'svg'::text, 'mermaid'::text, 'json'::text, 'text'::text, 'code'::text, 'image'::text, 'video'::text, 'audio'::text, 'pdf'::text, 'diagram'::text, 'app_preview'::text, 'external_url'::text, 'unknown'::text]))),
    CONSTRAINT artifacts_auto_open_check CHECK ((auto_open_preference = ANY (ARRAY['auto'::text, 'button'::text, 'none'::text]))),
    CONSTRAINT artifacts_auto_open_preference_check CHECK ((auto_open_preference = ANY (ARRAY['auto'::text, 'button'::text, 'none'::text]))),
    CONSTRAINT artifacts_body_check CHECK ((((file_path IS NOT NULL) AND (content IS NULL)) OR ((file_path IS NULL) AND (content IS NOT NULL)) OR (structured_data IS NOT NULL) OR ((file_path IS NULL) AND (content IS NULL) AND (structured_data IS NULL)))),
    CONSTRAINT artifacts_created_by_check CHECK ((created_by = ANY (ARRAY['agent'::text, 'user'::text, 'system'::text]))),
    CONSTRAINT artifacts_renderer_type_check CHECK ((renderer_type = ANY (ARRAY['document'::text, 'spreadsheet'::text, 'meeting'::text, 'iframe'::text, 'markdown'::text, 'svg'::text, 'mermaid'::text, 'code'::text, 'image'::text, 'video'::text, 'audio'::text, 'pdf'::text, 'external'::text, 'none'::text]))),
    CONSTRAINT artifacts_status_check CHECK ((status = ANY (ARRAY['ready'::text, 'error'::text, 'pending'::text, 'superseded'::text, 'deleted'::text])))
);


--
-- Name: assistant_mcp_servers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.assistant_mcp_servers (
    assistant_id uuid NOT NULL,
    mcp_server_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: assistants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.assistants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text NOT NULL,
    system_prompt text NOT NULL,
    model text DEFAULT 'claude-sonnet'::text NOT NULL,
    temperature numeric(3,2) DEFAULT 0.7,
    max_tokens integer DEFAULT 8192,
    is_default boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    routing_tier text DEFAULT 'balanced'::text,
    enabled boolean DEFAULT true NOT NULL,
    avatar_url text,
    avatar_prompt text,
    favorite boolean DEFAULT false NOT NULL,
    CONSTRAINT assistants_routing_tier_check CHECK ((routing_tier = ANY (ARRAY['fast'::text, 'balanced'::text, 'frontier'::text])))
);


--
-- Name: autofill_feedback; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.autofill_feedback (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    field_key text,
    field_label text,
    wrong_value text,
    correct_value text,
    comment text,
    applied boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: autofill_memory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.autofill_memory (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    field_key text NOT NULL,
    field_label text NOT NULL,
    value text NOT NULL,
    field_type text DEFAULT 'text'::text NOT NULL,
    source text DEFAULT 'user'::text NOT NULL,
    use_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: autofill_policy; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.autofill_policy (
    id integer DEFAULT 1 NOT NULL,
    instructions text DEFAULT ''::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: browser_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.browser_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text DEFAULT 'New session'::text NOT NULL,
    status text DEFAULT 'idle'::text NOT NULL,
    messages jsonb DEFAULT '[]'::jsonb NOT NULL,
    model text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT browser_sessions_status_check CHECK ((status = ANY (ARRAY['idle'::text, 'running'::text, 'error'::text])))
);


--
-- Name: channel_configs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_configs (
    id text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: clarification_rounds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.clarification_rounds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    round_number integer NOT NULL,
    questions jsonb DEFAULT '[]'::jsonb NOT NULL,
    confidence_before numeric(3,2),
    confidence_after numeric(3,2),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT clarification_rounds_round_number_check CHECK ((round_number = ANY (ARRAY[1, 2])))
);


--
-- Name: code_checkpoints; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.code_checkpoints (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    file_path text NOT NULL,
    prev_content text,
    label text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: code_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.code_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text DEFAULT 'New session'::text NOT NULL,
    workspace text NOT NULL,
    status text DEFAULT 'idle'::text NOT NULL,
    messages jsonb DEFAULT '[]'::jsonb NOT NULL,
    model text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT code_sessions_status_check CHECK ((status = ANY (ARRAY['idle'::text, 'running'::text, 'error'::text])))
);


--
-- Name: context_health_calibration_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.context_health_calibration_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    model_name text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    test_size_tokens_low integer NOT NULL,
    test_size_tokens_high integer NOT NULL,
    trials_per_size integer NOT NULL,
    accuracy_low numeric(4,3),
    accuracy_high numeric(4,3),
    cost_estimate_usd numeric(8,4),
    cost_actual_usd numeric(8,4),
    error_message text,
    raw_results jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT context_health_calibration_runs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'complete'::text, 'error'::text])))
);


--
-- Name: conversations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    project_id uuid,
    privacy_tier text DEFAULT 'cloud'::text NOT NULL,
    starred boolean DEFAULT false NOT NULL,
    starred_at timestamp with time zone,
    archived boolean DEFAULT false NOT NULL,
    archived_at timestamp with time zone,
    context_scope text DEFAULT 'private'::text NOT NULL
);


--
-- Name: core_memory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.core_memory (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    category text DEFAULT 'preference'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: cost_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.cost_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid,
    subtask_id uuid,
    model_name text NOT NULL,
    model_provider text,
    input_tokens integer NOT NULL,
    output_tokens integer NOT NULL,
    cost_usd numeric(10,6) NOT NULL,
    latency_ms integer,
    context text,
    fallback_from text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    assistant_slug text,
    cloud_equivalent_cost_usd numeric(10,6),
    status text DEFAULT 'success'::text NOT NULL,
    error_class text,
    error_message text,
    CONSTRAINT cost_log_status_check CHECK ((status = ANY (ARRAY['success'::text, 'error'::text])))
);


--
-- Name: COLUMN cost_log.cloud_equivalent_cost_usd; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.cost_log.cloud_equivalent_cost_usd IS 'For local_first-routed rows: the dollar amount the rule''s unavailable_fallback model would have cost at the actual token counts of this call. NULL when no fallback was configured. Excluded from the dashboard savings sum when NULL.';


--
-- Name: credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    service text NOT NULL,
    credential_type text NOT NULL,
    encrypted_value text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: curator_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.curator_config (
    id integer DEFAULT 1 NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    auto_apply boolean DEFAULT false NOT NULL,
    confidence_threshold numeric(3,2) DEFAULT 0.75 NOT NULL,
    interval_hours integer DEFAULT 6 NOT NULL,
    last_scan_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT curator_config_singleton CHECK ((id = 1))
);


--
-- Name: curator_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.curator_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid,
    conversation_title text,
    from_project_id uuid,
    to_project_id uuid,
    to_project_name text,
    confidence numeric(3,2),
    reason text,
    auto boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: custom_integrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_integrations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    service text NOT NULL,
    label text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT custom_integrations_kind_check CHECK ((kind = ANY (ARRAY['webhook'::text, 'api_key'::text])))
);


--
-- Name: deep_research_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.deep_research_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    question text NOT NULL,
    status text DEFAULT 'planning'::text NOT NULL,
    title text,
    plan jsonb DEFAULT '[]'::jsonb NOT NULL,
    sections jsonb DEFAULT '[]'::jsonb NOT NULL,
    report text,
    progress jsonb DEFAULT '[]'::jsonb NOT NULL,
    sources_count integer DEFAULT 0 NOT NULL,
    model text,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    citations jsonb DEFAULT '[]'::jsonb NOT NULL,
    attachment_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT deep_research_runs_status_check CHECK ((status = ANY (ARRAY['planning'::text, 'researching'::text, 'synthesizing'::text, 'done'::text, 'error'::text])))
);


--
-- Name: deep_research_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.deep_research_sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    sub_question text,
    title text,
    url text NOT NULL,
    snippet text,
    scraped boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: deep_thought_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.deep_thought_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    question text NOT NULL,
    model text,
    use_memory boolean DEFAULT true NOT NULL,
    duration_minutes integer DEFAULT 120 NOT NULL,
    status text DEFAULT 'thinking'::text NOT NULL,
    phase text DEFAULT 'understanding'::text NOT NULL,
    wrap_requested boolean DEFAULT false NOT NULL,
    cancel_requested boolean DEFAULT false NOT NULL,
    rounds_completed integer DEFAULT 0 NOT NULL,
    journal jsonb DEFAULT '[]'::jsonb NOT NULL,
    answer text,
    error text,
    tokens_used bigint DEFAULT 0 NOT NULL,
    cost_usd numeric(10,4) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    archived_at timestamp with time zone,
    use_tools boolean DEFAULT true NOT NULL,
    stop_reason text
);


--
-- Name: discord_channel_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discord_channel_state (
    channel_id character varying(64) NOT NULL,
    privacy_required boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: drawings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.drawings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(128) NOT NULL,
    slug character varying(128) NOT NULL,
    description text,
    elements jsonb DEFAULT '[]'::jsonb NOT NULL,
    app_state jsonb DEFAULT '{}'::jsonb NOT NULL,
    files jsonb DEFAULT '{}'::jsonb NOT NULL,
    thumbnail text,
    project_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    archived_at timestamp with time zone
);


--
-- Name: experiment_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.experiment_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    experiment_id uuid NOT NULL,
    task_id uuid NOT NULL,
    variant text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT experiment_assignments_variant_check CHECK ((variant = ANY (ARRAY['a'::text, 'b'::text])))
);


--
-- Name: experiments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.experiments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    experiment_type text NOT NULL,
    target text NOT NULL,
    variant_a jsonb NOT NULL,
    variant_b jsonb NOT NULL,
    traffic_split numeric(3,2) DEFAULT 0.20 NOT NULL,
    min_samples integer DEFAULT 20 NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    results jsonb,
    winner text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    experiment_kind text,
    task_type text,
    prompt text,
    system_prompt text,
    selected_models text[],
    chaos_options jsonb,
    rubric jsonb,
    CONSTRAINT experiments_experiment_kind_check CHECK ((experiment_kind = ANY (ARRAY['model_router'::text, 'tool_reliability'::text, 'chaos'::text, 'prompt_injection'::text, 'freeform'::text]))),
    CONSTRAINT experiments_experiment_type_check CHECK ((experiment_type = ANY (ARRAY['routing'::text, 'prompt'::text, 'skill'::text, 'harness'::text]))),
    CONSTRAINT experiments_status_check CHECK ((status = ANY (ARRAY['running'::text, 'paused'::text, 'completed'::text, 'promoted'::text, 'reverted'::text]))),
    CONSTRAINT experiments_winner_check CHECK (((winner IS NULL) OR (winner = ANY (ARRAY['a'::text, 'b'::text]))))
);


--
-- Name: fact_relationships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fact_relationships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fact_id_a uuid NOT NULL,
    relationship_type text NOT NULL,
    fact_id_b uuid NOT NULL,
    confidence numeric(3,2) DEFAULT 0.80 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: facts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subject text NOT NULL,
    predicate text NOT NULL,
    object text NOT NULL,
    confidence numeric(3,2) DEFAULT 0.80 NOT NULL,
    source_task_id uuid,
    source_conversation_id uuid,
    project_id uuid,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    valid_to timestamp with time zone,
    superseded_by uuid,
    embedding public.vector(1536),
    search_vector tsvector,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_tier text DEFAULT 'cloud'::text NOT NULL,
    embedding_model text
);


--
-- Name: failure_analyses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.failure_analyses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    what_happened text NOT NULL,
    why text NOT NULL,
    similar_failures integer DEFAULT 0 NOT NULL,
    recommendations text[] DEFAULT '{}'::text[],
    severity text DEFAULT 'medium'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT failure_analyses_severity_check CHECK ((severity = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text, 'critical'::text])))
);


--
-- Name: files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid,
    project_id uuid,
    original_filename text NOT NULL,
    stored_filename text NOT NULL,
    mime_type text NOT NULL,
    file_extension text,
    size_bytes bigint DEFAULT 0 NOT NULL,
    storage_path text NOT NULL,
    scope text DEFAULT 'chat'::text NOT NULL,
    status text DEFAULT 'uploaded'::text NOT NULL,
    extracted_text_path text,
    extracted_text_preview text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text DEFAULT 'user'::text NOT NULL,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT files_created_by_check CHECK ((created_by = ANY (ARRAY['user'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT files_scope_check CHECK ((scope = ANY (ARRAY['chat'::text, 'project'::text, 'library'::text]))),
    CONSTRAINT files_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'uploading'::text, 'uploaded'::text, 'processing'::text, 'ready'::text, 'failed'::text, 'deleted'::text])))
);


--
-- Name: harness_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    experiment_id uuid NOT NULL,
    model text NOT NULL,
    route text,
    status text DEFAULT 'pending'::text NOT NULL,
    output text,
    error_message text,
    latency_ms integer,
    input_tokens integer,
    output_tokens integer,
    estimated_cost numeric(12,6),
    tool_calls integer DEFAULT 0 NOT NULL,
    retry_count integer DEFAULT 0 NOT NULL,
    scores jsonb DEFAULT '{}'::jsonb NOT NULL,
    final_score numeric(5,2),
    verdict text,
    fallback_used boolean DEFAULT false NOT NULL,
    replay_of uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT harness_runs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'success'::text, 'error'::text, 'partial'::text]))),
    CONSTRAINT harness_runs_verdict_check CHECK ((verdict = ANY (ARRAY['pass'::text, 'fail'::text, 'partial'::text, NULL::text])))
);


--
-- Name: harness_trace_entries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.harness_trace_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    step_index integer NOT NULL,
    step_type text NOT NULL,
    label text NOT NULL,
    model text,
    route text,
    tool text,
    status text DEFAULT 'success'::text NOT NULL,
    summary text,
    metadata jsonb,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT harness_trace_entries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'success'::text, 'error'::text, 'warning'::text])))
);


--
-- Name: headhunter_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.headhunter_config (
    id integer DEFAULT 1 NOT NULL,
    resume_text text DEFAULT ''::text NOT NULL,
    resume_name text DEFAULT ''::text NOT NULL,
    search_queries jsonb DEFAULT '["AI Engineer", "Machine Learning Engineer", "Data Analyst"]'::jsonb NOT NULL,
    locations jsonb DEFAULT '["Remote", "San Francisco, CA"]'::jsonb NOT NULL,
    sources jsonb DEFAULT '["remoteok", "remotive", "arbeitnow", "jobicy", "themuse", "hnhiring", "weworkremotely", "himalayas", "workingnomads", "co:openai", "co:anthropic", "co:databricks", "co:scaleai", "co:cohere", "co:mistral", "co:character", "co:elevenlabs", "co:deepgram", "co:assemblyai", "co:langchain", "co:pinecone", "co:weaviate", "co:modal", "co:baseten", "co:anyscale", "co:fireworksai", "co:cerebras", "co:sambanovasystems", "co:harvey", "co:sierra", "co:cresta", "co:writer", "co:synthesia", "co:imbue", "co:abridge", "co:cursor", "co:poolside", "co:suno", "co:perplexity", "co:decagon", "co:togetherai", "co:lovable", "co:stripe", "co:figma", "co:gitlab", "co:reddit", "co:coinbase", "co:robinhood", "co:brex", "co:discord", "co:dropbox", "co:airtable", "co:palantir", "co:datadog", "co:cloudflare", "co:instacart", "co:affirm", "co:gusto", "co:mongodb", "co:elastic", "co:grafanalabs", "co:amplitude", "co:samsara", "co:verkada", "co:faire", "co:nuro", "co:vanta", "co:webflow", "co:twilio", "co:asana", "co:notion", "co:linear", "co:vercel", "co:ramp", "co:ashby", "co:sardine"]'::jsonb NOT NULL,
    min_score integer DEFAULT 55 NOT NULL,
    us_only boolean DEFAULT true NOT NULL,
    schedule_cron text DEFAULT '0 7 * * *'::text NOT NULL,
    schedule_enabled boolean DEFAULT false NOT NULL,
    last_run_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    target_role text DEFAULT 'AI Engineer'::text NOT NULL,
    min_salary integer,
    remote_only boolean DEFAULT false NOT NULL,
    notify_enabled boolean DEFAULT false NOT NULL,
    notify_min_score integer DEFAULT 80 NOT NULL,
    auto_prepare_enabled boolean DEFAULT false NOT NULL,
    auto_prepare_min_score integer DEFAULT 80 NOT NULL,
    auto_prepare_daily_cap integer DEFAULT 5 NOT NULL,
    resume_file bytea,
    resume_mime text,
    resume_uploaded_at timestamp with time zone,
    score_model text,
    tailor_model text,
    CONSTRAINT headhunter_config_singleton CHECK ((id = 1))
);


--
-- Name: COLUMN headhunter_config.resume_file; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.headhunter_config.resume_file IS 'Original uploaded resume bytes (PDF/DOCX/TXT); NULL if resume was pasted as text.';


--
-- Name: headhunter_experience; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.headhunter_experience (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    topic text NOT NULL,
    label text NOT NULL,
    has_experience text DEFAULT 'unknown'::text NOT NULL,
    years numeric,
    detail text,
    source text DEFAULT 'asked'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT hh_exp_has_check CHECK ((has_experience = ANY (ARRAY['yes'::text, 'no'::text, 'some'::text, 'unknown'::text]))),
    CONSTRAINT hh_exp_source_check CHECK ((source = ANY (ARRAY['asked'::text, 'manual'::text, 'resume'::text])))
);


--
-- Name: TABLE headhunter_experience; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.headhunter_experience IS 'Durable memory of the candidate''s real experience, so resume tailoring never fabricates skills.';


--
-- Name: headhunter_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.headhunter_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source text NOT NULL,
    external_id text,
    url text NOT NULL,
    url_hash text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    company text DEFAULT ''::text NOT NULL,
    location text DEFAULT ''::text NOT NULL,
    remote boolean DEFAULT false NOT NULL,
    salary text,
    salary_min integer,
    salary_max integer,
    description text DEFAULT ''::text NOT NULL,
    posted_at timestamp with time zone,
    score integer,
    explanation text,
    extracted_requirements jsonb DEFAULT '[]'::jsonb NOT NULL,
    matching_skills jsonb DEFAULT '[]'::jsonb NOT NULL,
    missing_skills jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text DEFAULT 'new'::text NOT NULL,
    filtered boolean DEFAULT false NOT NULL,
    filtered_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    cover_letter text,
    tailored_resume text,
    tailored_at timestamp with time zone,
    notified boolean DEFAULT false NOT NULL,
    tailored_full_resume text,
    tailored_full_at timestamp with time zone,
    favorite boolean DEFAULT false NOT NULL,
    notes text DEFAULT ''::text NOT NULL
);


--
-- Name: headhunter_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.headhunter_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    status text DEFAULT 'running'::text NOT NULL,
    trigger text DEFAULT 'manual'::text NOT NULL,
    scraped integer DEFAULT 0 NOT NULL,
    new_jobs integer DEFAULT 0 NOT NULL,
    scored integer DEFAULT 0 NOT NULL,
    filtered integer DEFAULT 0 NOT NULL,
    error text,
    per_source jsonb DEFAULT '{}'::jsonb NOT NULL
);


--
-- Name: heartbeat_beats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.heartbeat_beats (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    trigger text DEFAULT 'schedule'::text NOT NULL,
    result text,
    quiet_hours boolean DEFAULT false NOT NULL,
    duration_ms integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT heartbeat_beats_status_check CHECK ((status = ANY (ARRAY['running'::text, 'ok'::text, 'attention'::text, 'error'::text])))
);


--
-- Name: heartbeat_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.heartbeat_config (
    id smallint DEFAULT 1 NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    interval_minutes integer DEFAULT 30 NOT NULL,
    checklist text DEFAULT ''::text NOT NULL,
    quiet_start smallint DEFAULT 23 NOT NULL,
    quiet_end smallint DEFAULT 8 NOT NULL,
    last_beat_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    quiet_enabled boolean DEFAULT true NOT NULL,
    notify_push boolean DEFAULT true NOT NULL,
    CONSTRAINT heartbeat_config_id_check CHECK ((id = 1)),
    CONSTRAINT heartbeat_config_interval_minutes_check CHECK (((interval_minutes >= 5) AND (interval_minutes <= 1440))),
    CONSTRAINT heartbeat_config_quiet_end_check CHECK (((quiet_end >= 0) AND (quiet_end <= 23))),
    CONSTRAINT heartbeat_config_quiet_start_check CHECK (((quiet_start >= 0) AND (quiet_start <= 23)))
);


--
-- Name: idea_states; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.idea_states (
    idea_id text NOT NULL,
    votes integer DEFAULT 0 NOT NULL,
    starred boolean DEFAULT false NOT NULL,
    archived_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: kairos_detector_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.kairos_detector_config (
    detector_id text NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    data_type text NOT NULL,
    description text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT kairos_detector_config_data_type_check CHECK ((data_type = ANY (ARRAY['integer'::text, 'float'::text, 'string'::text, 'boolean'::text])))
);


--
-- Name: kairos_detector_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.kairos_detector_state (
    detector_id text NOT NULL,
    last_evaluated_at timestamp with time zone,
    last_outcome text,
    last_error text
);


--
-- Name: log_entries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.log_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    level text NOT NULL,
    component text NOT NULL,
    message text NOT NULL,
    task_id uuid,
    subtask_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT log_entries_level_check CHECK ((level = ANY (ARRAY['debug'::text, 'info'::text, 'warn'::text, 'error'::text])))
);


--
-- Name: mcp_servers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mcp_servers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    category text DEFAULT 'utility'::text NOT NULL,
    transport text DEFAULT 'stdio'::text NOT NULL,
    install_command text NOT NULL,
    source_url text,
    env_vars jsonb DEFAULT '[]'::jsonb,
    config jsonb DEFAULT '{}'::jsonb,
    enabled boolean DEFAULT false NOT NULL,
    status text DEFAULT 'registered'::text NOT NULL,
    last_health_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mcp_category_check CHECK ((category = ANY (ARRAY['productivity'::text, 'development'::text, 'communication'::text, 'data'::text, 'media'::text, 'smart-home'::text, 'notes'::text, 'search'::text, 'finance'::text, 'devops'::text, 'cloud'::text, 'ai'::text, 'utility'::text]))),
    CONSTRAINT mcp_status_check CHECK ((status = ANY (ARRAY['registered'::text, 'connected'::text, 'error'::text, 'disabled'::text]))),
    CONSTRAINT mcp_transport_check CHECK ((transport = ANY (ARRAY['stdio'::text, 'sse'::text, 'http'::text])))
);


--
-- Name: media_models; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.media_models (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    modality text NOT NULL,
    name text NOT NULL,
    label text NOT NULL,
    provider text NOT NULL,
    description text,
    requires_env text[] DEFAULT '{}'::text[] NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    favorited boolean DEFAULT false NOT NULL,
    sort integer DEFAULT 100 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT media_modality_check CHECK ((modality = ANY (ARRAY['image'::text, 'video'::text, 'voice'::text])))
);


--
-- Name: TABLE media_models; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.media_models IS 'Source of truth for image/video/voice generation models, with enable/favorite controls.';


--
-- Name: memory_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.memory_summaries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    summary text NOT NULL,
    messages_summarized integer NOT NULL,
    message_range_start timestamp with time zone NOT NULL,
    message_range_end timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    privacy_tier text DEFAULT 'cloud'::text NOT NULL
);


--
-- Name: message_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.message_attachments (
    message_id uuid NOT NULL,
    file_id uuid NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: message_feedback; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.message_feedback (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    message_id uuid NOT NULL,
    task_id uuid,
    rating text NOT NULL,
    note text,
    model_used text,
    assistant_slug text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT message_feedback_rating_check CHECK ((rating = ANY (ARRAY['up'::text, 'down'::text])))
);


--
-- Name: messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid NOT NULL,
    task_id uuid,
    role text NOT NULL,
    content text NOT NULL,
    model_used text,
    tokens_used integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    assistant_id uuid,
    privacy_tier text DEFAULT 'cloud'::text NOT NULL,
    content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, COALESCE(content, ''::text))) STORED,
    tool_call_count integer DEFAULT 0 NOT NULL,
    embedding public.vector(1536),
    embedding_model text,
    embedding_local public.vector(768),
    embedding_local_model text,
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text, 'system'::text])))
);


--
-- Name: meta_harness_changes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meta_harness_changes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    report_id uuid,
    title text NOT NULL,
    rationale text NOT NULL,
    category text DEFAULT 'general'::text NOT NULL,
    severity text DEFAULT 'info'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    details jsonb DEFAULT '{}'::jsonb,
    applied_notes text,
    applied_at timestamp with time zone,
    rejected_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    risk_level text DEFAULT 'medium'::text NOT NULL,
    action jsonb,
    executed_at timestamp with time zone,
    execution_result jsonb,
    CONSTRAINT meta_harness_changes_risk_level_check CHECK ((risk_level = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))),
    CONSTRAINT mhc_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warn'::text, 'critical'::text]))),
    CONSTRAINT mhc_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'applied'::text, 'rejected'::text, 'dismissed'::text])))
);


--
-- Name: COLUMN meta_harness_changes.risk_level; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.meta_harness_changes.risk_level IS 'Operator-facing risk of applying this change. Drives bulk-apply opt-in/opt-out gating.';


--
-- Name: COLUMN meta_harness_changes.action; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.meta_harness_changes.action IS 'Optional whitelisted executable payload {"type","params"}; NULL = advisory-only.';


--
-- Name: meta_harness_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.meta_harness_config (
    id integer DEFAULT 1 NOT NULL,
    schedule_enabled boolean DEFAULT true NOT NULL,
    interval_hours integer DEFAULT 24 NOT NULL,
    auto_apply_low_risk boolean DEFAULT false NOT NULL,
    last_scan_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT meta_harness_config_singleton CHECK ((id = 1)),
    CONSTRAINT mhc_interval_range CHECK (((interval_hours >= 1) AND (interval_hours <= 720)))
);


--
-- Name: TABLE meta_harness_config; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.meta_harness_config IS 'Singleton schedule config for the meta-harness self-improvement scan.';


--
-- Name: model_price_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.model_price_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    model_name text NOT NULL,
    source text NOT NULL,
    prev_input numeric(10,4),
    prev_output numeric(10,4),
    new_input numeric(10,4) NOT NULL,
    new_output numeric(10,4) NOT NULL,
    upstream_id text,
    changed_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: model_registry; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.model_registry (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    provider text NOT NULL,
    litellm_model text NOT NULL,
    tier text NOT NULL,
    capabilities text[] DEFAULT '{}'::text[],
    context_window integer DEFAULT 200000 NOT NULL,
    input_cost_per_million numeric(10,4) NOT NULL,
    output_cost_per_million numeric(10,4) NOT NULL,
    max_tokens integer DEFAULT 8192 NOT NULL,
    latency_tier text DEFAULT 'medium'::text NOT NULL,
    fallback text,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    requires_workstation boolean DEFAULT false NOT NULL,
    privacy_tier text DEFAULT 'cloud'::text NOT NULL,
    release_date date,
    favorited boolean DEFAULT false NOT NULL,
    health_status text,
    health_error_category text,
    health_error_message text,
    health_latency_ms integer,
    health_tested_at timestamp with time zone,
    context_health_overrides jsonb,
    CONSTRAINT model_registry_health_error_category_check CHECK (((health_error_category IS NULL) OR (health_error_category = ANY (ARRAY['invalid_model_name'::text, 'missing_api_key'::text, 'authentication_failed'::text, 'provider_unreachable'::text, 'rate_limited'::text, 'unsupported_parameter'::text, 'quota_or_billing_error'::text, 'timeout'::text, 'bad_litellm_mapping'::text, 'unknown_error'::text])))),
    CONSTRAINT model_registry_health_status_check CHECK (((health_status IS NULL) OR (health_status = ANY (ARRAY['working'::text, 'failed'::text, 'skipped'::text, 'unknown'::text])))),
    CONSTRAINT model_registry_latency_tier_check CHECK ((latency_tier = ANY (ARRAY['fast'::text, 'medium'::text, 'slow'::text]))),
    CONSTRAINT model_registry_tier_check CHECK ((tier = ANY (ARRAY['fast'::text, 'balanced'::text, 'frontier'::text])))
);


--
-- Name: COLUMN model_registry.health_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.model_registry.health_status IS 'Result of the most recent "hi" connection test. NULL = never tested.';


--
-- Name: COLUMN model_registry.health_error_category; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.model_registry.health_error_category IS 'Categorized failure reason; matches the categorizeError() taxonomy in lib/model-health.ts.';


--
-- Name: COLUMN model_registry.health_latency_ms; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.model_registry.health_latency_ms IS 'Round-trip latency of the test request, if it returned a response.';


--
-- Name: COLUMN model_registry.health_tested_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.model_registry.health_tested_at IS 'Timestamp of the most recent health check (success or failure).';


--
-- Name: multi_agent_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.multi_agent_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    role text NOT NULL,
    direction text NOT NULL,
    content text NOT NULL,
    model_used text NOT NULL,
    cost_usd numeric(10,6) DEFAULT 0 NOT NULL,
    tokens_in integer DEFAULT 0 NOT NULL,
    tokens_out integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT multi_agent_messages_direction_check CHECK ((direction = ANY (ARRAY['inbound'::text, 'outbound'::text]))),
    CONSTRAINT multi_agent_messages_role_check CHECK ((role = ANY (ARRAY['orchestrator'::text, 'planner'::text, 'builder'::text])))
);


--
-- Name: multi_agent_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.multi_agent_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    conversation_id uuid,
    tier text NOT NULL,
    orchestrator_model text NOT NULL,
    planner_model text,
    builder_model text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    revision_count integer DEFAULT 0 NOT NULL,
    max_duration_seconds integer DEFAULT 1800 NOT NULL,
    user_prompt text NOT NULL,
    final_output text,
    error text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT multi_agent_runs_max_duration_seconds_check CHECK (((max_duration_seconds >= 300) AND (max_duration_seconds <= 14400))),
    CONSTRAINT multi_agent_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'verifying'::text, 'revising'::text, 'complete'::text, 'blocked'::text, 'failed'::text]))),
    CONSTRAINT multi_agent_runs_tier_check CHECK ((tier = ANY (ARRAY['two_agent'::text, 'three_agent'::text]))),
    CONSTRAINT planner_model_matches_tier CHECK ((((tier = 'two_agent'::text) AND (planner_model IS NULL)) OR ((tier = 'three_agent'::text) AND (planner_model IS NOT NULL))))
);


--
-- Name: openrouter_catalog_snapshot; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.openrouter_catalog_snapshot (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    raw jsonb NOT NULL,
    model_count integer NOT NULL,
    staged_count integer DEFAULT 0 NOT NULL,
    skipped_count integer DEFAULT 0 NOT NULL,
    error text,
    price_updates integer DEFAULT 0 NOT NULL
);


--
-- Name: pending_models; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pending_models (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    upstream_id text NOT NULL,
    proposed_name text NOT NULL,
    provider text DEFAULT 'openrouter'::text NOT NULL,
    proposed_tier text NOT NULL,
    proposed_input_cost numeric(10,4) NOT NULL,
    proposed_output_cost numeric(10,4) NOT NULL,
    proposed_context_window integer DEFAULT 200000 NOT NULL,
    proposed_max_tokens integer DEFAULT 8192 NOT NULL,
    proposed_litellm_model text NOT NULL,
    capabilities text[] DEFAULT '{}'::text[] NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    discovered_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    proposed_release_date date,
    CONSTRAINT pending_models_proposed_tier_check CHECK ((proposed_tier = ANY (ARRAY['fast'::text, 'balanced'::text, 'frontier'::text]))),
    CONSTRAINT pending_models_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: plan_cards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.plan_cards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    summary text NOT NULL,
    steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    estimated_cost_min numeric(10,6),
    estimated_cost_max numeric(10,6),
    estimated_duration_seconds_min integer,
    estimated_duration_seconds_max integer,
    external_resources jsonb DEFAULT '{}'::jsonb NOT NULL,
    sensitive_operations jsonb DEFAULT '[]'::jsonb NOT NULL,
    output_format text,
    status public.plan_card_status DEFAULT 'pending_approval'::public.plan_card_status NOT NULL,
    approved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: project_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_candidates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_prompt text NOT NULL,
    summary text NOT NULL,
    proposed_name text NOT NULL,
    proposed_slug text NOT NULL,
    proposed_description text,
    proposed_goals jsonb DEFAULT '[]'::jsonb NOT NULL,
    proposed_folder_path text,
    proposed_memory_scope text DEFAULT 'project'::text NOT NULL,
    memory_seed jsonb DEFAULT '[]'::jsonb NOT NULL,
    child_workflow_candidate_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    recommended_skill_slugs text[] DEFAULT '{}'::text[] NOT NULL,
    estimated_cost_min_usd numeric(10,4),
    estimated_cost_max_usd numeric(10,4),
    estimated_duration_seconds integer,
    gap_report jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text DEFAULT 'pending_approval'::text NOT NULL,
    rejection_reason text,
    approved_project_id uuid,
    created_by text DEFAULT 'synthesizer-agent'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_at timestamp with time zone,
    rejected_at timestamp with time zone,
    CONSTRAINT project_candidates_status_check CHECK ((status = ANY (ARRAY['pending_approval'::text, 'approved'::text, 'edited'::text, 'rejected'::text, 'superseded'::text])))
);


--
-- Name: project_widgets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_widgets (
    project_id uuid NOT NULL,
    widget_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text,
    memory_scope text DEFAULT 'isolated'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    folder_path text,
    color text,
    archived boolean DEFAULT false NOT NULL,
    CONSTRAINT projects_memory_scope_check CHECK ((memory_scope = ANY (ARRAY['isolated'::text, 'shared'::text])))
);


--
-- Name: prompt_patterns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.prompt_patterns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_ids uuid[] NOT NULL,
    centroid_embedding public.vector(1536),
    pattern_description text,
    task_count integer DEFAULT 2 NOT NULL,
    status text DEFAULT 'detected'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT prompt_patterns_status_check CHECK ((status = ANY (ARRAY['detected'::text, 'generating'::text, 'testing'::text, 'validated'::text, 'presented'::text, 'approved'::text, 'rejected'::text, 'dismissed'::text])))
);


--
-- Name: provider_cost_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.provider_cost_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_name text NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    provider_reported_cost_usd numeric(12,4) NOT NULL,
    source text DEFAULT 'manual'::text NOT NULL,
    raw_json jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT provider_cost_snapshots_check CHECK ((period_end >= period_start)),
    CONSTRAINT provider_cost_snapshots_provider_reported_cost_usd_check CHECK ((provider_reported_cost_usd >= (0)::numeric)),
    CONSTRAINT provider_cost_snapshots_source_check CHECK ((source = ANY (ARRAY['manual'::text, 'api'::text, 'webhook'::text])))
);


--
-- Name: push_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: reflect_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reflect_reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    months integer DEFAULT 3 NOT NULL,
    body text NOT NULL,
    question text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    report_type text DEFAULT 'weekly'::text NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    summary text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: router_recommendations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.router_recommendations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    experiment_id uuid,
    task_type text NOT NULL,
    winning_model text NOT NULL,
    fallback_model text,
    cheap_model text,
    reason text,
    proposed_rule jsonb NOT NULL,
    status text DEFAULT 'staged'::text NOT NULL,
    decided_by text,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT router_recommendations_status_check CHECK ((status = ANY (ARRAY['staged'::text, 'accepted'::text, 'rejected'::text])))
);


--
-- Name: routing_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.routing_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    priority integer DEFAULT 100 NOT NULL,
    condition jsonb NOT NULL,
    action jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sand_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sand_config (
    id boolean DEFAULT true NOT NULL,
    default_model text DEFAULT 'auto'::text NOT NULL,
    max_parallel integer DEFAULT 3 NOT NULL,
    max_iterations integer DEFAULT 8 NOT NULL,
    test_command text DEFAULT 'npm test'::text NOT NULL,
    require_green_tests boolean DEFAULT true NOT NULL,
    auto_open_pr boolean DEFAULT true NOT NULL,
    network_egress boolean DEFAULT false NOT NULL,
    memory_enabled boolean DEFAULT true NOT NULL,
    allowed_commands text[] DEFAULT ARRAY['git'::text, 'npm'::text, 'pnpm'::text, 'node'::text, 'python'::text, 'pytest'::text, 'ls'::text, 'cat'::text, 'grep'::text, 'sed'::text, 'make'::text] NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sand_config_id_check CHECK (id)
);


--
-- Name: sand_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sand_events (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    ts timestamp with time zone DEFAULT now() NOT NULL,
    level text DEFAULT 'info'::text NOT NULL,
    phase text,
    message text NOT NULL
);


--
-- Name: sand_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.sand_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: sand_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.sand_events_id_seq OWNED BY public.sand_events.id;


--
-- Name: sand_memory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sand_memory (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    content text NOT NULL,
    kind text DEFAULT 'learning'::text NOT NULL,
    source_run_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sand_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sand_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    title text NOT NULL,
    task text NOT NULL,
    target_repo text,
    target_branch text DEFAULT 'main'::text NOT NULL,
    model text,
    status text DEFAULT 'queued'::text NOT NULL,
    phase text,
    progress integer DEFAULT 0 NOT NULL,
    sandbox_id text,
    sandbox_path text,
    plan jsonb,
    diff_summary text,
    files_changed integer DEFAULT 0 NOT NULL,
    lines_added integer DEFAULT 0 NOT NULL,
    lines_removed integer DEFAULT 0 NOT NULL,
    tests_total integer DEFAULT 0 NOT NULL,
    tests_passed integer DEFAULT 0 NOT NULL,
    tests_failed integer DEFAULT 0 NOT NULL,
    iterations integer DEFAULT 0 NOT NULL,
    branch_name text,
    pr_url text,
    cost_usd numeric(10,4) DEFAULT 0 NOT NULL,
    duration_ms bigint,
    owner text DEFAULT 'system'::text NOT NULL,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone
);


--
-- Name: sandbar_designs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sandbar_designs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    prompt text NOT NULL,
    category text DEFAULT 'other'::text NOT NULL,
    model text,
    status text DEFAULT 'pending'::text NOT NULL,
    html text,
    error text,
    parent_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sandbar_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'done'::text, 'error'::text])))
);


--
-- Name: TABLE sandbar_designs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.sandbar_designs IS 'History of SandBar Design generations (async build + durable output), tagged by category.';


--
-- Name: schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schedules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    cron text NOT NULL,
    timezone text DEFAULT 'America/Los_Angeles'::text NOT NULL,
    prompt text,
    assistant_id uuid,
    project_id uuid,
    conversation_id uuid,
    enabled boolean DEFAULT true NOT NULL,
    last_run_at timestamp with time zone,
    next_run_at timestamp with time zone,
    run_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workflow_id uuid,
    widget_id uuid,
    CONSTRAINT schedules_target_check CHECK ((((((prompt IS NOT NULL))::integer + ((workflow_id IS NOT NULL))::integer) + ((widget_id IS NOT NULL))::integer) = 1))
);


--
-- Name: security_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.security_config (
    id integer DEFAULT 1 NOT NULL,
    totp_secret text,
    totp_enabled boolean DEFAULT false NOT NULL,
    totp_pending boolean DEFAULT false NOT NULL,
    recovery_codes jsonb DEFAULT '[]'::jsonb NOT NULL,
    google_oauth_enabled boolean DEFAULT false NOT NULL,
    google_client_id text,
    google_client_secret text,
    google_allowed_emails jsonb DEFAULT '[]'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    session_epoch bigint DEFAULT 0 NOT NULL,
    auth_required boolean DEFAULT true NOT NULL,
    CONSTRAINT security_config_singleton CHECK ((id = 1))
);


--
-- Name: skill_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_candidates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pattern_id uuid NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text NOT NULL,
    category text,
    instructions text NOT NULL,
    required_tools text[] DEFAULT '{}'::text[],
    model_tier text DEFAULT 'any'::text,
    examples jsonb DEFAULT '[]'::jsonb,
    yaml_content text NOT NULL,
    test_results jsonb DEFAULT '[]'::jsonb,
    test_passed boolean,
    status text DEFAULT 'draft'::text NOT NULL,
    rejection_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT skill_candidates_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'testing'::text, 'validated'::text, 'pending_review'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: skill_discovery_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_discovery_candidates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    source_url text NOT NULL,
    source text DEFAULT 'github'::text NOT NULL,
    stars integer DEFAULT 0 NOT NULL,
    category text,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    instructions text,
    scan_risk text,
    scan_findings jsonb DEFAULT '[]'::jsonb NOT NULL,
    scanned_at timestamp with time zone,
    CONSTRAINT skill_discovery_candidates_scan_risk_check CHECK ((scan_risk = ANY (ARRAY['safe'::text, 'caution'::text, 'dangerous'::text]))),
    CONSTRAINT skill_discovery_candidates_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: skills; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skills (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text NOT NULL,
    category text,
    instructions text NOT NULL,
    required_tools text[] DEFAULT '{}'::text[],
    model_tier text DEFAULT 'any'::text,
    examples jsonb DEFAULT '[]'::jsonb,
    version integer DEFAULT 1 NOT NULL,
    file_path text,
    embedding public.vector(1536),
    search_vector tsvector,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    display_name text,
    license text,
    compatibility text,
    allowed_tools text,
    requires_tools text[],
    requires_toolsets text[],
    fallback_for_tools text[],
    fallback_for_toolsets text[],
    requires_modes text[],
    fallback_for_modes text[],
    personal boolean DEFAULT false NOT NULL,
    created_by text,
    schema_version text DEFAULT 'agentskills-v1'::text NOT NULL,
    is_external boolean DEFAULT false NOT NULL,
    source_path text
);


--
-- Name: subtasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.subtasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    key text NOT NULL,
    description text NOT NULL,
    assistant_id uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    depends_on text[] DEFAULT '{}'::text[],
    input_context jsonb DEFAULT '{}'::jsonb,
    output text,
    model_used text,
    input_tokens integer,
    output_tokens integer,
    latency_ms integer,
    attempt integer DEFAULT 1 NOT NULL,
    error_details jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT subtasks_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'queued'::text, 'executing'::text, 'awaiting_input'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
);


--
-- Name: tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    status text DEFAULT 'completed'::text NOT NULL,
    input_message text NOT NULL,
    output_message text,
    model_used text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(10,6),
    latency_ms integer,
    error_details jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    assistant_id uuid,
    plan jsonb,
    result text,
    is_orchestrated boolean DEFAULT false NOT NULL,
    embedding public.vector(1536),
    search_vector tsvector,
    project_id uuid,
    schedule_id uuid,
    updated_at timestamp with time zone DEFAULT now(),
    privacy_tier text DEFAULT 'cloud'::text NOT NULL,
    embedding_model text,
    lifecycle_phase public.lifecycle_phase DEFAULT 'intake'::public.lifecycle_phase NOT NULL,
    clarification_rounds integer DEFAULT 0 NOT NULL,
    confidence_score numeric(3,2),
    plan_card_id uuid,
    CONSTRAINT tasks_status_check CHECK ((status = ANY (ARRAY['received'::text, 'planning'::text, 'queued'::text, 'executing'::text, 'awaiting_input'::text, 'reviewing'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'blocked'::text])))
);


--
-- Name: telegram_chat_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.telegram_chat_state (
    chat_id bigint NOT NULL,
    privacy_required boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: tool_executions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tool_executions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subtask_id uuid,
    task_id uuid,
    tool_name text NOT NULL,
    input jsonb NOT NULL,
    output text,
    error text,
    duration_ms integer,
    status text DEFAULT 'running'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tool_executions_status_check CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text, 'timeout'::text])))
);


--
-- Name: tool_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tool_permissions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    assistant_id uuid NOT NULL,
    tool_id uuid NOT NULL,
    allowed boolean DEFAULT true NOT NULL,
    scope jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: tools; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tools (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    handler text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: trust_audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trust_audit_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_type public.trust_event_type NOT NULL,
    rule_id uuid,
    task_id uuid,
    pattern text NOT NULL,
    triggered_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: trust_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trust_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scope public.trust_scope NOT NULL,
    dimension public.trust_dimension NOT NULL,
    pattern text NOT NULL,
    effect public.trust_effect NOT NULL,
    task_id uuid,
    project_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    created_by_event_id uuid,
    CONSTRAINT trust_rules_check CHECK ((((scope = 'task'::public.trust_scope) AND (task_id IS NOT NULL) AND (project_id IS NULL)) OR ((scope = 'project'::public.trust_scope) AND (project_id IS NOT NULL) AND (task_id IS NULL)) OR ((scope = ANY (ARRAY['once'::public.trust_scope, 'always'::public.trust_scope])) AND (task_id IS NULL) AND (project_id IS NULL))))
);


--
-- Name: user_location; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_location (
    id integer DEFAULT 1 NOT NULL,
    label text,
    city text,
    region text,
    country text,
    latitude numeric(9,6),
    longitude numeric(9,6),
    timezone text DEFAULT 'America/Los_Angeles'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_location_id_check CHECK ((id = 1))
);


--
-- Name: user_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_preferences (
    id integer DEFAULT 1 NOT NULL,
    prefs jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_preferences_singleton CHECK ((id = 1))
);


--
-- Name: user_profile; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_profile (
    id integer DEFAULT 1 NOT NULL,
    username character varying(64) DEFAULT 'User'::character varying NOT NULL,
    avatar_url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    avatar_prompt text,
    context_inject_datetime boolean DEFAULT true NOT NULL,
    context_inject_location boolean DEFAULT true NOT NULL,
    context_verbosity text DEFAULT 'minimal'::text NOT NULL,
    email text,
    CONSTRAINT user_profile_context_verbosity_check CHECK ((context_verbosity = ANY (ARRAY['minimal'::text, 'detailed'::text]))),
    CONSTRAINT user_profile_id_check CHECK ((id = 1))
);


--
-- Name: vault_secrets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vault_secrets (
    name text NOT NULL,
    ciphertext text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    hint text DEFAULT ''::text NOT NULL,
    last_test_ok boolean,
    last_test_at timestamp with time zone,
    last_test_msg text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: wallet_alerts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wallet_alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    wallet_id uuid,
    severity text NOT NULL,
    title text NOT NULL,
    message text NOT NULL,
    alert_key text,
    is_read boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT wallet_alerts_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warning'::text, 'low'::text, 'critical'::text, 'error'::text])))
);


--
-- Name: widget_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.widget_candidates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text,
    tier character(1) DEFAULT 'A'::bpchar NOT NULL,
    ui_html text DEFAULT ''::text NOT NULL,
    manifest jsonb DEFAULT '{}'::jsonb NOT NULL,
    initial_state jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_prompt text,
    test_results jsonb DEFAULT '[]'::jsonb,
    test_passed boolean,
    status text DEFAULT 'draft'::text NOT NULL,
    rejection_reason text,
    materialized_widget_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    parent_widget_id uuid,
    kind text DEFAULT 'create'::text NOT NULL,
    CONSTRAINT widget_candidates_kind_check CHECK ((kind = ANY (ARRAY['create'::text, 'revise'::text]))),
    CONSTRAINT widget_candidates_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'testing'::text, 'validated'::text, 'pending_review'::text, 'approved'::text, 'rejected'::text]))),
    CONSTRAINT widget_candidates_tier_check CHECK ((tier = ANY (ARRAY['A'::bpchar, 'B'::bpchar, 'C'::bpchar])))
);


--
-- Name: widgets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.widgets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(128) NOT NULL,
    slug character varying(128) NOT NULL,
    description text,
    tier character(1) DEFAULT 'A'::bpchar NOT NULL,
    ui_html text DEFAULT ''::text NOT NULL,
    manifest jsonb DEFAULT '{}'::jsonb NOT NULL,
    state jsonb DEFAULT '{}'::jsonb NOT NULL,
    project_id uuid,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    privileged_approved jsonb DEFAULT '[]'::jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    archived_at timestamp with time zone,
    CONSTRAINT widgets_tier_check CHECK ((tier = ANY (ARRAY['A'::bpchar, 'B'::bpchar, 'C'::bpchar])))
);


--
-- Name: workflow_candidates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_candidates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_prompt text NOT NULL,
    summary text NOT NULL,
    proposed_name text NOT NULL,
    proposed_slug text NOT NULL,
    proposed_description text,
    nodes jsonb DEFAULT '[]'::jsonb NOT NULL,
    edges jsonb DEFAULT '[]'::jsonb NOT NULL,
    project_id uuid,
    estimated_cost_min_usd numeric(10,4),
    estimated_cost_max_usd numeric(10,4),
    estimated_duration_seconds integer,
    gap_report jsonb DEFAULT '[]'::jsonb NOT NULL,
    mock_execution_passed boolean,
    mock_execution_output jsonb,
    status text DEFAULT 'pending_approval'::text NOT NULL,
    rejection_reason text,
    approved_workflow_id uuid,
    created_by text DEFAULT 'synthesizer-agent'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_at timestamp with time zone,
    rejected_at timestamp with time zone,
    CONSTRAINT workflow_candidates_status_check CHECK ((status = ANY (ARRAY['pending_approval'::text, 'approved'::text, 'edited'::text, 'rejected'::text, 'superseded'::text])))
);


--
-- Name: workflow_chat_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_chat_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    trigger_node_id text NOT NULL,
    assistant_slug text,
    enabled boolean DEFAULT true NOT NULL,
    hit_count integer DEFAULT 0 NOT NULL,
    last_hit_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: workflow_event_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_event_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    trigger_node_id text NOT NULL,
    event_source text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    hit_count integer DEFAULT 0 NOT NULL,
    last_hit_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workflow_event_subscriptions_event_source_check CHECK ((event_source = ANY (ARRAY['task_completed'::text, 'agent_run_failed'::text, 'wallet_alert'::text, 'schedule_fired'::text, 'memory_changed'::text, 'workflow_run_failed'::text])))
);


--
-- Name: workflow_file_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_file_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    trigger_node_id text NOT NULL,
    path_glob text,
    enabled boolean DEFAULT true NOT NULL,
    hit_count integer DEFAULT 0 NOT NULL,
    last_hit_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: workflow_node_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_node_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    node_id text NOT NULL,
    node_type text NOT NULL,
    node_subtype text,
    status text DEFAULT 'pending'::text NOT NULL,
    input_payload jsonb,
    output_payload jsonb,
    error_message text,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    duration_ms integer,
    CONSTRAINT workflow_node_runs_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'succeeded'::text, 'failed'::text, 'skipped'::text])))
);


--
-- Name: workflow_pack_instances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_pack_instances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pack_id text NOT NULL,
    name text NOT NULL,
    agent_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: workflow_run_checkpoints; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_run_checkpoints (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    checkpoint_node_id text NOT NULL,
    status text DEFAULT 'awaiting'::text NOT NULL,
    upstream_snapshot jsonb,
    paused_at timestamp with time zone DEFAULT now() NOT NULL,
    resumed_at timestamp with time zone,
    resumed_by text,
    timeout_at timestamp with time zone,
    CONSTRAINT workflow_run_checkpoints_status_check CHECK ((status = ANY (ARRAY['awaiting'::text, 'resumed'::text, 'cancelled'::text])))
);


--
-- Name: workflow_run_instances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_run_instances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    group_node_id text NOT NULL,
    instance_index integer NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    input jsonb,
    output jsonb,
    error text,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workflow_run_instances_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'succeeded'::text, 'failed'::text, 'skipped'::text])))
);


--
-- Name: workflow_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    triggered_by text DEFAULT 'manual'::text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    output jsonb,
    error_message text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    duration_ms integer,
    cost_usd numeric(10,6) DEFAULT 0 NOT NULL,
    parent_run_id uuid,
    CONSTRAINT workflow_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'paused'::text]))),
    CONSTRAINT workflow_runs_triggered_by_check CHECK ((triggered_by = ANY (ARRAY['manual'::text, 'webhook'::text, 'cron'::text, 'agent'::text, 'test'::text, 'chat_message'::text, 'file_uploaded'::text, 'project_event'::text])))
);


--
-- Name: workflow_webhooks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflow_webhooks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    trigger_node_id text NOT NULL,
    path text NOT NULL,
    secret text,
    enabled boolean DEFAULT true NOT NULL,
    hit_count integer DEFAULT 0 NOT NULL,
    last_hit_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: workflows; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workflows (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(128) NOT NULL,
    slug character varying(128) NOT NULL,
    description text,
    nodes jsonb DEFAULT '[]'::jsonb NOT NULL,
    edges jsonb DEFAULT '[]'::jsonb NOT NULL,
    project_id uuid,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    archived boolean DEFAULT false NOT NULL,
    archived_at timestamp with time zone
);


--
-- Name: sand_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_events ALTER COLUMN id SET DEFAULT nextval('public.sand_events_id_seq'::regclass);


--
-- Name: agent_runs agent_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runs
    ADD CONSTRAINT agent_runs_pkey PRIMARY KEY (id);


--
-- Name: agent_steps agent_steps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_steps
    ADD CONSTRAINT agent_steps_pkey PRIMARY KEY (id);


--
-- Name: agents agents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_pkey PRIMARY KEY (id);


--
-- Name: agents agents_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_slug_key UNIQUE (slug);


--
-- Name: alert_routes alert_routes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_routes
    ADD CONSTRAINT alert_routes_pkey PRIMARY KEY (severity);


--
-- Name: alerts alerts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT alerts_pkey PRIMARY KEY (id);


--
-- Name: api_wallet_topups api_wallet_topups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_wallet_topups
    ADD CONSTRAINT api_wallet_topups_pkey PRIMARY KEY (id);


--
-- Name: api_wallets api_wallets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_wallets
    ADD CONSTRAINT api_wallets_pkey PRIMARY KEY (id);


--
-- Name: api_wallets api_wallets_provider_name_account_label_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_wallets
    ADD CONSTRAINT api_wallets_provider_name_account_label_key UNIQUE (provider_name, account_label);


--
-- Name: approval_config approval_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approval_config
    ADD CONSTRAINT approval_config_pkey PRIMARY KEY (id);


--
-- Name: approvals approvals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (id);


--
-- Name: apps apps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.apps
    ADD CONSTRAINT apps_pkey PRIMARY KEY (id);


--
-- Name: artifacts artifacts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_pkey PRIMARY KEY (id);


--
-- Name: assistant_mcp_servers assistant_mcp_servers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assistant_mcp_servers
    ADD CONSTRAINT assistant_mcp_servers_pkey PRIMARY KEY (assistant_id, mcp_server_id);


--
-- Name: assistants assistants_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assistants
    ADD CONSTRAINT assistants_name_key UNIQUE (name);


--
-- Name: assistants assistants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assistants
    ADD CONSTRAINT assistants_pkey PRIMARY KEY (id);


--
-- Name: assistants assistants_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assistants
    ADD CONSTRAINT assistants_slug_key UNIQUE (slug);


--
-- Name: autofill_feedback autofill_feedback_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.autofill_feedback
    ADD CONSTRAINT autofill_feedback_pkey PRIMARY KEY (id);


--
-- Name: autofill_memory autofill_memory_field_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.autofill_memory
    ADD CONSTRAINT autofill_memory_field_key_key UNIQUE (field_key);


--
-- Name: autofill_memory autofill_memory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.autofill_memory
    ADD CONSTRAINT autofill_memory_pkey PRIMARY KEY (id);


--
-- Name: autofill_policy autofill_policy_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.autofill_policy
    ADD CONSTRAINT autofill_policy_pkey PRIMARY KEY (id);


--
-- Name: browser_sessions browser_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.browser_sessions
    ADD CONSTRAINT browser_sessions_pkey PRIMARY KEY (id);


--
-- Name: channel_configs channel_configs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_configs
    ADD CONSTRAINT channel_configs_pkey PRIMARY KEY (id);


--
-- Name: clarification_rounds clarification_rounds_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.clarification_rounds
    ADD CONSTRAINT clarification_rounds_pkey PRIMARY KEY (id);


--
-- Name: clarification_rounds clarification_rounds_task_id_round_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.clarification_rounds
    ADD CONSTRAINT clarification_rounds_task_id_round_number_key UNIQUE (task_id, round_number);


--
-- Name: code_checkpoints code_checkpoints_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_checkpoints
    ADD CONSTRAINT code_checkpoints_pkey PRIMARY KEY (id);


--
-- Name: code_sessions code_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_sessions
    ADD CONSTRAINT code_sessions_pkey PRIMARY KEY (id);


--
-- Name: context_health_calibration_runs context_health_calibration_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.context_health_calibration_runs
    ADD CONSTRAINT context_health_calibration_runs_pkey PRIMARY KEY (id);


--
-- Name: conversations conversations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_pkey PRIMARY KEY (id);


--
-- Name: core_memory core_memory_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.core_memory
    ADD CONSTRAINT core_memory_key_key UNIQUE (key);


--
-- Name: core_memory core_memory_max_size; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.core_memory
    ADD CONSTRAINT core_memory_max_size CHECK ((public.sandcastles_core_memory_total_size() <= 2200)) NOT VALID;


--
-- Name: core_memory core_memory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.core_memory
    ADD CONSTRAINT core_memory_pkey PRIMARY KEY (id);


--
-- Name: cost_log cost_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cost_log
    ADD CONSTRAINT cost_log_pkey PRIMARY KEY (id);


--
-- Name: credentials credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credentials
    ADD CONSTRAINT credentials_pkey PRIMARY KEY (id);


--
-- Name: credentials credentials_service_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credentials
    ADD CONSTRAINT credentials_service_key UNIQUE (service);


--
-- Name: curator_config curator_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.curator_config
    ADD CONSTRAINT curator_config_pkey PRIMARY KEY (id);


--
-- Name: curator_log curator_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.curator_log
    ADD CONSTRAINT curator_log_pkey PRIMARY KEY (id);


--
-- Name: custom_integrations custom_integrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_integrations
    ADD CONSTRAINT custom_integrations_pkey PRIMARY KEY (id);


--
-- Name: deep_research_runs deep_research_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deep_research_runs
    ADD CONSTRAINT deep_research_runs_pkey PRIMARY KEY (id);


--
-- Name: deep_research_sources deep_research_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deep_research_sources
    ADD CONSTRAINT deep_research_sources_pkey PRIMARY KEY (id);


--
-- Name: deep_research_sources deep_research_sources_run_id_url_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deep_research_sources
    ADD CONSTRAINT deep_research_sources_run_id_url_key UNIQUE (run_id, url);


--
-- Name: deep_thought_sessions deep_thought_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deep_thought_sessions
    ADD CONSTRAINT deep_thought_sessions_pkey PRIMARY KEY (id);


--
-- Name: discord_channel_state discord_channel_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discord_channel_state
    ADD CONSTRAINT discord_channel_state_pkey PRIMARY KEY (channel_id);


--
-- Name: drawings drawings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drawings
    ADD CONSTRAINT drawings_pkey PRIMARY KEY (id);


--
-- Name: drawings drawings_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drawings
    ADD CONSTRAINT drawings_slug_key UNIQUE (slug);


--
-- Name: experiment_assignments experiment_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.experiment_assignments
    ADD CONSTRAINT experiment_assignments_pkey PRIMARY KEY (id);


--
-- Name: experiments experiments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.experiments
    ADD CONSTRAINT experiments_pkey PRIMARY KEY (id);


--
-- Name: fact_relationships fact_relationships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fact_relationships
    ADD CONSTRAINT fact_relationships_pkey PRIMARY KEY (id);


--
-- Name: facts facts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts
    ADD CONSTRAINT facts_pkey PRIMARY KEY (id);


--
-- Name: failure_analyses failure_analyses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.failure_analyses
    ADD CONSTRAINT failure_analyses_pkey PRIMARY KEY (id);


--
-- Name: files files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_pkey PRIMARY KEY (id);


--
-- Name: harness_runs harness_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_runs
    ADD CONSTRAINT harness_runs_pkey PRIMARY KEY (id);


--
-- Name: harness_trace_entries harness_trace_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_trace_entries
    ADD CONSTRAINT harness_trace_entries_pkey PRIMARY KEY (id);


--
-- Name: headhunter_config headhunter_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.headhunter_config
    ADD CONSTRAINT headhunter_config_pkey PRIMARY KEY (id);


--
-- Name: headhunter_experience headhunter_experience_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.headhunter_experience
    ADD CONSTRAINT headhunter_experience_pkey PRIMARY KEY (id);


--
-- Name: headhunter_jobs headhunter_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.headhunter_jobs
    ADD CONSTRAINT headhunter_jobs_pkey PRIMARY KEY (id);


--
-- Name: headhunter_runs headhunter_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.headhunter_runs
    ADD CONSTRAINT headhunter_runs_pkey PRIMARY KEY (id);


--
-- Name: heartbeat_beats heartbeat_beats_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heartbeat_beats
    ADD CONSTRAINT heartbeat_beats_pkey PRIMARY KEY (id);


--
-- Name: heartbeat_config heartbeat_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heartbeat_config
    ADD CONSTRAINT heartbeat_config_pkey PRIMARY KEY (id);


--
-- Name: idea_states idea_states_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.idea_states
    ADD CONSTRAINT idea_states_pkey PRIMARY KEY (idea_id);


--
-- Name: kairos_detector_config kairos_detector_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.kairos_detector_config
    ADD CONSTRAINT kairos_detector_config_pkey PRIMARY KEY (detector_id, key);


--
-- Name: kairos_detector_state kairos_detector_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.kairos_detector_state
    ADD CONSTRAINT kairos_detector_state_pkey PRIMARY KEY (detector_id);


--
-- Name: log_entries log_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.log_entries
    ADD CONSTRAINT log_entries_pkey PRIMARY KEY (id);


--
-- Name: mcp_servers mcp_servers_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mcp_servers
    ADD CONSTRAINT mcp_servers_name_key UNIQUE (name);


--
-- Name: mcp_servers mcp_servers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mcp_servers
    ADD CONSTRAINT mcp_servers_pkey PRIMARY KEY (id);


--
-- Name: media_models media_models_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_models
    ADD CONSTRAINT media_models_pkey PRIMARY KEY (id);


--
-- Name: media_models media_models_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_models
    ADD CONSTRAINT media_models_uq UNIQUE (modality, name);


--
-- Name: memory_summaries memory_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memory_summaries
    ADD CONSTRAINT memory_summaries_pkey PRIMARY KEY (id);


--
-- Name: message_attachments message_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_attachments
    ADD CONSTRAINT message_attachments_pkey PRIMARY KEY (message_id, file_id);


--
-- Name: message_feedback message_feedback_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_feedback
    ADD CONSTRAINT message_feedback_pkey PRIMARY KEY (id);


--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);


--
-- Name: meta_harness_changes meta_harness_changes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meta_harness_changes
    ADD CONSTRAINT meta_harness_changes_pkey PRIMARY KEY (id);


--
-- Name: meta_harness_config meta_harness_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meta_harness_config
    ADD CONSTRAINT meta_harness_config_pkey PRIMARY KEY (id);


--
-- Name: model_price_history model_price_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.model_price_history
    ADD CONSTRAINT model_price_history_pkey PRIMARY KEY (id);


--
-- Name: model_registry model_registry_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.model_registry
    ADD CONSTRAINT model_registry_name_key UNIQUE (name);


--
-- Name: model_registry model_registry_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.model_registry
    ADD CONSTRAINT model_registry_pkey PRIMARY KEY (id);


--
-- Name: multi_agent_messages multi_agent_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.multi_agent_messages
    ADD CONSTRAINT multi_agent_messages_pkey PRIMARY KEY (id);


--
-- Name: multi_agent_runs multi_agent_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.multi_agent_runs
    ADD CONSTRAINT multi_agent_runs_pkey PRIMARY KEY (id);


--
-- Name: openrouter_catalog_snapshot openrouter_catalog_snapshot_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openrouter_catalog_snapshot
    ADD CONSTRAINT openrouter_catalog_snapshot_pkey PRIMARY KEY (id);


--
-- Name: pending_models pending_models_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_models
    ADD CONSTRAINT pending_models_pkey PRIMARY KEY (id);


--
-- Name: pending_models pending_models_proposed_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pending_models
    ADD CONSTRAINT pending_models_proposed_name_key UNIQUE (proposed_name);


--
-- Name: plan_cards plan_cards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_cards
    ADD CONSTRAINT plan_cards_pkey PRIMARY KEY (id);


--
-- Name: project_candidates project_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_candidates
    ADD CONSTRAINT project_candidates_pkey PRIMARY KEY (id);


--
-- Name: project_widgets project_widgets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_widgets
    ADD CONSTRAINT project_widgets_pkey PRIMARY KEY (project_id, widget_id);


--
-- Name: projects projects_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_name_key UNIQUE (name);


--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);


--
-- Name: projects projects_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_slug_key UNIQUE (slug);


--
-- Name: prompt_patterns prompt_patterns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.prompt_patterns
    ADD CONSTRAINT prompt_patterns_pkey PRIMARY KEY (id);


--
-- Name: provider_cost_snapshots provider_cost_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.provider_cost_snapshots
    ADD CONSTRAINT provider_cost_snapshots_pkey PRIMARY KEY (id);


--
-- Name: push_subscriptions push_subscriptions_endpoint_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_endpoint_key UNIQUE (endpoint);


--
-- Name: push_subscriptions push_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);


--
-- Name: reflect_reports reflect_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reflect_reports
    ADD CONSTRAINT reflect_reports_pkey PRIMARY KEY (id);


--
-- Name: reports reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reports
    ADD CONSTRAINT reports_pkey PRIMARY KEY (id);


--
-- Name: router_recommendations router_recommendations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.router_recommendations
    ADD CONSTRAINT router_recommendations_pkey PRIMARY KEY (id);


--
-- Name: routing_rules routing_rules_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.routing_rules
    ADD CONSTRAINT routing_rules_name_key UNIQUE (name);


--
-- Name: routing_rules routing_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.routing_rules
    ADD CONSTRAINT routing_rules_pkey PRIMARY KEY (id);


--
-- Name: sand_config sand_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_config
    ADD CONSTRAINT sand_config_pkey PRIMARY KEY (id);


--
-- Name: sand_events sand_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_events
    ADD CONSTRAINT sand_events_pkey PRIMARY KEY (id);


--
-- Name: sand_memory sand_memory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_memory
    ADD CONSTRAINT sand_memory_pkey PRIMARY KEY (id);


--
-- Name: sand_runs sand_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_runs
    ADD CONSTRAINT sand_runs_pkey PRIMARY KEY (id);


--
-- Name: sandbar_designs sandbar_designs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sandbar_designs
    ADD CONSTRAINT sandbar_designs_pkey PRIMARY KEY (id);


--
-- Name: schedules schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (id);


--
-- Name: security_config security_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_config
    ADD CONSTRAINT security_config_pkey PRIMARY KEY (id);


--
-- Name: skill_candidates skill_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_candidates
    ADD CONSTRAINT skill_candidates_pkey PRIMARY KEY (id);


--
-- Name: skills skill_compatibility_length; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.skills
    ADD CONSTRAINT skill_compatibility_length CHECK (((compatibility IS NULL) OR (length(compatibility) <= 500))) NOT VALID;


--
-- Name: skills skill_description_length; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.skills
    ADD CONSTRAINT skill_description_length CHECK (((length(description) >= 1) AND (length(description) <= 1024))) NOT VALID;


--
-- Name: skill_discovery_candidates skill_discovery_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_discovery_candidates
    ADD CONSTRAINT skill_discovery_candidates_pkey PRIMARY KEY (id);


--
-- Name: skill_discovery_candidates skill_discovery_candidates_source_url_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_discovery_candidates
    ADD CONSTRAINT skill_discovery_candidates_source_url_key UNIQUE (source_url);


--
-- Name: skills skill_slug_format; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.skills
    ADD CONSTRAINT skill_slug_format CHECK (((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (length(slug) <= 64))) NOT VALID;


--
-- Name: skills skills_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_name_key UNIQUE (name);


--
-- Name: skills skills_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_pkey PRIMARY KEY (id);


--
-- Name: skills skills_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_slug_key UNIQUE (slug);


--
-- Name: subtasks subtasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subtasks
    ADD CONSTRAINT subtasks_pkey PRIMARY KEY (id);


--
-- Name: tasks tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);


--
-- Name: telegram_chat_state telegram_chat_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.telegram_chat_state
    ADD CONSTRAINT telegram_chat_state_pkey PRIMARY KEY (chat_id);


--
-- Name: tool_executions tool_executions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_executions
    ADD CONSTRAINT tool_executions_pkey PRIMARY KEY (id);


--
-- Name: tool_permissions tool_permissions_assistant_id_tool_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_permissions
    ADD CONSTRAINT tool_permissions_assistant_id_tool_id_key UNIQUE (assistant_id, tool_id);


--
-- Name: tool_permissions tool_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_permissions
    ADD CONSTRAINT tool_permissions_pkey PRIMARY KEY (id);


--
-- Name: tools tools_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tools
    ADD CONSTRAINT tools_name_key UNIQUE (name);


--
-- Name: tools tools_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tools
    ADD CONSTRAINT tools_pkey PRIMARY KEY (id);


--
-- Name: trust_audit_log trust_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trust_audit_log
    ADD CONSTRAINT trust_audit_log_pkey PRIMARY KEY (id);


--
-- Name: trust_rules trust_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trust_rules
    ADD CONSTRAINT trust_rules_pkey PRIMARY KEY (id);


--
-- Name: user_location user_location_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_location
    ADD CONSTRAINT user_location_pkey PRIMARY KEY (id);


--
-- Name: user_preferences user_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_preferences
    ADD CONSTRAINT user_preferences_pkey PRIMARY KEY (id);


--
-- Name: user_profile user_profile_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_profile
    ADD CONSTRAINT user_profile_pkey PRIMARY KEY (id);


--
-- Name: vault_secrets vault_secrets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vault_secrets
    ADD CONSTRAINT vault_secrets_pkey PRIMARY KEY (name);


--
-- Name: wallet_alerts wallet_alerts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallet_alerts
    ADD CONSTRAINT wallet_alerts_pkey PRIMARY KEY (id);


--
-- Name: widget_candidates widget_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widget_candidates
    ADD CONSTRAINT widget_candidates_pkey PRIMARY KEY (id);


--
-- Name: widgets widgets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widgets
    ADD CONSTRAINT widgets_pkey PRIMARY KEY (id);


--
-- Name: widgets widgets_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widgets
    ADD CONSTRAINT widgets_slug_key UNIQUE (slug);


--
-- Name: workflow_candidates workflow_candidates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_candidates
    ADD CONSTRAINT workflow_candidates_pkey PRIMARY KEY (id);


--
-- Name: workflow_chat_subscriptions workflow_chat_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_chat_subscriptions
    ADD CONSTRAINT workflow_chat_subscriptions_pkey PRIMARY KEY (id);


--
-- Name: workflow_chat_subscriptions workflow_chat_subscriptions_workflow_id_trigger_node_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_chat_subscriptions
    ADD CONSTRAINT workflow_chat_subscriptions_workflow_id_trigger_node_id_key UNIQUE (workflow_id, trigger_node_id);


--
-- Name: workflow_event_subscriptions workflow_event_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_event_subscriptions
    ADD CONSTRAINT workflow_event_subscriptions_pkey PRIMARY KEY (id);


--
-- Name: workflow_event_subscriptions workflow_event_subscriptions_workflow_id_trigger_node_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_event_subscriptions
    ADD CONSTRAINT workflow_event_subscriptions_workflow_id_trigger_node_id_key UNIQUE (workflow_id, trigger_node_id);


--
-- Name: workflow_file_subscriptions workflow_file_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_file_subscriptions
    ADD CONSTRAINT workflow_file_subscriptions_pkey PRIMARY KEY (id);


--
-- Name: workflow_file_subscriptions workflow_file_subscriptions_workflow_id_trigger_node_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_file_subscriptions
    ADD CONSTRAINT workflow_file_subscriptions_workflow_id_trigger_node_id_key UNIQUE (workflow_id, trigger_node_id);


--
-- Name: workflow_node_runs workflow_node_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_node_runs
    ADD CONSTRAINT workflow_node_runs_pkey PRIMARY KEY (id);


--
-- Name: workflow_pack_instances workflow_pack_instances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_pack_instances
    ADD CONSTRAINT workflow_pack_instances_pkey PRIMARY KEY (id);


--
-- Name: workflow_run_checkpoints workflow_run_checkpoints_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_run_checkpoints
    ADD CONSTRAINT workflow_run_checkpoints_pkey PRIMARY KEY (id);


--
-- Name: workflow_run_checkpoints workflow_run_checkpoints_run_id_checkpoint_node_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_run_checkpoints
    ADD CONSTRAINT workflow_run_checkpoints_run_id_checkpoint_node_id_key UNIQUE (run_id, checkpoint_node_id);


--
-- Name: workflow_run_instances workflow_run_instances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_run_instances
    ADD CONSTRAINT workflow_run_instances_pkey PRIMARY KEY (id);


--
-- Name: workflow_run_instances workflow_run_instances_run_id_group_node_id_instance_index_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_run_instances
    ADD CONSTRAINT workflow_run_instances_run_id_group_node_id_instance_index_key UNIQUE (run_id, group_node_id, instance_index);


--
-- Name: workflow_runs workflow_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (id);


--
-- Name: workflow_webhooks workflow_webhooks_path_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_webhooks
    ADD CONSTRAINT workflow_webhooks_path_key UNIQUE (path);


--
-- Name: workflow_webhooks workflow_webhooks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_webhooks
    ADD CONSTRAINT workflow_webhooks_pkey PRIMARY KEY (id);


--
-- Name: workflow_webhooks workflow_webhooks_workflow_id_trigger_node_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_webhooks
    ADD CONSTRAINT workflow_webhooks_workflow_id_trigger_node_id_key UNIQUE (workflow_id, trigger_node_id);


--
-- Name: workflows workflows_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT workflows_pkey PRIMARY KEY (id);


--
-- Name: workflows workflows_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflows
    ADD CONSTRAINT workflows_slug_key UNIQUE (slug);


--
-- Name: conversations_archived_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX conversations_archived_idx ON public.conversations USING btree (archived_at DESC) WHERE (archived = true);


--
-- Name: headhunter_jobs_dedup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX headhunter_jobs_dedup_idx ON public.headhunter_jobs USING btree (lower(title), lower(company));


--
-- Name: headhunter_jobs_favorite_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX headhunter_jobs_favorite_idx ON public.headhunter_jobs USING btree (favorite) WHERE favorite;


--
-- Name: headhunter_jobs_score_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX headhunter_jobs_score_idx ON public.headhunter_jobs USING btree (score DESC NULLS LAST);


--
-- Name: headhunter_jobs_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX headhunter_jobs_status_idx ON public.headhunter_jobs USING btree (status);


--
-- Name: headhunter_jobs_url_hash_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX headhunter_jobs_url_hash_idx ON public.headhunter_jobs USING btree (url_hash);


--
-- Name: headhunter_runs_started_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX headhunter_runs_started_idx ON public.headhunter_runs USING btree (started_at DESC);


--
-- Name: idea_states_votes_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idea_states_votes_idx ON public.idea_states USING btree (votes DESC);


--
-- Name: idx_agent_runs_agent_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agent_runs_agent_id ON public.agent_runs USING btree (agent_id);


--
-- Name: idx_agent_runs_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agent_runs_created_at ON public.agent_runs USING btree (created_at DESC);


--
-- Name: idx_agent_runs_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agent_runs_status ON public.agent_runs USING btree (status);


--
-- Name: idx_agent_steps_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agent_steps_model ON public.agent_steps USING btree (model) WHERE (model IS NOT NULL);


--
-- Name: idx_agent_steps_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agent_steps_run_id ON public.agent_steps USING btree (run_id);


--
-- Name: idx_agent_steps_run_step; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agent_steps_run_step ON public.agent_steps USING btree (run_id, step_number);


--
-- Name: idx_agents_is_template; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agents_is_template ON public.agents USING btree (is_template);


--
-- Name: idx_agents_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_agents_slug ON public.agents USING btree (slug);


--
-- Name: idx_alerts_dedup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_dedup ON public.wallet_alerts USING btree (alert_key, created_at DESC) WHERE (alert_key IS NOT NULL);


--
-- Name: idx_alerts_dedupe_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_alerts_dedupe_active ON public.alerts USING btree (detector_id, dedupe_key) WHERE (resolved_at IS NULL);


--
-- Name: idx_alerts_detector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_detector ON public.alerts USING btree (detector_id);


--
-- Name: idx_alerts_last_seen; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_last_seen ON public.alerts USING btree (last_seen_at DESC);


--
-- Name: idx_alerts_severity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_severity ON public.alerts USING btree (severity);


--
-- Name: idx_alerts_unack; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_unack ON public.alerts USING btree (acknowledged_at) WHERE (acknowledged_at IS NULL);


--
-- Name: idx_alerts_unread; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_unread ON public.wallet_alerts USING btree (created_at DESC) WHERE (is_read = false);


--
-- Name: idx_alerts_wallet; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alerts_wallet ON public.wallet_alerts USING btree (wallet_id, created_at DESC);


--
-- Name: idx_api_wallets_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_wallets_active ON public.api_wallets USING btree (is_active) WHERE (is_active = true);


--
-- Name: idx_api_wallets_provider; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_wallets_provider ON public.api_wallets USING btree (provider_name);


--
-- Name: idx_approvals_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_approvals_status ON public.approvals USING btree (status);


--
-- Name: idx_approvals_subtask_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_approvals_subtask_id ON public.approvals USING btree (subtask_id);


--
-- Name: idx_approvals_target; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_approvals_target ON public.approvals USING btree (target_kind, target_id);


--
-- Name: idx_apps_favorite; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_apps_favorite ON public.apps USING btree (favorite);


--
-- Name: idx_apps_sort; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_apps_sort ON public.apps USING btree (sort_order);


--
-- Name: idx_artifacts_conversation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_artifacts_conversation ON public.artifacts USING btree (conversation_id, created_at DESC);


--
-- Name: idx_artifacts_message; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_artifacts_message ON public.artifacts USING btree (message_id) WHERE (message_id IS NOT NULL);


--
-- Name: idx_artifacts_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_artifacts_parent ON public.artifacts USING btree (parent_artifact_id) WHERE (parent_artifact_id IS NOT NULL);


--
-- Name: idx_artifacts_parent_folder; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_artifacts_parent_folder ON public.artifacts USING btree (parent_folder_id) WHERE (parent_folder_id IS NOT NULL);


--
-- Name: idx_artifacts_project_saved; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_artifacts_project_saved ON public.artifacts USING btree (project_id, is_saved_to_project) WHERE (project_id IS NOT NULL);


--
-- Name: idx_assistants_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_assistants_default ON public.assistants USING btree (is_default) WHERE (is_default = true);


--
-- Name: idx_assistants_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_assistants_enabled ON public.assistants USING btree (enabled) WHERE (enabled = true);


--
-- Name: idx_assistants_favorite; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_assistants_favorite ON public.assistants USING btree (favorite) WHERE (favorite = true);


--
-- Name: idx_assistants_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_assistants_slug ON public.assistants USING btree (slug);


--
-- Name: idx_browser_sessions_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_browser_sessions_updated ON public.browser_sessions USING btree (updated_at DESC);


--
-- Name: idx_chat_subs_any_assistant; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_chat_subs_any_assistant ON public.workflow_chat_subscriptions USING btree (workflow_id) WHERE ((enabled = true) AND (assistant_slug IS NULL));


--
-- Name: idx_chat_subs_assistant_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_chat_subs_assistant_slug ON public.workflow_chat_subscriptions USING btree (assistant_slug) WHERE ((enabled = true) AND (assistant_slug IS NOT NULL));


--
-- Name: idx_chc_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_chc_created ON public.context_health_calibration_runs USING btree (created_at DESC);


--
-- Name: idx_chc_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_chc_model ON public.context_health_calibration_runs USING btree (model_name);


--
-- Name: idx_clarification_rounds_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_clarification_rounds_task ON public.clarification_rounds USING btree (task_id);


--
-- Name: idx_code_checkpoints_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_checkpoints_session ON public.code_checkpoints USING btree (session_id, created_at DESC);


--
-- Name: idx_code_sessions_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_sessions_updated ON public.code_sessions USING btree (updated_at DESC);


--
-- Name: idx_conversations_privacy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_conversations_privacy ON public.conversations USING btree (privacy_tier);


--
-- Name: idx_conversations_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_conversations_project ON public.conversations USING btree (project_id);


--
-- Name: idx_conversations_starred; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_conversations_starred ON public.conversations USING btree (starred_at DESC) WHERE (starred = true);


--
-- Name: idx_cost_log_assistant; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cost_log_assistant ON public.cost_log USING btree (assistant_slug) WHERE (assistant_slug IS NOT NULL);


--
-- Name: idx_cost_log_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cost_log_created ON public.cost_log USING btree (created_at DESC);


--
-- Name: idx_cost_log_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cost_log_model ON public.cost_log USING btree (model_name);


--
-- Name: idx_cost_log_model_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cost_log_model_created ON public.cost_log USING btree (model_name, created_at DESC);


--
-- Name: idx_cost_log_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cost_log_task ON public.cost_log USING btree (task_id);


--
-- Name: idx_curator_log_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_curator_log_created ON public.curator_log USING btree (created_at DESC);


--
-- Name: idx_deep_research_runs_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deep_research_runs_created ON public.deep_research_runs USING btree (created_at DESC);


--
-- Name: idx_deep_research_sources_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deep_research_sources_run ON public.deep_research_sources USING btree (run_id);


--
-- Name: idx_deep_thought_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deep_thought_status ON public.deep_thought_sessions USING btree (status, created_at DESC);


--
-- Name: idx_drawings_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_drawings_active ON public.drawings USING btree (updated_at DESC) WHERE (archived_at IS NULL);


--
-- Name: idx_drawings_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_drawings_slug ON public.drawings USING btree (slug);


--
-- Name: idx_drawings_updated_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_drawings_updated_at ON public.drawings USING btree (updated_at DESC);


--
-- Name: idx_event_subs_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_event_subs_source ON public.workflow_event_subscriptions USING btree (event_source) WHERE (enabled = true);


--
-- Name: idx_exp_assignments_experiment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_exp_assignments_experiment ON public.experiment_assignments USING btree (experiment_id);


--
-- Name: idx_exp_assignments_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_exp_assignments_task ON public.experiment_assignments USING btree (task_id);


--
-- Name: idx_exp_assignments_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_exp_assignments_unique ON public.experiment_assignments USING btree (experiment_id, task_id);


--
-- Name: idx_experiments_kind; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_experiments_kind ON public.experiments USING btree (experiment_kind) WHERE (experiment_kind IS NOT NULL);


--
-- Name: idx_experiments_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_experiments_status ON public.experiments USING btree (status);


--
-- Name: idx_experiments_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_experiments_type ON public.experiments USING btree (experiment_type);


--
-- Name: idx_fact_rels_a; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fact_rels_a ON public.fact_relationships USING btree (fact_id_a);


--
-- Name: idx_fact_rels_b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fact_rels_b ON public.fact_relationships USING btree (fact_id_b);


--
-- Name: idx_fact_rels_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fact_rels_type ON public.fact_relationships USING btree (relationship_type);


--
-- Name: idx_facts_embedding_hnsw; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_embedding_hnsw ON public.facts USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: idx_facts_predicate; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_predicate ON public.facts USING btree (predicate);


--
-- Name: idx_facts_privacy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_privacy ON public.facts USING btree (privacy_tier);


--
-- Name: idx_facts_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_project ON public.facts USING btree (project_id);


--
-- Name: idx_facts_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_search ON public.facts USING gin (search_vector);


--
-- Name: idx_facts_source_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_source_task ON public.facts USING btree (source_task_id);


--
-- Name: idx_facts_subject; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_subject ON public.facts USING btree (subject);


--
-- Name: idx_facts_valid; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_valid ON public.facts USING btree (valid_from, valid_to);


--
-- Name: idx_failure_analyses_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_failure_analyses_created ON public.failure_analyses USING btree (created_at DESC);


--
-- Name: idx_failure_analyses_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_failure_analyses_task ON public.failure_analyses USING btree (task_id);


--
-- Name: idx_file_subs_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_file_subs_enabled ON public.workflow_file_subscriptions USING btree (enabled) WHERE (enabled = true);


--
-- Name: idx_files_conversation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_files_conversation ON public.files USING btree (conversation_id) WHERE (conversation_id IS NOT NULL);


--
-- Name: idx_files_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_files_project ON public.files USING btree (project_id) WHERE (project_id IS NOT NULL);


--
-- Name: idx_files_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_files_status ON public.files USING btree (status);


--
-- Name: idx_harness_runs_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_harness_runs_created ON public.harness_runs USING btree (created_at DESC);


--
-- Name: idx_harness_runs_experiment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_harness_runs_experiment ON public.harness_runs USING btree (experiment_id);


--
-- Name: idx_harness_runs_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_harness_runs_model ON public.harness_runs USING btree (model);


--
-- Name: idx_heartbeat_beats_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_heartbeat_beats_created ON public.heartbeat_beats USING btree (created_at DESC);


--
-- Name: idx_hh_exp_topic; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_hh_exp_topic ON public.headhunter_experience USING btree (lower(topic));


--
-- Name: idx_log_entries_component; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_log_entries_component ON public.log_entries USING btree (component);


--
-- Name: idx_log_entries_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_log_entries_created ON public.log_entries USING btree (created_at DESC);


--
-- Name: idx_log_entries_level; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_log_entries_level ON public.log_entries USING btree (level);


--
-- Name: idx_log_entries_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_log_entries_task ON public.log_entries USING btree (task_id);


--
-- Name: idx_mcp_servers_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mcp_servers_category ON public.mcp_servers USING btree (category);


--
-- Name: idx_mcp_servers_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mcp_servers_enabled ON public.mcp_servers USING btree (enabled) WHERE (enabled = true);


--
-- Name: idx_media_models_modality; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_models_modality ON public.media_models USING btree (modality);


--
-- Name: idx_memory_summaries_conversation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_memory_summaries_conversation ON public.memory_summaries USING btree (conversation_id);


--
-- Name: idx_message_attachments_file; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_attachments_file ON public.message_attachments USING btree (file_id);


--
-- Name: idx_message_feedback_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_feedback_created ON public.message_feedback USING btree (created_at DESC);


--
-- Name: idx_message_feedback_message; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_feedback_message ON public.message_feedback USING btree (message_id);


--
-- Name: idx_message_feedback_rating; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_message_feedback_rating ON public.message_feedback USING btree (rating);


--
-- Name: idx_messages_assistant_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_assistant_id ON public.messages USING btree (assistant_id);


--
-- Name: idx_messages_content_tsv; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_content_tsv ON public.messages USING gin (content_tsv);


--
-- Name: idx_messages_conversation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_conversation_id ON public.messages USING btree (conversation_id);


--
-- Name: idx_messages_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_created_at ON public.messages USING btree (created_at DESC);


--
-- Name: idx_messages_embedding_hnsw; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_embedding_hnsw ON public.messages USING hnsw (embedding public.vector_cosine_ops) WHERE (embedding IS NOT NULL);


--
-- Name: idx_messages_embedding_local_hnsw; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_embedding_local_hnsw ON public.messages USING hnsw (embedding_local public.vector_cosine_ops) WHERE (embedding_local IS NOT NULL);


--
-- Name: idx_messages_privacy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_privacy ON public.messages USING btree (privacy_tier);


--
-- Name: idx_messages_task_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_task_id ON public.messages USING btree (task_id) WHERE (task_id IS NOT NULL);


--
-- Name: idx_mhc_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mhc_created ON public.meta_harness_changes USING btree (created_at DESC);


--
-- Name: idx_mhc_report; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mhc_report ON public.meta_harness_changes USING btree (report_id);


--
-- Name: idx_mhc_risk; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mhc_risk ON public.meta_harness_changes USING btree (risk_level);


--
-- Name: idx_mhc_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mhc_status ON public.meta_harness_changes USING btree (status);


--
-- Name: idx_model_price_history_model_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_model_price_history_model_name ON public.model_price_history USING btree (model_name, changed_at DESC);


--
-- Name: idx_model_registry_favorited; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_model_registry_favorited ON public.model_registry USING btree (favorited) WHERE (favorited = true);


--
-- Name: idx_model_registry_health; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_model_registry_health ON public.model_registry USING btree (health_status) WHERE (health_status IS NOT NULL);


--
-- Name: idx_model_registry_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_model_registry_name ON public.model_registry USING btree (name);


--
-- Name: idx_model_registry_tier; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_model_registry_tier ON public.model_registry USING btree (tier);


--
-- Name: idx_multi_agent_messages_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_multi_agent_messages_created_at ON public.multi_agent_messages USING btree (created_at DESC);


--
-- Name: idx_multi_agent_messages_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_multi_agent_messages_run_id ON public.multi_agent_messages USING btree (run_id, created_at);


--
-- Name: idx_multi_agent_runs_conversation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_multi_agent_runs_conversation ON public.multi_agent_runs USING btree (conversation_id);


--
-- Name: idx_multi_agent_runs_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_multi_agent_runs_started_at ON public.multi_agent_runs USING btree (started_at DESC);


--
-- Name: idx_multi_agent_runs_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_multi_agent_runs_status ON public.multi_agent_runs USING btree (status);


--
-- Name: idx_openrouter_catalog_snapshot_fetched_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_openrouter_catalog_snapshot_fetched_at ON public.openrouter_catalog_snapshot USING btree (fetched_at DESC);


--
-- Name: idx_pending_models_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pending_models_status ON public.pending_models USING btree (status, discovered_at DESC);


--
-- Name: idx_plan_cards_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_plan_cards_status ON public.plan_cards USING btree (status);


--
-- Name: idx_plan_cards_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_plan_cards_task ON public.plan_cards USING btree (task_id);


--
-- Name: idx_project_candidates_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_candidates_created_at ON public.project_candidates USING btree (created_at DESC);


--
-- Name: idx_project_candidates_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_candidates_status ON public.project_candidates USING btree (status);


--
-- Name: idx_projects_archived; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_archived ON public.projects USING btree (archived);


--
-- Name: idx_projects_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_slug ON public.projects USING btree (slug);


--
-- Name: idx_prompt_patterns_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_prompt_patterns_created ON public.prompt_patterns USING btree (created_at DESC);


--
-- Name: idx_prompt_patterns_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_prompt_patterns_status ON public.prompt_patterns USING btree (status);


--
-- Name: idx_reports_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_reports_created ON public.reports USING btree (created_at DESC);


--
-- Name: idx_reports_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_reports_type ON public.reports USING btree (report_type);


--
-- Name: idx_router_recs_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_router_recs_status ON public.router_recommendations USING btree (status);


--
-- Name: idx_router_recs_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_router_recs_task ON public.router_recommendations USING btree (task_type);


--
-- Name: idx_routing_rules_priority; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_routing_rules_priority ON public.routing_rules USING btree (priority);


--
-- Name: idx_sandbar_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sandbar_category ON public.sandbar_designs USING btree (category);


--
-- Name: idx_sandbar_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sandbar_created ON public.sandbar_designs USING btree (created_at DESC);


--
-- Name: idx_schedules_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_schedules_enabled ON public.schedules USING btree (enabled) WHERE (enabled = true);


--
-- Name: idx_schedules_next_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_schedules_next_run ON public.schedules USING btree (next_run_at) WHERE (enabled = true);


--
-- Name: idx_schedules_widget_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_schedules_widget_id ON public.schedules USING btree (widget_id) WHERE (widget_id IS NOT NULL);


--
-- Name: idx_schedules_workflow_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_schedules_workflow_id ON public.schedules USING btree (workflow_id) WHERE (workflow_id IS NOT NULL);


--
-- Name: idx_skill_candidates_pattern; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skill_candidates_pattern ON public.skill_candidates USING btree (pattern_id);


--
-- Name: idx_skill_candidates_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skill_candidates_status ON public.skill_candidates USING btree (status);


--
-- Name: idx_skill_discovery_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skill_discovery_status ON public.skill_discovery_candidates USING btree (status);


--
-- Name: idx_skills_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_category ON public.skills USING btree (category);


--
-- Name: idx_skills_embedding_hnsw; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_embedding_hnsw ON public.skills USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: idx_skills_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_enabled ON public.skills USING btree (enabled) WHERE (enabled = true);


--
-- Name: idx_skills_fallback_for_modes; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_fallback_for_modes ON public.skills USING gin (fallback_for_modes);


--
-- Name: idx_skills_fallback_for_tools; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_fallback_for_tools ON public.skills USING gin (fallback_for_tools);


--
-- Name: idx_skills_is_external; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_is_external ON public.skills USING btree (is_external);


--
-- Name: idx_skills_requires_modes; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_requires_modes ON public.skills USING gin (requires_modes);


--
-- Name: idx_skills_requires_tools; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_requires_tools ON public.skills USING gin (requires_tools);


--
-- Name: idx_skills_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_search ON public.skills USING gin (search_vector);


--
-- Name: idx_skills_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skills_slug ON public.skills USING btree (slug);


--
-- Name: idx_snapshots_provider_period; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_snapshots_provider_period ON public.provider_cost_snapshots USING btree (provider_name, period_end DESC);


--
-- Name: idx_subtasks_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subtasks_status ON public.subtasks USING btree (status);


--
-- Name: idx_subtasks_task_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subtasks_task_id ON public.subtasks USING btree (task_id);


--
-- Name: idx_subtasks_task_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_subtasks_task_key ON public.subtasks USING btree (task_id, key);


--
-- Name: idx_summaries_privacy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_summaries_privacy ON public.memory_summaries USING btree (privacy_tier);


--
-- Name: idx_tasks_assistant_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_assistant_id ON public.tasks USING btree (assistant_id);


--
-- Name: idx_tasks_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_created_at ON public.tasks USING btree (created_at DESC);


--
-- Name: idx_tasks_embedding_hnsw; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_embedding_hnsw ON public.tasks USING hnsw (embedding public.vector_cosine_ops);


--
-- Name: idx_tasks_lifecycle_phase; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_lifecycle_phase ON public.tasks USING btree (lifecycle_phase);


--
-- Name: idx_tasks_privacy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_privacy ON public.tasks USING btree (privacy_tier);


--
-- Name: idx_tasks_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_project ON public.tasks USING btree (project_id);


--
-- Name: idx_tasks_schedule_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_schedule_id ON public.tasks USING btree (schedule_id) WHERE (schedule_id IS NOT NULL);


--
-- Name: idx_tasks_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_search ON public.tasks USING gin (search_vector);


--
-- Name: idx_tasks_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_status ON public.tasks USING btree (status);


--
-- Name: idx_tool_executions_subtask; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tool_executions_subtask ON public.tool_executions USING btree (subtask_id);


--
-- Name: idx_tool_executions_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tool_executions_task ON public.tool_executions USING btree (task_id);


--
-- Name: idx_tool_permissions_assistant; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tool_permissions_assistant ON public.tool_permissions USING btree (assistant_id);


--
-- Name: idx_topups_wallet; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_topups_wallet ON public.api_wallet_topups USING btree (wallet_id, created_at DESC);


--
-- Name: idx_trace_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trace_run ON public.harness_trace_entries USING btree (run_id, step_index);


--
-- Name: idx_trust_audit_log_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_audit_log_created ON public.trust_audit_log USING btree (created_at DESC);


--
-- Name: idx_trust_audit_log_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_audit_log_event_type ON public.trust_audit_log USING btree (event_type);


--
-- Name: idx_trust_audit_log_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_audit_log_task ON public.trust_audit_log USING btree (task_id) WHERE (task_id IS NOT NULL);


--
-- Name: idx_trust_rules_pattern; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_rules_pattern ON public.trust_rules USING btree (pattern);


--
-- Name: idx_trust_rules_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_rules_project ON public.trust_rules USING btree (project_id) WHERE (project_id IS NOT NULL);


--
-- Name: idx_trust_rules_scope_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_rules_scope_active ON public.trust_rules USING btree (scope, dimension) WHERE (revoked_at IS NULL);


--
-- Name: idx_trust_rules_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_trust_rules_task ON public.trust_rules USING btree (task_id) WHERE (task_id IS NOT NULL);


--
-- Name: idx_widget_candidates_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_widget_candidates_slug ON public.widget_candidates USING btree (slug);


--
-- Name: idx_widget_candidates_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_widget_candidates_status ON public.widget_candidates USING btree (status);


--
-- Name: idx_widgets_archived_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_widgets_archived_at ON public.widgets USING btree (archived_at);


--
-- Name: idx_widgets_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_widgets_project ON public.widgets USING btree (project_id);


--
-- Name: idx_widgets_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_widgets_slug ON public.widgets USING btree (slug);


--
-- Name: idx_workflow_candidates_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_candidates_created_at ON public.workflow_candidates USING btree (created_at DESC);


--
-- Name: idx_workflow_candidates_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_candidates_project ON public.workflow_candidates USING btree (project_id);


--
-- Name: idx_workflow_candidates_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_candidates_status ON public.workflow_candidates USING btree (status);


--
-- Name: idx_workflow_node_runs_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_node_runs_run ON public.workflow_node_runs USING btree (run_id, started_at);


--
-- Name: idx_workflow_runs_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_runs_parent ON public.workflow_runs USING btree (parent_run_id) WHERE (parent_run_id IS NOT NULL);


--
-- Name: idx_workflow_runs_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_runs_status ON public.workflow_runs USING btree (status);


--
-- Name: idx_workflow_runs_workflow; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_runs_workflow ON public.workflow_runs USING btree (workflow_id, started_at DESC);


--
-- Name: idx_workflow_webhooks_workflow; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflow_webhooks_workflow ON public.workflow_webhooks USING btree (workflow_id);


--
-- Name: idx_workflows_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workflows_slug ON public.workflows USING btree (slug);


--
-- Name: idx_wrc_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wrc_run_id ON public.workflow_run_checkpoints USING btree (run_id);


--
-- Name: idx_wrc_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wrc_status ON public.workflow_run_checkpoints USING btree (status);


--
-- Name: idx_wrc_timeout; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wrc_timeout ON public.workflow_run_checkpoints USING btree (timeout_at) WHERE ((timeout_at IS NOT NULL) AND (status = 'awaiting'::text));


--
-- Name: idx_wri_run_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wri_run_id ON public.workflow_run_instances USING btree (run_id);


--
-- Name: idx_wri_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wri_status ON public.workflow_run_instances USING btree (status);


--
-- Name: sand_events_run_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sand_events_run_idx ON public.sand_events USING btree (run_id, ts);


--
-- Name: sand_memory_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sand_memory_created_idx ON public.sand_memory USING btree (created_at DESC);


--
-- Name: sand_runs_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sand_runs_created_idx ON public.sand_runs USING btree (created_at DESC);


--
-- Name: sand_runs_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sand_runs_status_idx ON public.sand_runs USING btree (status);


--
-- Name: workflow_pack_instances_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workflow_pack_instances_created_idx ON public.workflow_pack_instances USING btree (created_at DESC);


--
-- Name: workflows_archived_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX workflows_archived_idx ON public.workflows USING btree (archived_at DESC) WHERE (archived = true);


--
-- Name: agent_runs agent_runs_agent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runs
    ADD CONSTRAINT agent_runs_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE CASCADE;


--
-- Name: agent_runs agent_runs_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_runs
    ADD CONSTRAINT agent_runs_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE SET NULL;


--
-- Name: agent_steps agent_steps_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_steps
    ADD CONSTRAINT agent_steps_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.agent_runs(id) ON DELETE CASCADE;


--
-- Name: api_wallet_topups api_wallet_topups_wallet_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_wallet_topups
    ADD CONSTRAINT api_wallet_topups_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES public.api_wallets(id) ON DELETE CASCADE;


--
-- Name: approvals approvals_subtask_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approvals
    ADD CONSTRAINT approvals_subtask_id_fkey FOREIGN KEY (subtask_id) REFERENCES public.subtasks(id) ON DELETE CASCADE;


--
-- Name: artifacts artifacts_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;


--
-- Name: artifacts artifacts_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE SET NULL;


--
-- Name: artifacts artifacts_parent_artifact_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_parent_artifact_id_fkey FOREIGN KEY (parent_artifact_id) REFERENCES public.artifacts(id) ON DELETE SET NULL;


--
-- Name: artifacts artifacts_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.artifacts
    ADD CONSTRAINT artifacts_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: assistant_mcp_servers assistant_mcp_servers_assistant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assistant_mcp_servers
    ADD CONSTRAINT assistant_mcp_servers_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES public.assistants(id) ON DELETE CASCADE;


--
-- Name: assistant_mcp_servers assistant_mcp_servers_mcp_server_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.assistant_mcp_servers
    ADD CONSTRAINT assistant_mcp_servers_mcp_server_id_fkey FOREIGN KEY (mcp_server_id) REFERENCES public.mcp_servers(id) ON DELETE CASCADE;


--
-- Name: clarification_rounds clarification_rounds_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.clarification_rounds
    ADD CONSTRAINT clarification_rounds_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: code_checkpoints code_checkpoints_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_checkpoints
    ADD CONSTRAINT code_checkpoints_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.code_sessions(id) ON DELETE CASCADE;


--
-- Name: conversations conversations_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);


--
-- Name: cost_log cost_log_subtask_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cost_log
    ADD CONSTRAINT cost_log_subtask_id_fkey FOREIGN KEY (subtask_id) REFERENCES public.subtasks(id) ON DELETE SET NULL;


--
-- Name: cost_log cost_log_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cost_log
    ADD CONSTRAINT cost_log_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE SET NULL;


--
-- Name: curator_log curator_log_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.curator_log
    ADD CONSTRAINT curator_log_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;


--
-- Name: deep_research_sources deep_research_sources_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deep_research_sources
    ADD CONSTRAINT deep_research_sources_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.deep_research_runs(id) ON DELETE CASCADE;


--
-- Name: experiment_assignments experiment_assignments_experiment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.experiment_assignments
    ADD CONSTRAINT experiment_assignments_experiment_id_fkey FOREIGN KEY (experiment_id) REFERENCES public.experiments(id) ON DELETE CASCADE;


--
-- Name: experiment_assignments experiment_assignments_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.experiment_assignments
    ADD CONSTRAINT experiment_assignments_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: fact_relationships fact_relationships_fact_id_a_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fact_relationships
    ADD CONSTRAINT fact_relationships_fact_id_a_fkey FOREIGN KEY (fact_id_a) REFERENCES public.facts(id) ON DELETE CASCADE;


--
-- Name: fact_relationships fact_relationships_fact_id_b_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fact_relationships
    ADD CONSTRAINT fact_relationships_fact_id_b_fkey FOREIGN KEY (fact_id_b) REFERENCES public.facts(id) ON DELETE CASCADE;


--
-- Name: facts facts_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts
    ADD CONSTRAINT facts_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: facts facts_source_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts
    ADD CONSTRAINT facts_source_conversation_id_fkey FOREIGN KEY (source_conversation_id) REFERENCES public.conversations(id) ON DELETE SET NULL;


--
-- Name: facts facts_source_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts
    ADD CONSTRAINT facts_source_task_id_fkey FOREIGN KEY (source_task_id) REFERENCES public.tasks(id) ON DELETE SET NULL;


--
-- Name: facts facts_superseded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts
    ADD CONSTRAINT facts_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES public.facts(id);


--
-- Name: failure_analyses failure_analyses_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.failure_analyses
    ADD CONSTRAINT failure_analyses_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: files files_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE SET NULL;


--
-- Name: files files_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: harness_runs harness_runs_experiment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_runs
    ADD CONSTRAINT harness_runs_experiment_id_fkey FOREIGN KEY (experiment_id) REFERENCES public.experiments(id) ON DELETE CASCADE;


--
-- Name: harness_runs harness_runs_replay_of_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_runs
    ADD CONSTRAINT harness_runs_replay_of_fkey FOREIGN KEY (replay_of) REFERENCES public.harness_runs(id) ON DELETE SET NULL;


--
-- Name: harness_trace_entries harness_trace_entries_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.harness_trace_entries
    ADD CONSTRAINT harness_trace_entries_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.harness_runs(id) ON DELETE CASCADE;


--
-- Name: memory_summaries memory_summaries_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memory_summaries
    ADD CONSTRAINT memory_summaries_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;


--
-- Name: message_attachments message_attachments_file_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_attachments
    ADD CONSTRAINT message_attachments_file_id_fkey FOREIGN KEY (file_id) REFERENCES public.files(id) ON DELETE CASCADE;


--
-- Name: message_attachments message_attachments_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.message_attachments
    ADD CONSTRAINT message_attachments_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE CASCADE;


--
-- Name: messages messages_assistant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES public.assistants(id);


--
-- Name: messages messages_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;


--
-- Name: messages messages_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id);


--
-- Name: meta_harness_changes meta_harness_changes_report_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.meta_harness_changes
    ADD CONSTRAINT meta_harness_changes_report_id_fkey FOREIGN KEY (report_id) REFERENCES public.reports(id) ON DELETE CASCADE;


--
-- Name: multi_agent_messages multi_agent_messages_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.multi_agent_messages
    ADD CONSTRAINT multi_agent_messages_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.multi_agent_runs(id) ON DELETE CASCADE;


--
-- Name: multi_agent_runs multi_agent_runs_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.multi_agent_runs
    ADD CONSTRAINT multi_agent_runs_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE SET NULL;


--
-- Name: plan_cards plan_cards_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_cards
    ADD CONSTRAINT plan_cards_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: project_candidates project_candidates_approved_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_candidates
    ADD CONSTRAINT project_candidates_approved_project_id_fkey FOREIGN KEY (approved_project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: project_widgets project_widgets_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_widgets
    ADD CONSTRAINT project_widgets_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: project_widgets project_widgets_widget_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_widgets
    ADD CONSTRAINT project_widgets_widget_id_fkey FOREIGN KEY (widget_id) REFERENCES public.widgets(id) ON DELETE CASCADE;


--
-- Name: router_recommendations router_recommendations_experiment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.router_recommendations
    ADD CONSTRAINT router_recommendations_experiment_id_fkey FOREIGN KEY (experiment_id) REFERENCES public.experiments(id) ON DELETE SET NULL;


--
-- Name: sand_events sand_events_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_events
    ADD CONSTRAINT sand_events_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.sand_runs(id) ON DELETE CASCADE;


--
-- Name: sand_memory sand_memory_source_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sand_memory
    ADD CONSTRAINT sand_memory_source_run_id_fkey FOREIGN KEY (source_run_id) REFERENCES public.sand_runs(id) ON DELETE SET NULL;


--
-- Name: sandbar_designs sandbar_designs_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sandbar_designs
    ADD CONSTRAINT sandbar_designs_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.sandbar_designs(id) ON DELETE SET NULL;


--
-- Name: schedules schedules_assistant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES public.assistants(id) ON DELETE SET NULL;


--
-- Name: schedules schedules_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE SET NULL;


--
-- Name: schedules schedules_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: schedules schedules_widget_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_widget_id_fkey FOREIGN KEY (widget_id) REFERENCES public.widgets(id) ON DELETE CASCADE;


--
-- Name: schedules schedules_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schedules
    ADD CONSTRAINT schedules_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: skill_candidates skill_candidates_pattern_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_candidates
    ADD CONSTRAINT skill_candidates_pattern_id_fkey FOREIGN KEY (pattern_id) REFERENCES public.prompt_patterns(id) ON DELETE CASCADE;


--
-- Name: subtasks subtasks_assistant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subtasks
    ADD CONSTRAINT subtasks_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES public.assistants(id) ON DELETE SET NULL;


--
-- Name: subtasks subtasks_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subtasks
    ADD CONSTRAINT subtasks_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: tasks tasks_assistant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES public.assistants(id);


--
-- Name: tasks tasks_plan_card_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_plan_card_id_fkey FOREIGN KEY (plan_card_id) REFERENCES public.plan_cards(id) ON DELETE SET NULL;


--
-- Name: tasks tasks_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);


--
-- Name: tasks tasks_schedule_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_schedule_id_fkey FOREIGN KEY (schedule_id) REFERENCES public.schedules(id) ON DELETE SET NULL;


--
-- Name: tool_executions tool_executions_subtask_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_executions
    ADD CONSTRAINT tool_executions_subtask_id_fkey FOREIGN KEY (subtask_id) REFERENCES public.subtasks(id) ON DELETE SET NULL;


--
-- Name: tool_executions tool_executions_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_executions
    ADD CONSTRAINT tool_executions_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE SET NULL;


--
-- Name: tool_permissions tool_permissions_assistant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_permissions
    ADD CONSTRAINT tool_permissions_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES public.assistants(id) ON DELETE CASCADE;


--
-- Name: tool_permissions tool_permissions_tool_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tool_permissions
    ADD CONSTRAINT tool_permissions_tool_id_fkey FOREIGN KEY (tool_id) REFERENCES public.tools(id) ON DELETE CASCADE;


--
-- Name: trust_audit_log trust_audit_log_rule_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trust_audit_log
    ADD CONSTRAINT trust_audit_log_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES public.trust_rules(id) ON DELETE SET NULL;


--
-- Name: trust_audit_log trust_audit_log_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trust_audit_log
    ADD CONSTRAINT trust_audit_log_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE SET NULL;


--
-- Name: trust_rules trust_rules_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trust_rules
    ADD CONSTRAINT trust_rules_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: trust_rules trust_rules_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trust_rules
    ADD CONSTRAINT trust_rules_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: wallet_alerts wallet_alerts_wallet_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallet_alerts
    ADD CONSTRAINT wallet_alerts_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES public.api_wallets(id) ON DELETE CASCADE;


--
-- Name: widget_candidates widget_candidates_materialized_widget_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widget_candidates
    ADD CONSTRAINT widget_candidates_materialized_widget_id_fkey FOREIGN KEY (materialized_widget_id) REFERENCES public.widgets(id) ON DELETE SET NULL;


--
-- Name: widget_candidates widget_candidates_parent_widget_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widget_candidates
    ADD CONSTRAINT widget_candidates_parent_widget_id_fkey FOREIGN KEY (parent_widget_id) REFERENCES public.widgets(id) ON DELETE CASCADE;


--
-- Name: widgets widgets_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widgets
    ADD CONSTRAINT widgets_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: workflow_candidates workflow_candidates_approved_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_candidates
    ADD CONSTRAINT workflow_candidates_approved_workflow_id_fkey FOREIGN KEY (approved_workflow_id) REFERENCES public.workflows(id) ON DELETE SET NULL;


--
-- Name: workflow_candidates workflow_candidates_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_candidates
    ADD CONSTRAINT workflow_candidates_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: workflow_chat_subscriptions workflow_chat_subscriptions_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_chat_subscriptions
    ADD CONSTRAINT workflow_chat_subscriptions_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_event_subscriptions workflow_event_subscriptions_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_event_subscriptions
    ADD CONSTRAINT workflow_event_subscriptions_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_file_subscriptions workflow_file_subscriptions_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_file_subscriptions
    ADD CONSTRAINT workflow_file_subscriptions_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_node_runs workflow_node_runs_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_node_runs
    ADD CONSTRAINT workflow_node_runs_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(id) ON DELETE CASCADE;


--
-- Name: workflow_run_checkpoints workflow_run_checkpoints_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_run_checkpoints
    ADD CONSTRAINT workflow_run_checkpoints_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(id) ON DELETE CASCADE;


--
-- Name: workflow_run_instances workflow_run_instances_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_run_instances
    ADD CONSTRAINT workflow_run_instances_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.workflow_runs(id) ON DELETE CASCADE;


--
-- Name: workflow_runs workflow_runs_parent_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_parent_run_id_fkey FOREIGN KEY (parent_run_id) REFERENCES public.workflow_runs(id) ON DELETE SET NULL;


--
-- Name: workflow_runs workflow_runs_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- Name: workflow_webhooks workflow_webhooks_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workflow_webhooks
    ADD CONSTRAINT workflow_webhooks_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.workflows(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


