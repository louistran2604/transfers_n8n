import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const monitor = JSON.parse(readFileSync(new URL('../../workflow/football-transfer-monitor.json', import.meta.url)));
const node = (name) => {
  const found = monitor.nodes.find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing workflow node ${name}`);
  return structuredClone(found);
};

if (process.argv[2] === 'sql') {
  const windows = {
    $1: "(CURRENT_TIMESTAMP - interval '6 hours')",
    $2: "(CURRENT_TIMESTAMP - interval '10 minutes')",
    $3: "'off'",
    $4: "'off'",
  };
  const query = node('Find undelivered revisions').parameters.query
    .replace(/\$[1-4]\b/g, (parameter) => windows[parameter]).replace(/;$/, '');
  process.stdout.write(String.raw`
BEGIN;
CREATE TEMP TABLE digest_cases (id integer, title text, age interval) ON COMMIT DROP;
INSERT INTO digest_cases VALUES
  (1, 'Jamie Fresh', interval '1 minute'),
  (2, 'Cameron Catchup', interval '8 hours'),
  (3, 'Rory Expired', interval '13 hours'),
  (4, 'Alex Sent', interval '2 hours');
INSERT INTO source_accounts (external_account_id, username, display_name, account_type, priority_rank, reliability_score)
VALUES ('900000000000000701', 'digestwindow', 'Digest Window Test', 'individual', 4, 0.7)
RETURNING id \gset source_
INSERT INTO raw_posts (source_account_id, external_post_id, post_url, content, posted_at, raw_payload)
SELECT :source_id, (900000000000000710 + id)::text, 'https://example.invalid/window/' || id,
       title, CURRENT_TIMESTAMP - interval '20 minutes', '{}'::jsonb
FROM digest_cases;
INSERT INTO transfer_reports (dedupe_key, reported_player_name, classification, confidence, first_reported_at, last_reported_at)
SELECT 'digest-window-' || id, title, 'rumor', 0.7, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM digest_cases;
INSERT INTO transfer_report_sources (transfer_report_id, raw_post_id, source_observed_at, is_preferred)
SELECT r.id, p.id, p.posted_at, true FROM digest_cases c
JOIN transfer_reports r ON r.dedupe_key = 'digest-window-' || c.id
JOIN raw_posts p ON p.external_post_id = (900000000000000710 + c.id)::text;
INSERT INTO transfer_report_revisions (transfer_report_id, revision_number, content_sha256, snapshot, created_at)
SELECT r.id, 1, repeat('c', 64), jsonb_build_object(
  'player_name', c.title, 'current_club_name', 'Current FC', 'destination_club_name', 'Destination FC',
  'classification', 'rumor', 'move_type', 'permanent', 'confidence', 0.7, 'is_digest_worthy', true
), CURRENT_TIMESTAMP - c.age FROM digest_cases c JOIN transfer_reports r ON r.dedupe_key = 'digest-window-' || c.id;
INSERT INTO digest_deliveries (idempotency_key, channel_key, window_started_at, window_ended_at, status, sent_at)
VALUES ('digest-window-test', 'transfers', CURRENT_TIMESTAMP - interval '2 hours', CURRENT_TIMESTAMP - interval '1 hour', 'sent', CURRENT_TIMESTAMP)
RETURNING id \gset delivery_
INSERT INTO digest_items (digest_delivery_id, transfer_report_revision_id, position)
SELECT :delivery_id, v.id, 1 FROM transfer_report_revisions v
JOIN transfer_reports r ON r.id = v.transfer_report_id WHERE r.dedupe_key = 'digest-window-4';
SELECT json_agg(row_to_json(result)) FROM (${query}) result;
INSERT INTO digest_items (digest_delivery_id, transfer_report_revision_id, position)
SELECT :delivery_id, v.id, c.id + 1 FROM transfer_report_revisions v
JOIN transfer_reports r ON r.id = v.transfer_report_id
JOIN digest_cases c ON r.dedupe_key = 'digest-window-' || c.id WHERE c.id IN (1, 2);
SELECT json_agg(row_to_json(result)) FROM (${query}) result;
CREATE FUNCTION pg_temp.finalize_delivery(bigint, integer, text, jsonb, bigint)
RETURNS TABLE (delivery_id text, delivery_status text, message_id text) LANGUAGE sql AS $finalize$
${node('Finalize delivery and run').parameters.query}
$finalize$;
DO $test$
DECLARE
  example record;
  delivery_id bigint;
  run_id bigint;
BEGIN
  FOR example IN SELECT * FROM (VALUES
    (200, 'sent', 'succeeded'), (503, 'failed', 'failed'), (0, 'unknown', 'failed')
  ) AS cases(code, delivery_status, run_status) LOOP
    INSERT INTO workflow_runs (workflow_name, external_execution_id, logical_run_key, status)
    VALUES ('mock-discord', example.code::text, example.code::text, 'running') RETURNING id INTO run_id;
    INSERT INTO digest_deliveries (idempotency_key, channel_key, window_started_at, window_ended_at, status)
    VALUES ('mock-' || example.code, 'mock-' || example.code, now() - interval '1 hour', now(), 'sending')
    RETURNING id INTO delivery_id;
    PERFORM pg_temp.finalize_delivery(delivery_id, example.code, 'receipt', '{}', run_id);
    IF NOT EXISTS (
      SELECT 1 FROM digest_deliveries d, workflow_runs r
      WHERE d.id = delivery_id AND r.id = run_id AND r.finished_at IS NOT NULL
        AND d.status = example.delivery_status AND r.status = example.run_status
        AND (d.sent_at IS NOT NULL) = (example.code = 200)
        AND (d.discord_message_id IS NOT NULL) = (example.code = 200)
    ) THEN
      RAISE EXCEPTION 'Discord finalization failed for status %', example.code;
    END IF;
  END LOOP;
END $test$;
ROLLBACK;
`);
} else if (process.argv[2] === 'workflow') {
  const [fresh, empty] = readFileSync(process.argv[3], 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const code = (name, jsCode) => ({
    id: randomUUID(), name, type: 'n8n-nodes-base.code', typeVersion: 2,
    parameters: { jsCode, mode: 'runOnceForAllItems' },
  });
  const candidateNode = node('Build bounded Discord digest');
  const mockSender = node('Send Discord digest once');
  mockSender.parameters.url = 'http://mock-services:18081/discord/receive?wait=true';
  const steps = [
    { id: randomUUID(), name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} },
    code('Load test candidates', `return ${JSON.stringify(fresh.map((json) => ({ json })))};`),
    candidateNode,
    code('Check digest contents', String.raw`
      const digest = JSON.parse($input.first().json.params[0]);
      const names = digest.discord_payload.embeds[0].fields.map((field) => field.name.replace(/^\d+\. /, '')).sort();
      if (names.join('|') !== 'Cameron Catchup|Jamie Fresh') throw new Error('Unexpected digest cards: ' + names.join(', '));
      return [{ json: { body: digest.discord_payload } }];
    `),
    mockSender,
    code('Check mock receipt and load empty digest', `
      const output = $input.first().json;
      if (!String((output.body ?? output).id).startsWith('mock-discord-')) throw new Error('Mock Discord receipt missing');
      return ${JSON.stringify(empty.map((json) => ({ json })))};
    `),
    { ...candidateNode, id: randomUUID(), name: 'Build empty digest' },
    code('Check empty result', `
      if ($input.first().json.workflow_outcome !== 'no_delivery') throw new Error('Sent or expired reports reappeared');
      return [{ json: { digest_window_passed: true } }];
    `),
  ].map((step, index) => ({ ...step, position: [index * 240, 0] }));
  const connections = Object.fromEntries(steps.slice(0, -1).map(({ name }, index) => [name, {
    main: [[{ node: steps[index + 1].name, type: 'main', index: 0 }]],
  }]));
  console.log(JSON.stringify({ id: 'e2e-digest-window', name: 'E2E digest window', nodes: steps, connections, active: false, settings: {} }));
} else {
  throw new Error('Expected sql or workflow');
}
