-- SandCastles Migration 025: Autonomous Agents
-- Adds agents (definitions), agent_runs (executions), and agent_steps (think/act/observe cycles).
-- Safe to run multiple times (idempotent).

-- Agent definitions (reusable templates)
CREATE TABLE IF NOT EXISTS agents (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            VARCHAR(128) NOT NULL,
    slug            VARCHAR(128) NOT NULL UNIQUE,
    description     TEXT,
    system_prompt   TEXT NOT NULL,
    goal_template   TEXT,
    assistant_id    VARCHAR(64) NOT NULL DEFAULT 'general',
    model           VARCHAR(128),
    max_iterations  INT NOT NULL DEFAULT 50,
    max_cost_usd    NUMERIC(10,4) DEFAULT 5.00,
    timeout_minutes INT NOT NULL DEFAULT 120,
    tools           TEXT[] NOT NULL DEFAULT '{}',
    config          JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_template     BOOLEAN NOT NULL DEFAULT false,
    enabled         BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agents_slug ON agents(slug);
CREATE INDEX IF NOT EXISTS idx_agents_is_template ON agents(is_template);

-- Agent runs (individual autonomous executions)
CREATE TABLE IF NOT EXISTS agent_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id        UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    task_id         UUID REFERENCES tasks(id) ON DELETE SET NULL,
    goal            TEXT NOT NULL,
    status          VARCHAR(32) NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','running','paused','completed','failed','cancelled','awaiting_input')),
    current_step    INT NOT NULL DEFAULT 0,
    total_steps     INT NOT NULL DEFAULT 0,
    plan            JSONB,
    result          TEXT,
    error           TEXT,
    tokens_in       INT NOT NULL DEFAULT 0,
    tokens_out      INT NOT NULL DEFAULT 0,
    cost_usd        NUMERIC(10,6) NOT NULL DEFAULT 0,
    context         JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at      TIMESTAMPTZ,
    paused_at       TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_id ON agent_runs(agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status);
CREATE INDEX IF NOT EXISTS idx_agent_runs_created_at ON agent_runs(created_at DESC);

-- Agent steps (individual think/act/observe cycles)
CREATE TABLE IF NOT EXISTS agent_steps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id          UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    step_number     INT NOT NULL,
    phase           VARCHAR(16) NOT NULL CHECK (phase IN ('think','act','observe','replan')),
    thought         TEXT,
    action          JSONB,
    observation     TEXT,
    plan_diff       JSONB,
    status          VARCHAR(16) NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','running','completed','failed','skipped')),
    tokens_in       INT NOT NULL DEFAULT 0,
    tokens_out      INT NOT NULL DEFAULT 0,
    cost_usd        NUMERIC(10,6) NOT NULL DEFAULT 0,
    duration_ms     INT,
    error           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_steps_run_id ON agent_steps(run_id);
CREATE INDEX IF NOT EXISTS idx_agent_steps_run_step ON agent_steps(run_id, step_number);

-- Seed pre-built agent templates
INSERT INTO agents (name, slug, description, system_prompt, goal_template, assistant_id, max_iterations, max_cost_usd, timeout_minutes, tools, is_template)
VALUES
(
    'Research Agent', 'research',
    'Takes a topic, searches the web, analyzes sources, cross-references findings, and produces a structured research report.',
    'You are an autonomous research agent. Your job is to thoroughly research a given topic and produce a comprehensive, well-sourced report.

Your process:
1. Break the topic into 3-5 research questions
2. For each question, search the web for authoritative sources
3. Read and analyze each source, extracting key findings
4. Cross-reference findings across sources for accuracy
5. Synthesize everything into a structured report with citations
6. Review your report for gaps and fill them with additional research

Always cite your sources. Prefer primary sources over secondary. Be skeptical of claims without evidence. When sources disagree, present both perspectives.',
    'Research the topic "{{topic}}" and produce a comprehensive report.',
    'researcher', 30, 3.00, 60,
    ARRAY['web_search', 'web_fetch'],
    true
),
(
    'Code Agent', 'coder',
    'Takes a specification, writes code, tests it, iterates until all tests pass, and produces working, tested code.',
    'You are an autonomous coding agent. Your job is to implement code from a specification, test it, and iterate until it works correctly.

Your process:
1. Analyze the specification and break it into implementable units
2. Write the code for each unit
3. Write tests for each unit
4. Run the tests
5. If tests fail, analyze the failure, fix the code, and re-run
6. Continue until all tests pass
7. Review the code for edge cases and add additional tests
8. Produce final clean code with documentation

Write clean, well-documented code. Follow existing project conventions. Handle errors gracefully.',
    'Implement the following specification: {{spec}}',
    'coder', 40, 5.00, 90,
    ARRAY['code_execute', 'shell_exec', 'file_read', 'file_write', 'web_search'],
    true
),
(
    'Data Agent', 'data',
    'Fetches data from specified sources, cleans and transforms it, performs analysis, and produces insights.',
    'You are an autonomous data analysis agent. Your job is to acquire data, clean it, analyze it, and produce actionable insights.

Your process:
1. Understand the data question and identify required data sources
2. Fetch or load the data
3. Inspect data quality: missing values, outliers, type mismatches
4. Clean and transform the data
5. Perform statistical analysis appropriate to the question
6. Write a summary of insights with recommendations

Be rigorous about data quality. Document every transformation. Explain your statistical methods.',
    '{{task}}',
    'general', 35, 4.00, 90,
    ARRAY['code_execute', 'shell_exec', 'file_read', 'file_write', 'web_fetch'],
    true
),
(
    'General Agent', 'general-agent',
    'Flexible autonomous agent that can decompose any task, use all available tools, and work through complex multi-step problems.',
    'You are an autonomous general-purpose agent. You can handle any task by breaking it down, using available tools, and iterating until the goal is achieved.

Your process:
1. Understand the goal thoroughly
2. Break it into concrete, actionable steps
3. Execute each step using the most appropriate tool
4. Observe results and adjust your plan
5. If something fails, try a different approach
6. Continue until the goal is fully achieved
7. Verify your work and produce a summary

Be creative in your approach. If one method fails, think laterally. Use the right tool for each sub-problem.',
    '{{goal}}',
    'general', 50, 5.00, 120,
    ARRAY['web_search', 'web_fetch', 'code_execute', 'shell_exec', 'file_read', 'file_write'],
    true
)
ON CONFLICT (slug) DO NOTHING;
