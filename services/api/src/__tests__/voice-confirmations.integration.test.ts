import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

test("PostgreSQL confirmations bind one immutable request to one session and one consumption", {
  skip: !process.env.SANDY_CONFIRMATION_TEST_DATABASE_URL,
}, async () => {
  const schema = "voice_confirm_test_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Pool({ connectionString: process.env.SANDY_CONFIRMATION_TEST_DATABASE_URL });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new pg.Pool({ connectionString: process.env.SANDY_CONFIRMATION_TEST_DATABASE_URL, options: "-c search_path=" + schema });
  try {
    const migration = await readFile(new URL("../../../../scripts/migrate-174-voice-confirmations.sql", import.meta.url), "utf8");
    await pool.query(migration);
    mock.module("../lib/db.js", { defaultExport: pool, namedExports: { query: (sql: string, params?: unknown[]) => pool.query(sql, params) } });
    const { issueConfirmation, consumeConfirmation, ConfirmationError, supersedeConfirmations } = await import("../lib/voice/confirmations.js");
    const request = { text: "Perform the requested action", source: "dashboard" as const, session_id: "session-original" };
    const decision = { intent: "action" as const, target_project: null, worker: "codex" as const, prompt: "", risk_level: "high" as const,
      speech: "An action.", action: { name: "example_action", args: { value: "original" } } };
    const prepared = { kind: "action" as const, name: "example_action", args: { value: "original" }, manifest_hash: "hash" };
    const first = await issueConfirmation(request, decision, prepared, "Confirm this action");
    assert.match(first.confirm_token!, /^[A-Za-z0-9_-]{43}$/);
    const stored = (await pool.query("SELECT * FROM voice_confirmations")).rows[0];
    assert.equal(stored.token_hash, createHash("sha256").update(first.confirm_token!).digest("hex"));
    assert.ok(!JSON.stringify(stored).includes(first.confirm_token!));
    assert.equal(new Date(stored.expires_at).getTime() - new Date(stored.created_at).getTime(), 60_000);
    const approve = { confirm_token: first.confirm_token!, approve: true, source: request.source, session_id: request.session_id };
    await assert.rejects(consumeConfirmation({ ...approve, source: "iphone" }), ConfirmationError);
    await assert.rejects(consumeConfirmation({ ...approve, session_id: "different" }), ConfirmationError);
    decision.action.args.value = "changed"; prepared.args.value = "changed"; request.text = "changed";
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => consumeConfirmation(approve)));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const consumed = results.find(result => result.status === "fulfilled")!;
    if (consumed.status !== "fulfilled") throw new Error("Missing successful consume");
    assert.equal(consumed.value.request.text, "Perform the requested action");
    assert.deepEqual(consumed.value.prepared, { kind: "action", name: "example_action", args: { value: "original" }, manifest_hash: "hash" });
    await assert.rejects(consumeConfirmation(approve), ConfirmationError);
    const expired = await issueConfirmation(request, decision, prepared, "Expire");
    await pool.query("UPDATE voice_confirmations SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
      [createHash("sha256").update(expired.confirm_token!).digest("hex")]);
    await assert.rejects(consumeConfirmation({ ...approve, confirm_token: expired.confirm_token! }), ConfirmationError);
    const old = await issueConfirmation(request, decision, prepared, "Old");
    await issueConfirmation(request, decision, prepared, "Newest");
    await assert.rejects(consumeConfirmation({ ...approve, confirm_token: old.confirm_token! }), ConfirmationError);
    const latest = await consumeConfirmation({ approve: false, source: request.source, session_id: request.session_id });
    assert.equal(latest.summary, "Newest");
    await assert.rejects(consumeConfirmation({ approve: true, source: request.source, session_id: request.session_id }), ConfirmationError);
    await issueConfirmation(request, decision, prepared, "Superseded by ordinary turn");
    await supersedeConfirmations(request);
    await assert.rejects(consumeConfirmation({ approve: true, source: request.source, session_id: request.session_id }), ConfirmationError);
    const generated = await issueConfirmation({ text: "Action", source: "ha" }, decision, prepared, "Generated session");
    assert.match(generated.session_id!, /^[a-f0-9-]{36}$/);
    const audit = (await pool.query("SELECT event,details,summary FROM voice_audit")).rows;
    assert.ok(audit.some(row => row.event === "confirmation_approved"));
    assert.ok(audit.some(row => row.event === "confirmation_declined"));
    assert.ok(audit.some(row => row.event === "confirmation_rejected"));
    assert.ok(!JSON.stringify(audit).includes(first.confirm_token!));
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
