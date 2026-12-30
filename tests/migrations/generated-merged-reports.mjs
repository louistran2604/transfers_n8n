import { readFile, writeFile } from 'node:fs/promises';

const workflow = JSON.parse(await readFile(process.argv[3] ?? new URL('../../workflow/football-transfer-monitor.json', import.meta.url), 'utf8'));
const query = workflow.nodes.find(node => node.name === 'Persist merged reports and revisions').parameters.query;
const persist = query.replaceAll('$1', ":'payload'");

await writeFile(process.argv[2], `\\set ON_ERROR_STOP on
BEGIN;
INSERT INTO source_accounts (
  external_account_id, username, display_name, account_type, priority_rank,
  reliability_score, seed_reliability, publisher_group_key, source_kind
) VALUES ('996000000000000020', 'mergefixture', 'Merge Fixture', 'individual',
  1, 0.800, 0.800, 'reporter:merge-fixture', 'journalist') RETURNING id AS source_id \\gset
INSERT INTO raw_posts (source_account_id, external_post_id, post_url, content, posted_at)
VALUES (:source_id, '996000000000000021', 'https://x.com/fixture/status/21', 'first', CURRENT_TIMESTAMP)
RETURNING id AS first_post \\gset
INSERT INTO raw_posts (source_account_id, external_post_id, post_url, content, posted_at)
VALUES (:source_id, '996000000000000022', 'https://x.com/fixture/status/22', 'second', CURRENT_TIMESTAMP)
RETURNING id AS second_post \\gset
SELECT jsonb_build_object(
  'dedupe_key', 'merge-fixture|old|new', 'player_identity_key', 'merge-fixture',
  'player_name', 'Merge Fixture', 'normalized_player_name', 'merge fixture',
  'classification', 'rumor', 'move_type', 'permanent', 'medical_status', 'unknown',
  'agreement_status', 'unknown', 'extraction_confidence', 0.8,
  'first_reported_at', CURRENT_TIMESTAMP, 'last_reported_at', CURRENT_TIMESTAMP,
  'preferred_raw_post_id', :first_post, 'snapshot', '{}'::jsonb,
  'content_sha256', repeat('b', 64), 'sources', (
    SELECT jsonb_agg(jsonb_build_object('raw_post_id', post_id, 'report_ordinal', ordinal,
      'external_post_id', external_id, 'posted_at', CURRENT_TIMESTAMP) ORDER BY position)
    FROM (VALUES
      (1, :first_post, 2, '996000000000000021'),
      (2, :first_post, 1, '996000000000000021'),
      (3, :second_post, 1, '996000000000000022')
    ) AS sources(position, post_id, ordinal, external_id)
  )) AS payload \\gset
${persist}
${persist}
DO $$
DECLARE report_id bigint := (SELECT id FROM transfer_reports WHERE dedupe_key = 'merge-fixture|old|new');
BEGIN
  IF (SELECT count(*) FROM transfer_report_sources WHERE transfer_report_id = report_id) <> 2
     OR (SELECT s.extracted_data->>'report_ordinal' FROM transfer_report_sources s
         JOIN raw_posts p ON p.id = s.raw_post_id
         WHERE s.transfer_report_id = report_id AND p.external_post_id = '996000000000000021') IS DISTINCT FROM '2'
     OR (SELECT count(*) FROM transfer_report_revisions WHERE transfer_report_id = report_id) <> 1
  THEN
    RAISE EXCEPTION 'Merged source rows or revision are incorrect';
  END IF;
END;
$$;
ROLLBACK;
`);
