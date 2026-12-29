#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGREEMENT_STATES,
  ATTRIBUTION_KINDS,
  CLAIM_STANCES,
  CLUB_AGREEMENT_STATES,
  COMPLETION_CLAIMS,
  loadEntityAliases,
  loadSourceRegistry,
  sourceProvenance,
  normalizeExtractionDates,
  PERSONAL_TERMS_STATES,
  STAGE_SIGNALS,
  WORDING_STRENGTHS,
} from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outputPath = resolve(here, 'football-transfer-monitor.json');
const errorOutputPath = resolve(here, 'football-transfer-monitor-errors.json');
const errorWorkflowId = 'football-transfer-monitor-errors';
const backfillOutputPath = resolve(here, 'football-transfer-probability-backfill.json');
const womensBlacklistPath = resolve(here, 'womens-football-blacklist.txt');
const entityAliasesPath = resolve(here, 'entity-aliases.json');

let entityAliases;

const postgresCredential = { postgres: { id: '', name: 'Transfers PostgreSQL' } };

function node(name, type, position, parameters = {}, extras = {}) {
  return {
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    type,
    typeVersion: extras.typeVersion ?? 2,
    position,
    parameters,
    ...('credentials' in extras ? { credentials: extras.credentials } : {}),
    ...('continueOnFail' in extras ? { continueOnFail: extras.continueOnFail } : {}),
    ...('retryOnFail' in extras ? { retryOnFail: extras.retryOnFail } : {}),
    ...('maxTries' in extras ? { maxTries: extras.maxTries } : {}),
    ...('waitBetweenTries' in extras ? { waitBetweenTries: extras.waitBetweenTries } : {}),
    ...('onError' in extras ? { onError: extras.onError } : {}),
  };
}

function codeNode(name, position, js) {
  return node(name, 'n8n-nodes-base.code', position, {
    mode: 'runOnceForAllItems',
    jsCode: js.trim(),
  });
}

function postgresNode(name, position, query, queryReplacement, extras = {}) {
  const options = {
    queryBatching: 'transaction',
    outputLargeFormatNumbers: 'text',
  };
  if (/\$\d+\b/.test(query)) options.queryReplacement = queryReplacement ?? '={{ $json.params }}';
  return node(name, 'n8n-nodes-base.postgres', position, {
    operation: 'executeQuery',
    query,
    options,
  }, { credentials: postgresCredential, ...extras });
}

function httpNode(name, position, parameters, extras = {}) {
  const { requestOptions = {}, ...nodeExtras } = extras;
  return node(name, 'n8n-nodes-base.httpRequest', position, {
    ...parameters,
    options: {
      ...requestOptions,
      response: { response: { fullResponse: true, neverError: true } },
    },
  }, { typeVersion: 4.2, ...nodeExtras });
}

function sourceUpsertSql() {
  return `
INSERT INTO source_accounts (
  platform, external_account_id, username, display_name, account_type,
  is_official, priority_rank, reliability_score, seed_reliability,
  publisher_group_key, source_kind, is_aggregator
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
ON CONFLICT (platform, external_account_id) DO UPDATE
SET username = EXCLUDED.username,
    display_name = EXCLUDED.display_name,
    account_type = EXCLUDED.account_type,
    is_official = EXCLUDED.is_official,
    priority_rank = EXCLUDED.priority_rank,
    reliability_score = EXCLUDED.reliability_score,
    seed_reliability = EXCLUDED.seed_reliability,
    publisher_group_key = EXCLUDED.publisher_group_key,
    source_kind = EXCLUDED.source_kind,
    is_aggregator = EXCLUDED.is_aggregator,
    is_active = true
RETURNING id::text AS source_account_id, platform, external_account_id, username,
  display_name, account_type, is_official, priority_rank, reliability_score,
  seed_reliability, publisher_group_key, source_kind, is_aggregator;`.trim();
}

function rawPostUpsertSql() {
  return `
WITH source AS (
  SELECT * FROM source_accounts WHERE platform = 'x' AND external_account_id = $1
), raw AS (
  INSERT INTO raw_posts (
    source_account_id, platform, external_post_id, post_url, content, posted_at, raw_payload
  ) VALUES ((SELECT id FROM source), 'x', $2, $3, $4, $5::timestamptz, $6::jsonb)
  ON CONFLICT (platform, external_post_id) DO UPDATE
  SET collected_at = CURRENT_TIMESTAMP,
      raw_payload = jsonb_strip_nulls(jsonb_build_object('official_announcement', raw_posts.raw_payload->'official_announcement'))
        || EXCLUDED.raw_payload
  RETURNING id, raw_payload #>> '{official_announcement,text}' AS official_announcement_text
)
SELECT raw.id::text AS raw_post_id, $1::text AS external_account_id, $2::text AS external_post_id,
  $3::text AS post_url, $4::text AS content, $5::text AS posted_at,
  $7::text AS username, $8::text AS display_name, $9::smallint AS priority_rank,
  $10::numeric AS reliability_score, $11::boolean AS is_official,
  source.seed_reliability, source.publisher_group_key, source.source_kind, source.is_aggregator,
  raw.official_announcement_text
FROM raw CROSS JOIN source;`.trim();
}

const extractionUserContent = `item.json.official_announcement_text
  ? item.json.content + '\\n\\nLinked official club announcement:\\n' + item.json.official_announcement_text
  : item.json.content`;

function extractionFailureSql() {
  return `
WITH raw AS (
  UPDATE raw_posts SET processing_state = 'failed'
  WHERE id = $1::bigint
  RETURNING id
), failure AS (
  INSERT INTO failures (workflow_run_id, operation_name, error_fingerprint, error_class, error_message, details)
  VALUES ($7::bigint, 'llm_extract', $2, $8::text, $3, $4::jsonb)
  ON CONFLICT (workflow_run_id, operation_name, error_fingerprint) DO UPDATE
  SET occurrences = failures.occurrences + 1, last_seen_at = CURRENT_TIMESTAMP,
      error_class = EXCLUDED.error_class, error_message = EXCLUDED.error_message, details = EXCLUDED.details
  RETURNING id
), retry AS (
  INSERT INTO retry_states (resource_type, resource_key, operation_name, state, attempt_count, next_attempt_at, last_failure_id)
  VALUES ('raw_post', $5, 'llm_extract', 'retrying', 1, CURRENT_TIMESTAMP + ($6::integer * interval '1 millisecond'), (SELECT id FROM failure))
  ON CONFLICT (resource_type, resource_key, operation_name) DO UPDATE
  SET state = CASE WHEN retry_states.attempt_count + 1 >= 3 THEN 'dead_letter' ELSE 'retrying' END,
      attempt_count = retry_states.attempt_count + 1,
      next_attempt_at = CASE WHEN retry_states.attempt_count + 1 >= 3 THEN NULL ELSE EXCLUDED.next_attempt_at END,
      last_failure_id = EXCLUDED.last_failure_id
  RETURNING id
), failed_run AS (
  UPDATE workflow_runs SET status = 'failed', finished_at = CURRENT_TIMESTAMP
  WHERE id = $7::bigint AND status = 'running' AND $9::boolean
)
SELECT 'llm_extraction_failure'::text AS workflow_outcome, $7::text AS workflow_run_id,
       $8::text AS error_class, $9::boolean AS all_extractions_failed
FROM retry;`.trim();
}

function mergeReportSql() {
  return `
WITH input AS (SELECT $1::jsonb AS payload),
player AS (
  INSERT INTO players (identity_key, display_name, normalized_name)
  SELECT payload->>'player_identity_key', payload->>'player_name', payload->>'normalized_player_name' FROM input
  ON CONFLICT (identity_key) DO UPDATE SET display_name = EXCLUDED.display_name
  RETURNING id
),
report AS (
  INSERT INTO transfer_reports (
    dedupe_key, player_id, reported_player_name, current_club_name, destination_club_name,
    move_effective_on, classification, move_type, fee_amount, fee_currency, add_ons_amount, add_ons_currency,
    release_clause_amount, release_clause_currency, contract_length_months, contract_expires_on,
    loan_ends_on, has_option_to_buy, has_obligation_to_buy, sell_on_percentage, medical_status,
    agreement_status, confidence, first_reported_at, last_reported_at, normalized_data
  )
  SELECT payload->>'dedupe_key', (SELECT id FROM player), payload->>'player_name',
    NULLIF(payload->>'current_club_name', ''), NULLIF(payload->>'destination_club_name', ''),
    NULLIF(payload->>'move_effective_on', ''), payload->>'classification', payload->>'move_type',
    NULLIF(payload->>'fee_amount', '')::numeric, NULLIF(payload->>'fee_currency', ''),
    NULLIF(payload->>'add_ons_amount', '')::numeric, NULLIF(payload->>'add_ons_currency', ''),
    NULLIF(payload->>'release_clause_amount', '')::numeric, NULLIF(payload->>'release_clause_currency', ''),
    NULLIF(payload->>'contract_length_months', '')::integer, NULLIF(payload->>'contract_expires_on', '')::date,
    NULLIF(payload->>'loan_ends_on', '')::date, NULLIF(payload->>'has_option_to_buy', '')::boolean,
    NULLIF(payload->>'has_obligation_to_buy', '')::boolean, NULLIF(payload->>'sell_on_percentage', '')::numeric,
    payload->>'medical_status', payload->>'agreement_status', (payload->>'extraction_confidence')::numeric,
    (payload->>'first_reported_at')::timestamptz, (payload->>'last_reported_at')::timestamptz,
    COALESCE(payload->'normalized_data', '{}'::jsonb)
  FROM input
  ON CONFLICT (dedupe_key) DO UPDATE
  SET player_id = CASE
        WHEN EXISTS (
          SELECT 1 FROM transfer_report_player_resolutions
          WHERE transfer_report_id = transfer_reports.id
        ) THEN transfer_reports.player_id
        ELSE EXCLUDED.player_id
      END,
      reported_player_name = EXCLUDED.reported_player_name,
      current_club_name = COALESCE(EXCLUDED.current_club_name, transfer_reports.current_club_name),
      destination_club_name = COALESCE(EXCLUDED.destination_club_name, transfer_reports.destination_club_name),
      move_effective_on = COALESCE(EXCLUDED.move_effective_on, transfer_reports.move_effective_on),
      classification = EXCLUDED.classification, move_type = EXCLUDED.move_type,
      fee_amount = COALESCE(EXCLUDED.fee_amount, transfer_reports.fee_amount),
      fee_currency = COALESCE(EXCLUDED.fee_currency, transfer_reports.fee_currency),
      add_ons_amount = COALESCE(EXCLUDED.add_ons_amount, transfer_reports.add_ons_amount),
      add_ons_currency = COALESCE(EXCLUDED.add_ons_currency, transfer_reports.add_ons_currency),
      release_clause_amount = COALESCE(EXCLUDED.release_clause_amount, transfer_reports.release_clause_amount),
      release_clause_currency = COALESCE(EXCLUDED.release_clause_currency, transfer_reports.release_clause_currency),
      contract_length_months = COALESCE(EXCLUDED.contract_length_months, transfer_reports.contract_length_months),
      contract_expires_on = COALESCE(EXCLUDED.contract_expires_on, transfer_reports.contract_expires_on),
      loan_ends_on = COALESCE(EXCLUDED.loan_ends_on, transfer_reports.loan_ends_on),
      has_option_to_buy = COALESCE(EXCLUDED.has_option_to_buy, transfer_reports.has_option_to_buy),
      has_obligation_to_buy = COALESCE(EXCLUDED.has_obligation_to_buy, transfer_reports.has_obligation_to_buy),
      sell_on_percentage = COALESCE(EXCLUDED.sell_on_percentage, transfer_reports.sell_on_percentage),
      medical_status = EXCLUDED.medical_status, agreement_status = EXCLUDED.agreement_status,
      confidence = GREATEST(transfer_reports.confidence, EXCLUDED.confidence),
      first_reported_at = LEAST(transfer_reports.first_reported_at, EXCLUDED.first_reported_at),
      last_reported_at = GREATEST(transfer_reports.last_reported_at, EXCLUDED.last_reported_at),
      normalized_data = EXCLUDED.normalized_data
  RETURNING id
),
sources AS (
  INSERT INTO transfer_report_sources (transfer_report_id, raw_post_id, source_observed_at, extracted_data, is_preferred)
  SELECT (SELECT id FROM report), (source->>'raw_post_id')::bigint,
    (source->>'posted_at')::timestamptz, source, false
  FROM input, jsonb_array_elements(input.payload->'sources') AS source
  ON CONFLICT (transfer_report_id, raw_post_id) DO UPDATE
  SET source_observed_at = EXCLUDED.source_observed_at,
      extracted_data = EXCLUDED.extracted_data,
      is_preferred = false
),
mark_merged AS (
  UPDATE raw_posts SET processing_state = 'merged', classified_at = CURRENT_TIMESTAMP
  WHERE id IN (
    SELECT (source->>'raw_post_id')::bigint
    FROM input, jsonb_array_elements(input.payload->'sources') AS source
  )
),
revision AS (
  INSERT INTO transfer_report_revisions (transfer_report_id, revision_number, content_sha256, snapshot)
  SELECT (SELECT id FROM report),
    COALESCE((SELECT max(revision_number) + 1 FROM transfer_report_revisions WHERE transfer_report_id = (SELECT id FROM report)), 1),
    payload->>'content_sha256', payload->'snapshot'
  FROM input
  WHERE NOT EXISTS (
    SELECT 1 FROM transfer_report_revisions
    WHERE transfer_report_id = (SELECT id FROM report) AND content_sha256 = input.payload->>'content_sha256'
  )
  ON CONFLICT (transfer_report_id, content_sha256) DO NOTHING
  RETURNING id
)
SELECT (SELECT id::text FROM report) AS transfer_report_id,
  (SELECT id::text FROM revision) AS revision_id,
  (SELECT payload->>'preferred_raw_post_id' FROM input) AS preferred_raw_post_id
WHERE false;

WITH input AS (SELECT $1::jsonb AS payload),
report AS (
  SELECT transfer_reports.id
  FROM transfer_reports, input
  WHERE transfer_reports.dedupe_key = input.payload->>'dedupe_key'
)
SELECT report.id::text AS transfer_report_id,
  (SELECT revision.id::text FROM transfer_report_revisions revision, input
    WHERE revision.transfer_report_id = report.id
      AND revision.content_sha256 = input.payload->>'content_sha256') AS revision_id,
  input.payload->>'preferred_raw_post_id' AS preferred_raw_post_id,
  COALESCE((SELECT jsonb_agg(DISTINCT source->>'external_post_id')
    FILTER (WHERE source->>'external_post_id' ~ '^[0-9]+$')
    FROM jsonb_array_elements(COALESCE(input.payload->'sources', '[]'::jsonb)) AS source), '[]'::jsonb) AS processed_post_external_ids,
  CASE input.payload->>'probability_mode'
    WHEN 'shadow' THEN apply_probability_v1_shadow(report.id, input.payload)::text
    WHEN 'active' THEN apply_probability_v1_active(report.id, input.payload)::text
  END AS probability_revision_id
FROM input CROSS JOIN report;`.trim();
}

function enrichmentContextSql() {
  return `
WITH requested_input AS (
  SELECT DISTINCT value::text::bigint AS transfer_report_id
  FROM jsonb_array_elements_text($1::jsonb)
),
historical_candidates AS (
  SELECT tr.id AS transfer_report_id
  FROM transfer_reports tr
  JOIN LATERAL (
    SELECT attempt.status, attempt.retryable, attempt.next_retry_at, attempt.started_at,
      attempt.evidence->>'resolver_version' AS resolver_version,
      attempt.evidence->'statistics_selection'->>'selector_version' AS statistics_selector_version,
      attempt.evidence->'warning_codes' AS warning_codes
    FROM player_enrichment_attempts attempt
    WHERE attempt.transfer_report_id = tr.id
    ORDER BY attempt.started_at DESC, attempt.id DESC
    LIMIT 1
  ) latest_attempt ON true
  WHERE NOT EXISTS (SELECT 1 FROM requested_input WHERE requested_input.transfer_report_id = tr.id)
    AND NOT EXISTS (
    SELECT 1 FROM transfer_report_player_resolutions resolution
    WHERE resolution.transfer_report_id = tr.id
  )
    AND (
      (
        latest_attempt.status IN ('unresolved', 'ambiguous')
        AND (
          latest_attempt.started_at <= CURRENT_TIMESTAMP - interval '24 hours'
          OR latest_attempt.resolver_version IS DISTINCT FROM 'identity-v9'
        )
      )
      OR (
        latest_attempt.status IN ('provider_failure', 'timeout', 'rate_limited', 'deferred', 'schema_failure')
        AND latest_attempt.retryable
        AND (
          latest_attempt.next_retry_at <= CURRENT_TIMESTAMP
          OR latest_attempt.resolver_version IS DISTINCT FROM 'identity-v9'
        )
      )
      OR (
        latest_attempt.status = 'partial'
        AND latest_attempt.warning_codes ? 'statistics_unavailable'
        AND (
          latest_attempt.statistics_selector_version IS DISTINCT FROM 'statistics-v2'
          OR (latest_attempt.retryable AND latest_attempt.next_retry_at <= CURRENT_TIMESTAMP)
        )
      )
    )
  ORDER BY
    (latest_attempt.statistics_selector_version IS DISTINCT FROM 'statistics-v2') DESC,
    (latest_attempt.resolver_version IS DISTINCT FROM 'identity-v9') DESC,
    latest_attempt.started_at,
    tr.id
  LIMIT 25
),
requested AS (
  SELECT transfer_report_id, true AS is_current_request FROM requested_input
  UNION ALL
  SELECT transfer_report_id, false AS is_current_request FROM historical_candidates
)
SELECT
  tr.id::text AS transfer_report_id,
  requested.is_current_request,
  tr.player_id::text AS placeholder_player_id,
  tr.reported_player_name,
  tr.current_club_name,
  COALESCE(post.posted_at, tr.created_at, CURRENT_TIMESTAMP) AS as_of_date,
  tr.normalized_data->>'former_club_name' AS former_club_name,
  tr.destination_club_name,
  tr.classification,
  tr.move_type,
  tr.fee_amount,
  tr.fee_currency,
  tr.confidence,
  COALESCE((latest_revision.snapshot->>'is_huge_rumor')::boolean, false) AS is_huge_rumor,
  COALESCE((latest_revision.snapshot->>'is_digest_worthy')::boolean, false) AS is_digest_worthy,
  source.username AS source_username,
  source.display_name AS source_name,
  source.priority_rank AS source_priority_rank,
  source.reliability_score AS source_reliability_score,
  provider_id.provider_player_id,
  current.profile_snapshot_id::text,
  current.current_provider_team_id::text AS profile_current_provider_team_id,
  current.profile_fresh_until,
  current.statistics_snapshot_id::text,
  CASE WHEN current.season_state = 'latest_completed'
       THEN current.statistics_fresh_until
       ELSE NULL
  END AS statistics_fresh_until,
  COALESCE(aliases.rows, '[]'::jsonb) AS aliases,
  COALESCE(overrides.rows, '[]'::jsonb) AS identity_overrides,
  CASE WHEN current.provider_team_id IS NOT NULL
         AND team_mapping.fresh_until > CURRENT_TIMESTAMP
       THEN jsonb_build_object(
         'provider_team_id', current.provider_team_id,
         'provider_unique_tournament_id', competition.provider_unique_tournament_id
       )
       ELSE NULL
  END AS team_mapping,
  team_mapping.fresh_until > CURRENT_TIMESTAMP AS team_mapping_fresh,
  CASE WHEN season.id IS NOT NULL AND season.fresh_until > CURRENT_TIMESTAMP
       THEN jsonb_build_object(
         'provider_season_id', season.provider_season_id,
         'label', season.label,
         'state', season.season_state
       )
       ELSE NULL
  END AS season_mapping,
  season.fresh_until > CURRENT_TIMESTAMP AS season_mapping_fresh,
  latest_attempt.status AS latest_attempt_status,
  latest_attempt.started_at AS latest_attempt_started_at,
  latest_attempt.next_retry_at AS latest_attempt_next_retry_at,
  latest_attempt.resolver_version AS latest_attempt_resolver_version,
  latest_attempt.statistics_selector_version AS latest_attempt_statistics_selector_version,
  (latest_attempt.resolver_version IS DISTINCT FROM 'identity-v9'
    OR (
      latest_attempt.status = 'partial'
      AND latest_attempt.warning_codes ? 'statistics_unavailable'
      AND latest_attempt.statistics_selector_version IS DISTINCT FROM 'statistics-v2'
    )) AS force_resolver_retry,
  $2::text AS workflow_run_id
FROM requested
JOIN transfer_reports tr ON tr.id = requested.transfer_report_id
JOIN LATERAL (
  SELECT
    COALESCE(
      tr.normalized_data->>'reported_name_key',
      NULLIF(btrim(regexp_replace(lower(normalize(tr.reported_player_name, NFKC)), '[[:punct:][:space:]]+', ' ', 'g')), '')
    ) AS reported_name_key,
    COALESCE(
      tr.normalized_data->>'current_club_key',
      NULLIF(btrim(regexp_replace(lower(normalize(tr.current_club_name, NFKC)), '[[:punct:][:space:]]+', ' ', 'g')), '')
    ) AS current_club_key,
    COALESCE(
      tr.normalized_data->>'destination_club_key',
      NULLIF(btrim(regexp_replace(lower(normalize(tr.destination_club_name, NFKC)), '[[:punct:][:space:]]+', ' ', 'g')), '')
    ) AS destination_club_key
) context_key ON true
JOIN LATERAL (
  SELECT revision.snapshot
  FROM transfer_report_revisions revision
  WHERE revision.transfer_report_id = tr.id
  ORDER BY revision.revision_number DESC, revision.id DESC
  LIMIT 1
) latest_revision ON true
LEFT JOIN transfer_report_sources preferred_source
  ON preferred_source.transfer_report_id = tr.id
 AND preferred_source.is_preferred
LEFT JOIN raw_posts post ON post.id = preferred_source.raw_post_id
LEFT JOIN source_accounts source ON source.id = post.source_account_id
LEFT JOIN LATERAL (
  SELECT selected.provider_player_id, selected.player_id
  FROM (
    SELECT provider.provider_player_id, provider.player_id, 0 AS priority
    FROM transfer_report_player_resolutions resolution
    JOIN player_provider_ids provider ON provider.id = resolution.player_provider_id
    WHERE resolution.transfer_report_id = tr.id
    UNION ALL
    SELECT min(provider.provider_player_id), min(provider.player_id), 1 AS priority
    FROM player_aliases alias
    JOIN player_provider_ids provider
      ON provider.player_id = alias.player_id AND provider.provider = 'sofascore'
    WHERE alias.provider = 'sofascore'
      AND alias.is_active
      AND alias.unicode_key IS NOT DISTINCT FROM context_key.reported_name_key
    HAVING count(DISTINCT provider.provider_player_id) = 1
  ) selected
  ORDER BY selected.priority
  LIMIT 1
) provider_id ON true
LEFT JOIN current_player_enrichment current
  ON current.transfer_report_id = tr.id
LEFT JOIN provider_teams team
  ON team.id = current.current_provider_team_id
LEFT JOIN team_competition_mappings team_mapping
  ON team_mapping.provider_team_id = team.id
 AND team_mapping.superseded_at IS NULL
LEFT JOIN provider_competitions competition
  ON competition.id = team_mapping.provider_competition_id
LEFT JOIN provider_seasons season
  ON season.provider_competition_id = competition.id
 AND season.is_selected
 AND season.season_state = 'latest_completed'
LEFT JOIN LATERAL (
  SELECT jsonb_agg(alias.alias ORDER BY alias.id) AS rows
  FROM player_aliases alias
  WHERE alias.player_id = provider_id.player_id
    AND alias.provider = 'sofascore'
    AND alias.is_active
) aliases ON true
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object(
    'action', CASE identity_override.override_action
      WHEN 'reject_candidate' THEN 'reject'
      ELSE identity_override.override_action
    END,
    'provider_player_id', identity_override.provider_player_id,
    'effective_from', identity_override.effective_at,
    'revoked_at', identity_override.revoked_at,
    'active', identity_override.revoked_at IS NULL
  ) ORDER BY identity_override.id) AS rows
  FROM player_identity_overrides identity_override
  WHERE identity_override.provider = 'sofascore'
    AND identity_override.revoked_at IS NULL
    AND identity_override.effective_at <= CURRENT_TIMESTAMP
    AND identity_override.reported_name_key IS NOT DISTINCT FROM context_key.reported_name_key
    AND identity_override.current_club_key IS NOT DISTINCT FROM context_key.current_club_key
    AND identity_override.destination_club_key IS NOT DISTINCT FROM context_key.destination_club_key
) overrides ON true
LEFT JOIN LATERAL (
  SELECT attempt.status, attempt.started_at, attempt.next_retry_at,
    attempt.evidence->>'resolver_version' AS resolver_version,
    attempt.evidence->'statistics_selection'->>'selector_version' AS statistics_selector_version,
    attempt.evidence->'warning_codes' AS warning_codes
  FROM player_enrichment_attempts attempt
  WHERE attempt.transfer_report_id = tr.id
  ORDER BY attempt.started_at DESC, attempt.id DESC
  LIMIT 1
) latest_attempt ON true
ORDER BY tr.id;`.trim();
}

function persistEnrichmentSql() {
  return `
WITH input AS (
  SELECT $1::jsonb AS payload, $2::bigint AS workflow_run_id
),
items AS (
  SELECT item
  FROM input, jsonb_array_elements(input.payload->'items') item
),
expanded AS (
  SELECT item, report_id::text::bigint AS transfer_report_id
  FROM items, jsonb_array_elements_text(item->'report_ids') report_id
),
resolved_items AS (
  SELECT DISTINCT ON (item->'identity'->>'provider_player_id')
    item,
    item->'identity'->>'provider_player_id' AS provider_player_id,
    item->'identity'->>'stable_source_identifier' AS stable_source_identifier,
    item->'identity'->>'canonical_name' AS canonical_name
  FROM expanded
  WHERE item->'identity' IS NOT NULL
    AND item->>'status' IN ('fresh', 'cache_hit', 'partial', 'unsupported_competition', 'missing_season', 'club_conflict', 'unattached')
    AND item->'identity'->>'provider' = 'sofascore'
    AND item->'identity'->>'provider_player_id' ~ '^[0-9]+$'
  ORDER BY item->'identity'->>'provider_player_id', transfer_report_id
),
canonical_players AS (
  INSERT INTO players (identity_key, display_name, normalized_name)
  SELECT stable_source_identifier, canonical_name,
    COALESCE(NULLIF(item->'request_context'->>'reported_name_key', ''), lower(canonical_name))
  FROM resolved_items
  WHERE NULLIF(stable_source_identifier, '') IS NOT NULL
    AND NULLIF(canonical_name, '') IS NOT NULL
  ON CONFLICT (identity_key) DO UPDATE
  SET display_name = EXCLUDED.display_name,
      normalized_name = EXCLUDED.normalized_name
  RETURNING id, identity_key
),
provider_ids AS (
  INSERT INTO player_provider_ids (
    player_id, provider, provider_player_id, canonical_name, mapping_source,
    match_score, match_margin, resolver_version, evidence, verified_at, last_seen_at
  )
  SELECT player.id, 'sofascore', resolved.provider_player_id, resolved.canonical_name,
    CASE WHEN resolved.item->'identity'->>'resolver_version' = 'manual-identity-v1'
      THEN 'manual' ELSE 'automatic' END,
    NULLIF(resolved.item->'identity'->>'score', '')::numeric,
    NULLIF(resolved.item->'identity'->>'margin', '')::numeric,
    resolved.item->'identity'->>'resolver_version',
    jsonb_build_object('item_key', resolved.item->>'item_key'),
    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
  FROM resolved_items resolved
  JOIN canonical_players player
    ON player.identity_key = resolved.stable_source_identifier
  ON CONFLICT (provider, provider_player_id) DO UPDATE
  SET canonical_name = EXCLUDED.canonical_name,
      match_score = EXCLUDED.match_score,
      match_margin = EXCLUDED.match_margin,
      resolver_version = EXCLUDED.resolver_version,
      evidence = EXCLUDED.evidence,
      verified_at = EXCLUDED.verified_at,
      last_seen_at = EXCLUDED.last_seen_at
  RETURNING id, player_id, provider_player_id
),
report_resolutions AS (
  INSERT INTO transfer_report_player_resolutions (
    transfer_report_id, player_provider_id, resolution_source, match_score,
    match_margin, resolver_version, evidence, verified_at
  )
  SELECT expanded.transfer_report_id, provider_id.id,
    CASE WHEN expanded.item->'identity'->>'resolver_version' = 'manual-identity-v1'
      THEN 'manual' ELSE 'automatic' END,
    NULLIF(expanded.item->'identity'->>'score', '')::numeric,
    NULLIF(expanded.item->'identity'->>'margin', '')::numeric,
    expanded.item->'identity'->>'resolver_version',
    jsonb_build_object('item_key', expanded.item->>'item_key'),
    CURRENT_TIMESTAMP
  FROM expanded
  JOIN provider_ids provider_id
    ON provider_id.provider_player_id = expanded.item->'identity'->>'provider_player_id'
  WHERE expanded.item->>'status' IN ('fresh', 'cache_hit', 'partial', 'unsupported_competition', 'missing_season', 'club_conflict', 'unattached')
  ON CONFLICT (transfer_report_id) DO UPDATE
  SET player_provider_id = EXCLUDED.player_provider_id,
      resolution_source = EXCLUDED.resolution_source,
      match_score = EXCLUDED.match_score,
      match_margin = EXCLUDED.match_margin,
      resolver_version = EXCLUDED.resolver_version,
      evidence = EXCLUDED.evidence,
      verified_at = EXCLUDED.verified_at
  RETURNING transfer_report_id, player_provider_id
),
canonical_reports AS (
  UPDATE transfer_reports report
  SET player_id = provider_id.player_id
  FROM report_resolutions resolution
  JOIN provider_ids provider_id
    ON provider_id.id = resolution.player_provider_id
  WHERE report.id = resolution.transfer_report_id
  RETURNING report.id, report.player_id
),
aliases AS (
  INSERT INTO player_aliases (
    player_id, provider, alias, unicode_key, folded_key, alias_type, source, evidence
  )
  SELECT DISTINCT ON (
    canonical.player_id,
    expanded.item->'request_context'->>'reported_name_key'
  ) canonical.player_id, 'sofascore', report.reported_player_name,
    expanded.item->'request_context'->>'reported_name_key',
    expanded.item->'request_context'->>'reported_name_key',
    'report', 'transfer_report',
    jsonb_build_object('transfer_report_id', report.id::text)
  FROM expanded
  JOIN canonical_reports canonical ON canonical.id = expanded.transfer_report_id
  JOIN transfer_reports report ON report.id = expanded.transfer_report_id
  WHERE NULLIF(expanded.item->'request_context'->>'reported_name_key', '') IS NOT NULL
  ORDER BY canonical.player_id,
    expanded.item->'request_context'->>'reported_name_key',
    report.id,
    expanded.item->>'item_key'
  ON CONFLICT (player_id, provider, unicode_key) DO UPDATE
  SET alias = EXCLUDED.alias, evidence = EXCLUDED.evidence, is_active = true
  RETURNING id
),
teams AS (
  INSERT INTO provider_teams (
    provider, provider_team_id, canonical_name, unicode_key, folded_key,
    country, category, entity_scope, gender, age_group,
    raw_metadata_sha256, metadata_schema_version, last_seen_at
  )
  SELECT DISTINCT ON (item->'profile'->'current_club'->>'provider_team_id')
    'sofascore',
    item->'profile'->'current_club'->>'provider_team_id',
    item->'profile'->'current_club'->>'name',
    lower(item->'profile'->'current_club'->>'name'),
    lower(item->'profile'->'current_club'->>'name'),
    item->'profile'->'raw_payload'->'player'->'team'->'country'->>'name',
    item->'profile'->'raw_payload'->'player'->'team'->'category'->>'name',
    'club', 'men', 'senior',
    item->'profile'->>'raw_sha256', 'sofascore-adapter-v1',
    (item->'profile'->>'retrieved_at')::timestamptz
  FROM items
  WHERE item->'profile'->'current_club'->>'provider_team_id' ~ '^[0-9]+$'
    AND NULLIF(item->'profile'->'current_club'->>'name', '') IS NOT NULL
  ON CONFLICT (provider, provider_team_id) DO UPDATE
  SET canonical_name = EXCLUDED.canonical_name,
      unicode_key = EXCLUDED.unicode_key,
      folded_key = EXCLUDED.folded_key,
      country = EXCLUDED.country,
      category = EXCLUDED.category,
      raw_metadata_sha256 = EXCLUDED.raw_metadata_sha256,
      metadata_schema_version = EXCLUDED.metadata_schema_version,
      last_seen_at = EXCLUDED.last_seen_at
  RETURNING id, provider_team_id
),
competitions AS (
  INSERT INTO provider_competitions (
    provider, provider_unique_tournament_id, name, competition_kind,
    team_scope, gender, age_group, tier, eligibility, classification_source,
    rule_version, evidence, last_seen_at
  )
  SELECT DISTINCT ON (item->'statistics'->>'provider_unique_tournament_id')
    'sofascore',
    item->'statistics'->>'provider_unique_tournament_id',
    item->'statistics'->>'competition',
    'domestic_league', 'club', 'men', 'senior', 1, 'eligible', 'automatic',
    'competition-v1',
    jsonb_build_object('validated_by_service', true, 'item_key', item->>'item_key'),
    (item->'statistics'->>'retrieved_at')::timestamptz
  FROM items
  WHERE item->'statistics'->>'provider_unique_tournament_id' ~ '^[0-9]+$'
    AND NULLIF(item->'statistics'->>'competition', '') IS NOT NULL
  ON CONFLICT (provider, provider_unique_tournament_id) DO UPDATE
  SET name = EXCLUDED.name,
      evidence = EXCLUDED.evidence,
      last_seen_at = EXCLUDED.last_seen_at
  RETURNING id, provider_unique_tournament_id
),
incoming_seasons AS (
  SELECT DISTINCT ON (
    competition.id, item->'statistics'->>'provider_season_id'
  ) competition.id AS provider_competition_id,
    item->'statistics'->>'provider_season_id' AS provider_season_id,
    item->'statistics'->>'season' AS label,
    item->'statistics'->>'season_state' AS season_state,
    item->'statistics'->>'content_sha256' AS provider_list_sha256,
    (item->'statistics'->>'retrieved_at')::timestamptz AS retrieved_at
  FROM items
  JOIN competitions competition
    ON competition.provider_unique_tournament_id =
      item->'statistics'->>'provider_unique_tournament_id'
  WHERE item->'statistics'->>'provider_season_id' ~ '^[0-9]+$'
    AND item->'statistics'->>'season_state' IN ('active', 'latest_completed')
    AND NULLIF(item->'statistics'->>'season', '') IS NOT NULL
),
deselected_seasons AS (
  UPDATE provider_seasons season
  SET is_selected = false, superseded_at = CURRENT_TIMESTAMP
  FROM incoming_seasons incoming
  WHERE season.provider_competition_id = incoming.provider_competition_id
    AND season.is_selected
    AND season.provider_season_id <> incoming.provider_season_id
  RETURNING season.id
),
seasons AS (
  INSERT INTO provider_seasons (
    provider_competition_id, provider_season_id, label, observed_provider_order,
    season_state, is_selected, selection_source, provider_list_sha256,
    resolver_version, evidence, selected_at, retrieved_at, fresh_until
  )
  SELECT incoming.provider_competition_id, incoming.provider_season_id, incoming.label,
    0, incoming.season_state, true, 'automatic', incoming.provider_list_sha256,
    'season-v1', jsonb_build_object('validated_by_service', true),
    CURRENT_TIMESTAMP, incoming.retrieved_at, incoming.retrieved_at + interval '24 hours'
  FROM incoming_seasons incoming
  CROSS JOIN (SELECT count(*) FROM deselected_seasons) completed
  ON CONFLICT (provider_competition_id, provider_season_id) DO UPDATE
  SET label = EXCLUDED.label,
      season_state = EXCLUDED.season_state,
      is_selected = true,
      selected_at = EXCLUDED.selected_at,
      superseded_at = NULL,
      provider_list_sha256 = EXCLUDED.provider_list_sha256,
      evidence = EXCLUDED.evidence,
      retrieved_at = EXCLUDED.retrieved_at,
      fresh_until = EXCLUDED.fresh_until
  RETURNING id, provider_competition_id, provider_season_id
),
incoming_team_mappings AS (
  SELECT DISTINCT team.id AS provider_team_id, competition.id AS provider_competition_id
  FROM items
  JOIN teams team
    ON team.provider_team_id = item->'profile'->'current_club'->>'provider_team_id'
  JOIN competitions competition
    ON competition.provider_unique_tournament_id =
      item->'statistics'->>'provider_unique_tournament_id'
  WHERE item->'profile'->'raw_payload'->'player'->'team'->'primaryUniqueTournament'->>'id' =
    item->'statistics'->>'provider_unique_tournament_id'
),
unambiguous_team_mappings AS (
  SELECT provider_team_id, min(provider_competition_id) AS provider_competition_id
  FROM incoming_team_mappings
  GROUP BY provider_team_id
  HAVING count(DISTINCT provider_competition_id) = 1
),
team_mappings AS (
  INSERT INTO team_competition_mappings (
    provider_team_id, provider_competition_id, mapping_source, rule_version,
    evidence, effective_from, verified_at, fresh_until
  )
  SELECT incoming.provider_team_id, incoming.provider_competition_id,
    'automatic', 'competition-v1',
    jsonb_build_object('validated_by_service', true),
    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + interval '24 hours'
  FROM unambiguous_team_mappings incoming
  WHERE NOT EXISTS (
    SELECT 1 FROM team_competition_mappings existing
    WHERE existing.provider_team_id = incoming.provider_team_id
      AND existing.superseded_at IS NULL
      AND existing.provider_competition_id <> incoming.provider_competition_id
  )
  ON CONFLICT (provider_team_id) WHERE superseded_at IS NULL DO UPDATE
  SET provider_competition_id = EXCLUDED.provider_competition_id,
      rule_version = EXCLUDED.rule_version,
      evidence = EXCLUDED.evidence,
      verified_at = EXCLUDED.verified_at,
      fresh_until = EXCLUDED.fresh_until
  RETURNING id
),
profiles AS (
  INSERT INTO player_profile_snapshots (
    player_provider_id, canonical_name, current_provider_team_id, nationality,
    date_of_birth, age, primary_position, height_cm, preferred_foot,
    market_value, market_value_currency, stable_source_identifier,
    provider_retrieved_at, fresh_until, normalized_schema_version,
    resolver_version, content_sha256, raw_sha256, raw_cache_key,
    raw_profile, derived_fields
  )
  SELECT provider_id.id,
    item->'profile'->>'canonical_name',
    team.id,
    item->'profile'->>'nationality',
    NULLIF(item->'profile'->>'date_of_birth', '')::date,
    NULLIF(item->'profile'->>'age', '')::smallint,
    item->'profile'->>'primary_position',
    NULLIF(item->'profile'->>'height_cm', '')::smallint,
    item->'profile'->>'preferred_foot',
    NULLIF(item->'profile'->>'market_value', '')::numeric,
    NULLIF(item->'profile'->>'market_value_currency', ''),
    item->'identity'->>'stable_source_identifier',
    (item->'profile'->>'retrieved_at')::timestamptz,
    (item->'profile'->>'retrieved_at')::timestamptz + interval '24 hours',
    'enrichment-v1', item->'identity'->>'resolver_version',
    item->'profile'->>'content_sha256',
    item->'profile'->>'raw_sha256',
    item->'profile'->>'raw_cache_key',
    item->'profile'->'raw_payload',
    '{}'::jsonb
  FROM items
  JOIN provider_ids provider_id
    ON provider_id.provider_player_id = item->'identity'->>'provider_player_id'
  LEFT JOIN teams team
    ON team.provider_team_id = item->'profile'->'current_club'->>'provider_team_id'
  WHERE jsonb_typeof(item->'profile') = 'object'
  ON CONFLICT (player_provider_id, provider_retrieved_at, content_sha256) DO NOTHING
  RETURNING id
),
statistics AS (
  INSERT INTO player_season_stat_snapshots (
    player_provider_id, current_provider_team_id, provider_competition_id,
    provider_season_id, aggregation_scope, provider_retrieved_at, fresh_until,
    normalized_schema_version, resolver_version, content_sha256, raw_sha256,
    raw_cache_key, raw_statistics, derived_fields, appearances, starts,
    minutes_played, minutes_per_appearance, goals, expected_goals, assists,
    expected_assists, average_rating, yellow_cards, red_cards,
    goalkeeper_clean_sheets, goalkeeper_saves
  )
  SELECT provider_id.id, team.id, competition.id, season.id,
    item->'statistics'->>'scope',
    (item->'statistics'->>'retrieved_at')::timestamptz,
    (item->'statistics'->>'retrieved_at')::timestamptz + interval '12 hours',
    'enrichment-v1', item->'identity'->>'resolver_version',
    item->'statistics'->>'content_sha256',
    item->'statistics'->>'raw_sha256',
    item->'statistics'->>'raw_cache_key',
    item->'statistics'->'raw_payload',
    '{}'::jsonb,
    NULLIF(item->'statistics'->>'appearances', '')::integer,
    NULLIF(item->'statistics'->>'starts', '')::integer,
    NULLIF(item->'statistics'->>'minutes_played', '')::integer,
    NULLIF(item->'statistics'->>'minutes_per_game', '')::numeric,
    NULLIF(item->'statistics'->>'goals', '')::integer,
    NULLIF(item->'statistics'->>'expected_goals', '')::numeric,
    NULLIF(item->'statistics'->>'assists', '')::integer,
    NULLIF(item->'statistics'->>'expected_assists', '')::numeric,
    NULLIF(item->'statistics'->>'average_rating', '')::numeric,
    NULLIF(item->'statistics'->>'yellow_cards', '')::integer,
    NULLIF(item->'statistics'->>'red_cards', '')::integer,
    NULLIF(item->'statistics'->>'clean_sheets', '')::integer,
    NULLIF(item->'statistics'->>'saves', '')::integer
  FROM items
  JOIN provider_ids provider_id
    ON provider_id.provider_player_id = item->'identity'->>'provider_player_id'
  JOIN teams team
    ON team.provider_team_id = item->'profile'->'current_club'->>'provider_team_id'
  JOIN competitions competition
    ON competition.provider_unique_tournament_id =
      item->'statistics'->>'provider_unique_tournament_id'
  JOIN seasons season
    ON season.provider_competition_id = competition.id
   AND season.provider_season_id = item->'statistics'->>'provider_season_id'
  WHERE jsonb_typeof(item->'statistics') = 'object'
    AND item->'statistics'->>'scope' = 'selected_domestic_league_all_clubs'
  ON CONFLICT (
    player_provider_id, provider_season_id, aggregation_scope,
    provider_retrieved_at, content_sha256
  ) DO NOTHING
  RETURNING id
),
attempts AS (
  INSERT INTO player_enrichment_attempts (
    request_key, batch_request_key, item_key, workflow_run_id,
    transfer_report_id, player_id, player_provider_id, status, retryable,
    next_retry_at, match_score, match_margin, provider_call_count,
    cache_hit_count, request_context, evidence, error_code, error_fingerprint,
    error_message, started_at, completed_at
  )
  SELECT
    (input.payload->>'request_id') || ':' || (expanded.item->>'item_key') || ':' ||
      expanded.transfer_report_id::text,
    input.payload->>'request_id',
    expanded.item->>'item_key',
    input.workflow_run_id,
    expanded.transfer_report_id,
    canonical.player_id,
    provider_id.id,
    CASE
      WHEN expanded.item->>'status' = 'partial'
       AND expanded.item->'warning_codes' ? 'unattached' THEN 'unattached'
      WHEN expanded.item->>'status' = 'partial'
       AND expanded.item->'warning_codes' ? 'missing_season' THEN 'missing_season'
      ELSE expanded.item->>'status'
    END,
    CASE WHEN expanded.item->>'status' IN ('unresolved', 'ambiguous')
      THEN true ELSE COALESCE((expanded.item->>'retryable')::boolean, false) END,
    CASE
      WHEN expanded.item->>'status' IN ('unresolved', 'ambiguous')
        THEN CURRENT_TIMESTAMP + interval '24 hours'
      WHEN COALESCE((expanded.item->>'retryable')::boolean, false)
        THEN CURRENT_TIMESTAMP + interval '10 minutes'
      ELSE NULL
    END,
    NULLIF(expanded.item->'identity'->>'score', '')::numeric,
    NULLIF(expanded.item->'identity'->>'margin', '')::numeric,
    COALESCE((expanded.item->>'provider_calls')::integer, 0),
    COALESCE((expanded.item->>'cache_hits')::integer, 0),
    COALESCE(expanded.item->'request_context', '{}'::jsonb),
    jsonb_build_object(
      'warning_codes', COALESCE(expanded.item->'warning_codes', '[]'::jsonb),
      'candidate_count', CASE
        WHEN jsonb_typeof(expanded.item->'candidates') = 'array'
          THEN jsonb_array_length(expanded.item->'candidates')
        ELSE 0
      END,
      'candidates', CASE
        WHEN jsonb_typeof(expanded.item->'candidates') = 'array'
          THEN expanded.item->'candidates'
        ELSE '[]'::jsonb
      END,
      'resolver_version', expanded.item->>'resolver_version',
      'statistics_selection', expanded.item->'statistics_selection'
    ),
    expanded.item->'error'->>'code',
    CASE WHEN expanded.item->'error'->>'code' IS NULL THEN NULL
      ELSE (expanded.item->>'item_key') || ':' || (expanded.item->'error'->>'code') END,
    expanded.item->'error'->>'code',
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
  FROM input
  CROSS JOIN expanded
  LEFT JOIN canonical_reports canonical
    ON canonical.id = expanded.transfer_report_id
  LEFT JOIN provider_ids provider_id
    ON provider_id.provider_player_id =
      expanded.item->'identity'->>'provider_player_id'
  CROSS JOIN (
    SELECT count(*) FROM aliases
  ) alias_completion
  CROSS JOIN (
    SELECT count(*) FROM team_mappings
  ) mapping_completion
  CROSS JOIN (
    SELECT count(*) FROM profiles
  ) profile_completion
  CROSS JOIN (
    SELECT count(*) FROM statistics
  ) statistics_completion
  ON CONFLICT (request_key) DO UPDATE
  SET status = EXCLUDED.status,
      retryable = EXCLUDED.retryable,
      next_retry_at = EXCLUDED.next_retry_at,
      provider_call_count = EXCLUDED.provider_call_count,
      cache_hit_count = EXCLUDED.cache_hit_count,
      evidence = EXCLUDED.evidence,
      error_code = EXCLUDED.error_code,
      error_fingerprint = EXCLUDED.error_fingerprint,
      error_message = EXCLUDED.error_message,
      completed_at = EXCLUDED.completed_at
  RETURNING id
)
SELECT true AS enrichment_persisted,
  (SELECT count(*) FROM attempts)::integer AS attempt_count,
  input.payload->>'request_id' AS request_id
FROM input;`.trim();
}

function candidatesSql() {
  return `
WITH fee_projection AS (
  SELECT CASE WHEN $4::text = 'active'
    THEN project_transfer_fee_context(
      CURRENT_TIMESTAMP, $1::timestamptz, $2::timestamptz
    ) ELSE 0 END
), pending_candidates AS (
  SELECT r.id::text AS revision_id, r.snapshot,
    s.priority_rank, s.reliability_score, s.is_official, s.username AS source_username, s.display_name AS source_name,
    p.post_url, p.posted_at,
    dd.idempotency_key AS pending_idempotency_key,
    dd.window_started_at AS pending_window_started_at,
    dd.window_ended_at AS pending_window_ended_at,
    dd.request_payload AS pending_request_payload,
    NULL::jsonb AS enrichment
  FROM digest_deliveries dd
  JOIN digest_items di ON di.digest_delivery_id = dd.id
  JOIN transfer_report_revisions r ON r.id = di.transfer_report_revision_id
  JOIN transfer_reports tr ON tr.id = r.transfer_report_id
  JOIN transfer_report_sources trs ON trs.transfer_report_id = tr.id AND trs.is_preferred
  JOIN raw_posts p ON p.id = trs.raw_post_id
  JOIN source_accounts s ON s.id = p.source_account_id
  WHERE dd.status = 'pending'
),
latest_revisions AS (
  SELECT DISTINCT ON (transfer_report_id) id, transfer_report_id, snapshot, created_at
  FROM transfer_report_revisions, fee_projection
  ORDER BY transfer_report_id, revision_number DESC, id DESC
),
fresh_candidates AS (
  SELECT r.id::text AS revision_id, r.snapshot,
  s.priority_rank, s.reliability_score, s.is_official, s.username AS source_username, s.display_name AS source_name,
  p.post_url, p.posted_at,
  NULL::text AS pending_idempotency_key,
  NULL::timestamptz AS pending_window_started_at,
  NULL::timestamptz AS pending_window_ended_at,
  NULL::jsonb AS pending_request_payload,
  CASE WHEN $4::text = 'active' THEN NULLIF(jsonb_strip_nulls(jsonb_build_object(
    'profile', CASE WHEN
      current.profile_fresh_until > CURRENT_TIMESTAMP
      OR (
        current.profile_retrieved_at >= CURRENT_TIMESTAMP - interval '72 hours'
        AND latest_attempt.status IN (
          'provider_failure', 'rate_limited', 'timeout', 'schema_failure', 'deferred'
        )
        AND latest_attempt.started_at >= current.profile_fresh_until
      )
      OR (
        current.current_provider_team_id IS NULL
        AND latest_attempt.status = 'unattached'
        AND current.profile_retrieved_at >= CURRENT_TIMESTAMP - interval '7 days'
      )
    THEN jsonb_strip_nulls(jsonb_build_object(
      'snapshot_id', current.profile_snapshot_id::text,
      'canonical_name', current.canonical_name,
      'current_club_name', current.current_club_name,
      'nationality', current.nationality,
      'date_of_birth', current.date_of_birth,
      'age', current.age,
      'primary_position', current.primary_position,
      'height_cm', current.height_cm,
      'preferred_foot', current.preferred_foot,
      'market_value', current.market_value,
      'market_value_currency', current.market_value_currency,
      'retrieved_at', current.profile_retrieved_at,
      'fresh_until', current.profile_fresh_until,
      'stale', current.profile_fresh_until <= CURRENT_TIMESTAMP
    )) ELSE NULL END,
    'statistics', CASE WHEN
      current.season_state = 'latest_completed'
      AND (
        current.statistics_fresh_until > CURRENT_TIMESTAMP
        OR (
          current.statistics_retrieved_at >= CURRENT_TIMESTAMP - interval '72 hours'
          AND latest_attempt.status IN (
            'provider_failure', 'rate_limited', 'timeout', 'schema_failure', 'deferred'
          )
          AND latest_attempt.started_at >= current.statistics_fresh_until
        )
      )
    THEN jsonb_strip_nulls(jsonb_build_object(
      'snapshot_id', current.statistics_snapshot_id::text,
      'competition_name', current.competition_name,
      'season_label', current.season_label,
      'season_state', current.season_state,
      'scope', current.aggregation_scope,
      'appearances', current.appearances,
      'starts', current.starts,
      'minutes_played', current.minutes_played,
      'minutes_per_appearance', current.minutes_per_appearance,
      'goals', current.goals,
      'expected_goals', current.expected_goals,
      'assists', current.assists,
      'expected_assists', current.expected_assists,
      'average_rating', current.average_rating,
      'yellow_cards', current.yellow_cards,
      'red_cards', current.red_cards,
      'goalkeeper_clean_sheets', current.goalkeeper_clean_sheets,
      'goalkeeper_saves', current.goalkeeper_saves,
      'retrieved_at', current.statistics_retrieved_at,
      'fresh_until', current.statistics_fresh_until,
      'stale', current.statistics_fresh_until <= CURRENT_TIMESTAMP
    )) ELSE NULL END
  )), '{}'::jsonb) ELSE NULL END AS enrichment
FROM latest_revisions r
JOIN transfer_reports tr ON tr.id = r.transfer_report_id
JOIN transfer_report_sources trs ON trs.transfer_report_id = tr.id AND trs.is_preferred
JOIN raw_posts p ON p.id = trs.raw_post_id
JOIN source_accounts s ON s.id = p.source_account_id
LEFT JOIN digest_items di ON di.transfer_report_revision_id = r.id
LEFT JOIN current_player_enrichment current
  ON current.transfer_report_id = tr.id
LEFT JOIN LATERAL (
  SELECT attempt.status, attempt.started_at
  FROM player_enrichment_attempts attempt
  WHERE attempt.transfer_report_id = tr.id
  ORDER BY attempt.started_at DESC, attempt.id DESC
  LIMIT 1
) latest_attempt ON true
WHERE di.id IS NULL
  AND r.created_at >= $1::timestamptz - interval '6 hours'
  AND r.created_at <= statement_timestamp()
  AND (r.snapshot->>'probability_status' IS DISTINCT FROM 'active_scored'
    OR $3::text = 'active')
  AND NOT EXISTS (SELECT 1 FROM pending_candidates)
),
candidates AS (
  SELECT * FROM pending_candidates
  UNION ALL
  SELECT * FROM fresh_candidates
),
limited_candidates AS (
  SELECT * FROM candidates
  ORDER BY priority_rank ASC, posted_at DESC
  LIMIT 100
),
sent_history AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object('snapshot', sent_revision.snapshot, 'sent_at', sent_delivery.sent_at)), '[]'::jsonb) AS payload
  FROM digest_items sent_item
  JOIN digest_deliveries sent_delivery ON sent_delivery.id = sent_item.digest_delivery_id
  JOIN transfer_report_revisions sent_revision ON sent_revision.id = sent_item.transfer_report_revision_id
  WHERE sent_delivery.status = 'sent'
    AND sent_delivery.sent_at >= CURRENT_TIMESTAMP - interval '7 days'
)
SELECT 'sent_history'::text AS row_type, payload FROM sent_history
UNION ALL
SELECT 'candidate'::text AS row_type, to_jsonb(limited_candidates) AS payload FROM limited_candidates;`.trim();
}

function reserveDigestSql() {
  return `
WITH input AS (SELECT $1::jsonb AS payload),
delivery AS (
  INSERT INTO digest_deliveries (
    idempotency_key, channel_key, window_started_at, window_ended_at,
    status, attempt_count, request_payload, first_attempted_at, last_attempted_at
  )
  SELECT payload->>'idempotency_key', 'transfers', (payload->>'window_started_at')::timestamptz, (payload->>'window_ended_at')::timestamptz,
    'sending', 1, payload->'discord_payload', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
  FROM input
  ON CONFLICT (idempotency_key) DO UPDATE
  SET status = 'sending', attempt_count = digest_deliveries.attempt_count + 1,
      first_attempted_at = COALESCE(digest_deliveries.first_attempted_at, CURRENT_TIMESTAMP),
      last_attempted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
  WHERE digest_deliveries.status = 'pending'
  RETURNING id, status, request_payload
),
claimed AS (
  INSERT INTO digest_items (digest_delivery_id, transfer_report_revision_id, position)
  SELECT (SELECT id FROM delivery), revision_id::bigint, position::smallint
  FROM input, jsonb_array_elements_text(input.payload->'revision_ids') WITH ORDINALITY AS selected(revision_id, position)
  WHERE (SELECT status FROM delivery) = 'sending'
  ON CONFLICT (transfer_report_revision_id) DO NOTHING
  RETURNING id
), selected AS (
  SELECT id::text AS digest_delivery_id, status, request_payload
  FROM delivery
  WHERE EXISTS (SELECT 1 FROM claimed)
     OR EXISTS (SELECT 1 FROM digest_items WHERE digest_delivery_id = delivery.id)
), result AS (
  SELECT digest_delivery_id, status, request_payload FROM selected
  UNION ALL
  SELECT NULL::text AS digest_delivery_id, 'not_reserved'::text AS status, NULL::jsonb AS request_payload
  FROM input
  WHERE NOT EXISTS (SELECT 1 FROM selected)
)
SELECT result.*, input.payload->>'workflow_run_id' AS workflow_run_id
FROM result CROSS JOIN input;`.trim();
}

function finalizeDeliverySql() {
  return `
UPDATE digest_deliveries
SET status = CASE
      WHEN $2::integer BETWEEN 200 AND 299 THEN 'sent'
      WHEN $2::integer = 0 THEN 'unknown'
      ELSE 'failed'
    END,
    discord_message_id = CASE WHEN $2::integer BETWEEN 200 AND 299 THEN $3 ELSE NULL END,
    response_payload = $4::jsonb,
    sent_at = CASE WHEN $2::integer BETWEEN 200 AND 299 THEN CURRENT_TIMESTAMP ELSE NULL END
WHERE id = $1::bigint
RETURNING id::text AS digest_delivery_id, status, discord_message_id;`.trim();
}

function completeRunWithoutDeliverySql() {
  return `
UPDATE workflow_runs
SET status = 'succeeded', finished_at = CURRENT_TIMESTAMP
WHERE id = $1::bigint
RETURNING id::text AS workflow_run_id, status;`.trim();
}

function runRegistrationSql() {
  return `
WITH next_attempt AS (
  SELECT COALESCE(max(attempt_number), 0) + 1 AS attempt_number
  FROM workflow_runs WHERE workflow_name = 'football-transfer-monitor' AND logical_run_key = $2
)
INSERT INTO workflow_runs (workflow_name, external_execution_id, logical_run_key, attempt_number, status, metadata)
VALUES ('football-transfer-monitor', $1, $2, (SELECT attempt_number FROM next_attempt), 'running', $3::jsonb)
ON CONFLICT (workflow_name, external_execution_id) DO UPDATE
SET metadata = EXCLUDED.metadata
RETURNING id::text AS workflow_run_id, external_execution_id, logical_run_key;`.trim();
}

function runtimeHelpers() {
  return `
${entityAliasHelpers()}
const normalize = normalizeAlias;
const unicodeKey = (value) => String(value ?? '').normalize('NFKC').toLocaleLowerCase('und').replace(/[\\p{P}\\p{Z}]+/gu, ' ').trim().replace(/\\s+/gu, ' ');
const namedKey = (value) => {
  const normalized = unicodeKey(value);
  return normalized && !/^(not reported|unknown|n a)$/u.test(normalized) ? normalized : null;
};
const key = (report) => [report.player_name, report.current_club_name || 'unknown', report.destination_club_name || 'unknown'].map((value) => normalize(value).replace(/\\s/g, '-')).join('|');
const precedence = { contract_renewal: 6, rejected_failed: 5, loan: 4, official_confirmed: 3, advanced_negotiations: 2, rumor: 1 };
const compareSource = (left, right) => (left.source.priority_rank - right.source.priority_rank) || (right.source.reliability_score - left.source.reliability_score) || String(left.posted_at).localeCompare(String(right.posted_at));
const moveEffectivePattern = /^\\d{4}-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\\d|3[01]))?$/;
const effectiveMoveTimestamp = (value) => {
  if (typeof value !== 'string' || !moveEffectivePattern.test(value)) return null;
  const timestamp = Date.parse(value.length === 7 ? value + '-01T00:00:00Z' : value + 'T00:00:00Z');
  return Number.isFinite(timestamp) ? timestamp : null;
};
const connectedTransferSiblingGroup = (reports) => {
  if (reports.length < 2) return false;
  const hasLoan = reports.some((report) => report.move_type === 'loan' || report.classification === 'loan');
  const hasPermanent = reports.some((report) => {
    if (report.move_type === 'loan' || report.classification === 'loan') return false;
    const effective = effectiveMoveTimestamp(report.move_effective_on);
    const posted = Date.parse(String(report.posted_at ?? ''));
    return report.classification === 'official_confirmed' || (effective !== null && Number.isFinite(posted) && effective > posted);
  });
  return hasLoan && hasPermanent;
};
const propagateConnectedDigestWorthiness = (reports) => {
  const normalized = reports.map((report) => canonicalizeReport(report));
  const groups = new Map();
  normalized.forEach((report, index) => {
    const rawPostId = String(report.raw_post_id ?? '');
    if (!rawPostId) return;
    const player = unicodeKey(report.player_name);
    const sourceClub = namedKey(report.current_club_name || report.former_club_name) ?? '';
    const groupKey = rawPostId + '|' + player + '|' + sourceClub;
    const indexes = groups.get(groupKey) ?? [];
    indexes.push(index);
    groups.set(groupKey, indexes);
  });
  for (const indexes of groups.values()) {
    const group = indexes.map((index) => normalized[index]);
    if (!connectedTransferSiblingGroup(group) || !group.some((report) => report.is_digest_worthy === true)) continue;
    for (const index of indexes) normalized[index] = { ...normalized[index], is_digest_worthy: true };
  }
  return normalized;
};
const sha256 = (value) => {
  const input = unescape(encodeURIComponent(JSON.stringify(value)));
  const bytes = Array.from(input, (character) => character.charCodeAt(0));
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let index = 7; index >= 0; index -= 1) bytes.push(Math.floor(bitLength / 2 ** (index * 8)) & 0xff);
  const constants = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const rotateRight = (number, amount) => (number >>> amount) | (number << (32 - amount));
  for (let offset = 0; offset < bytes.length; offset += 64) {
    const words = new Array(64);
    for (let index = 0; index < 16; index += 1) words[index] = (bytes[offset + index * 4] << 24) | (bytes[offset + index * 4 + 1] << 16) | (bytes[offset + index * 4 + 2] << 8) | bytes[offset + index * 4 + 3];
    for (let index = 16; index < 64; index += 1) {
      const small0 = rotateRight(words[index - 15], 7) ^ rotateRight(words[index - 15], 18) ^ (words[index - 15] >>> 3);
      const small1 = rotateRight(words[index - 2], 17) ^ rotateRight(words[index - 2], 19) ^ (words[index - 2] >>> 10);
      words[index] = (words[index - 16] + small0 + words[index - 7] + small1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const large1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temporary1 = (h + large1 + choice + constants[index] + words[index]) | 0;
      const large0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temporary2 = (large0 + majority) | 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + temporary1) | 0, c, b, a, (temporary1 + temporary2) | 0];
    }
    hash[0] = (hash[0] + a) | 0; hash[1] = (hash[1] + b) | 0; hash[2] = (hash[2] + c) | 0; hash[3] = (hash[3] + d) | 0;
    hash[4] = (hash[4] + e) | 0; hash[5] = (hash[5] + f) | 0; hash[6] = (hash[6] + g) | 0; hash[7] = (hash[7] + h) | 0;
  }
  return hash.map((number) => (number >>> 0).toString(16).padStart(8, '0')).join('');
};`;
}

function entityAliasHelpers() {
  if (!entityAliases) throw new Error('Entity aliases have not been loaded');
  return `
const entityAliases = ${JSON.stringify(entityAliases)};
const normalizeAlias = (value) => String(value ?? '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\\s+/g, ' ');
const canonicalEntity = (value, aliases) => typeof value === 'string' ? aliases[normalizeAlias(value)] ?? value.trim() : value;
const canonicalizeReport = (report) => ({
  ...report,
  player_name: canonicalEntity(report.player_name, entityAliases.players),
  current_club_name: canonicalEntity(report.current_club_name, entityAliases.clubs),
  former_club_name: canonicalEntity(report.former_club_name, entityAliases.clubs),
  destination_club_name: canonicalEntity(report.destination_club_name, entityAliases.clubs),
});`;
}

function twscrapeParserCode() {
  return `
const request = $('Build twscrape collect request').first().json;
const sources = new Map((request.sources ?? []).map((source) => [String(source.source_id), source]));
const response = $input.first()?.json?.body ?? $input.first()?.json ?? {};
const posts = Array.isArray(response?.posts) ? response.posts : [];
const errors = Array.isArray(response?.errors) ? response.errors : [];
const sourceIds = [...sources.keys()];
const failedSourceIds = new Set(errors.map((error) => String(error?.source_id ?? '')).filter(Boolean));
if (!posts.length && sourceIds.length && sourceIds.every((sourceId) => failedSourceIds.has(sourceId))) {
  const codes = [...new Set(errors.map((error) => String(error?.code ?? '')).filter(Boolean))].sort();
  throw new Error('twscrape collection failed for ' + sourceIds.length + ' source(s)' + (codes.length ? ': ' + codes.join(', ') : ''));
}
const context = $('Create run context').isExecuted ? $('Create run context').first().json : $('Create sample run context').first().json;
const collectionCutoffAt = Date.parse(context.collection_cutoff_at);
const collectionStartedAt = Date.parse(context.collection_started_at);
const seen = new Set();
const normalized = posts.flatMap((post) => {
  const source = sources.get(String(post?.source_id ?? ''));
  const externalPostId = String(post?.external_post_id ?? '');
  const xUserId = String(post?.x_user_id ?? '');
  const content = typeof post?.content === 'string' ? post.content.trim() : '';
  const date = new Date(post?.posted_at);
  if (!source || xUserId !== String(source.external_account_id) || !/^\\d+$/.test(externalPostId) || !content || seen.has(externalPostId) || /^RT\\s+@/i.test(content) || Number.isNaN(date.valueOf()) || date.valueOf() < collectionCutoffAt || date.valueOf() > collectionStartedAt) return [];
  seen.add(externalPostId);
  const postUrl = typeof post?.post_url === 'string' && post.post_url.startsWith('https://')
    ? post.post_url
    : 'https://x.com/' + source.username + '/status/' + externalPostId;
  const rawPayload = post?.raw_payload && typeof post.raw_payload === 'object' ? post.raw_payload : {};
  return [{ json: {
    params: [String(source.external_account_id), externalPostId, postUrl, content, date.toISOString(), JSON.stringify(rawPayload), source.username, source.display_name, source.priority_rank, source.reliability_score, source.is_official],
  } }];
});
return normalized.length ? normalized : [{ json: { workflow_outcome: 'no_posts' } }];`;
}

function processedPostCacheLookupCode() {
  return `
const input = $input.all();
const mode = String($env.UPSTASH_REDIS_MODE ?? 'off').trim().toLowerCase();
const restUrl = String($env.UPSTASH_REDIS_REST_URL ?? '').trim().replace(/\\/+$/, '');
const token = String($env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
const ttlText = String($env.UPSTASH_REDIS_POST_TTL_SECONDS ?? '86400').trim();
const ttl = /^\\d+$/.test(ttlText) ? Number(ttlText) : NaN;
// Test-only local mock boundary; real Upstash REST URLs must use HTTPS.
const allowLocalHttpTestEndpoint = String($env.NODE_ENV ?? '').trim().toLowerCase() === 'test';
let validUrl = false;
try {
  const parsed = new URL(restUrl);
  validUrl = (parsed.protocol === 'https:' || (allowLocalHttpTestEndpoint && parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname)))
    && Boolean(parsed.hostname)
    && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
} catch {}
const active = mode === 'active' && validUrl && token
  && Number.isSafeInteger(ttl) && ttl >= 1 && ttl <= 31536000;
const bypass = (post) => ({ json: { redis_lookup: false, posts: [post] } });
if (!active) return input.map((item) => bypass(item.json));
const groups = new Map();
const invalid = [];
for (const item of input) {
  const post = item.json ?? {};
  const externalPostId = String(post.params?.[1] ?? '');
  if (!/^\\d+$/.test(externalPostId)) {
    invalid.push(bypass(post));
    continue;
  }
  const group = groups.get(externalPostId) ?? { id: externalPostId, posts: [] };
  group.posts.push(post);
  groups.set(externalPostId, group);
}
const uniqueGroups = [...groups.values()];
const batches = [];
for (let start = 0; start < uniqueGroups.length; start += 100) {
  const batch = uniqueGroups.slice(start, start + 100);
  batches.push({ json: {
    redis_lookup: true,
    rest_url: restUrl,
    commands: batch.map(({ id }) => ['GET', 'ftm:v1:processed-post:x:' + id]),
    groups: batch,
  } });
}
return [...invalid, ...batches];`;
}

function processedPostCacheFilterCode() {
  return `
const prepared = $('Prepare processed-post Redis lookup').all().filter((item) => item.json?.redis_lookup === true);
const responses = $input.all();
const validStates = new Set(['ignored', 'merged']);
const emit = (groups, diagnostic = false) => (Array.isArray(groups) ? groups : []).flatMap((group) => (
  Array.isArray(group?.posts) ? group.posts.map((post) => ({ json: diagnostic ? { ...post, redis_cache_diagnostic: 'fail_open' } : post })) : []
));
if (responses.length !== prepared.length) return prepared.flatMap((item) => emit(item.json?.groups, true));
const output = [];
for (let index = 0; index < prepared.length; index += 1) {
  const batch = prepared[index].json ?? {};
  const groups = Array.isArray(batch.groups) ? batch.groups : [];
  const commands = Array.isArray(batch.commands) ? batch.commands : [];
  const response = responses[index]?.json ?? {};
  let results = null;
  const statusCode = Number(response.statusCode ?? response.status);
  if (groups.length === commands.length && response && !response.error
    && Number.isInteger(statusCode) && statusCode >= 200 && statusCode <= 299) {
    let body = response.body ?? response;
    try { if (typeof body === 'string') body = JSON.parse(body); } catch { body = null; }
    if (Array.isArray(body) && body.length === commands.length) {
      const parsed = body.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || 'error' in entry) return undefined;
        if (entry.result === null) return null;
        const state = typeof entry.result === 'string' ? entry.result.trim().toLowerCase() : '';
        return validStates.has(state) ? state : undefined;
      });
      if (parsed.every((result) => result !== undefined)) results = parsed;
    }
  }
  if (!results) {
    output.push(...emit(groups, true));
    continue;
  }
  for (let resultIndex = 0; resultIndex < results.length; resultIndex += 1) {
    if (results[resultIndex] === null) output.push(...emit([groups[resultIndex]]));
  }
}
return output.length ? output : [{ json: { workflow_outcome: 'all_posts_processed' } }];`;
}

function processedPostCacheBypassCode() {
  return `
return $input.all().flatMap((item) => Array.isArray(item.json?.posts)
  ? item.json.posts.map((post) => ({ json: post }))
  : []);`;
}

function processedPostCacheSetPrepareCode(state) {
  const sourceValues = state === 'ignored'
    ? 'const values = [row.external_post_id];'
    : `let values = row.processed_post_external_ids;
  if (typeof values === 'string') {
    try { values = JSON.parse(values); } catch { values = []; }
  }
  if (!Array.isArray(values)) values = [];`;
  return `
const mode = String($env.UPSTASH_REDIS_MODE ?? 'off').trim().toLowerCase();
const restUrl = String($env.UPSTASH_REDIS_REST_URL ?? '').trim().replace(/\\/+$/, '');
const token = String($env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
const ttlText = String($env.UPSTASH_REDIS_POST_TTL_SECONDS ?? '86400').trim();
const ttl = /^\\d+$/.test(ttlText) ? Number(ttlText) : NaN;
// Test-only local mock boundary; real Upstash REST URLs must use HTTPS.
const allowLocalHttpTestEndpoint = String($env.NODE_ENV ?? '').trim().toLowerCase() === 'test';
let validUrl = false;
try {
  const parsed = new URL(restUrl);
  validUrl = (parsed.protocol === 'https:' || (allowLocalHttpTestEndpoint && parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname)))
    && Boolean(parsed.hostname)
    && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
} catch {}
const active = mode === 'active' && validUrl && token
  && Number.isSafeInteger(ttl) && ttl >= 1 && ttl <= 31536000;
const ids = [];
const seen = new Set();
const add = (value) => {
  const id = String(value ?? '').trim();
  if (!/^\\d+$/.test(id) || seen.has(id)) return;
  seen.add(id);
  ids.push(id);
};
for (const item of $input.all()) {
  const row = item.json ?? {};
  ${sourceValues}
  values.forEach(add);
}
if (!active || !ids.length) return [{ json: { redis_write: false, rest_url: restUrl, commands: [], ttl: ttlText } }];
const output = [];
for (let start = 0; start < ids.length; start += 100) {
  output.push({ json: {
    redis_write: true,
    rest_url: restUrl,
    commands: ids.slice(start, start + 100).map((id) => ['SET', 'ftm:v1:processed-post:x:' + id, ${JSON.stringify(state)}, 'EX', String(ttl)]),
  } });
}
return output;`;
}

function processedPostCacheSetHttpParameters() {
  return {
    method: 'POST', url: '={{ $json.rest_url + "/pipeline" }}', sendHeaders: true,
    headerParameters: { parameters: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Authorization', value: '={{ "Bearer " + $env.UPSTASH_REDIS_REST_TOKEN }}' },
    ] },
    sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.commands) }}',
  };
}

function processedPostCacheResumeCode() {
  return `
return $('Persist merged reports and revisions').all().map((item) => ({ json: { ...item.json, workflow_outcome: 'merged_report' } }));`;
}

function extractionParseCode({ forMonitor = false, retryK2 = false, requestsNode = 'Build extraction request' } = {}) {
  return `
${entityAliasHelpers()}
${normalizeExtractionDates.toString()}
const requests = $('${requestsNode}').all();
const required = ${JSON.stringify(['player_name', 'player_identity_hint', 'current_club_name', 'former_club_name', 'destination_club_name', 'move_effective_on', 'classification', 'move_type', 'fee_amount', 'fee_currency', 'add_ons_amount', 'add_ons_currency', 'release_clause_amount', 'release_clause_currency', 'contract_length_months', 'contract_expires_on', 'loan_ends_on', 'has_option_to_buy', 'has_obligation_to_buy', 'sell_on_percentage', 'medical_status', 'agreement_status', 'is_huge_rumor', 'is_digest_worthy', 'stage_signal', 'claim_stance', 'wording_strength', 'club_agreement_state', 'personal_terms_state', 'completion_claim', 'attribution_kind', 'named_originator', 'extraction_confidence'])};
const classes = ${JSON.stringify(['official_confirmed', 'advanced_negotiations', 'rumor', 'rejected_failed', 'contract_renewal', 'loan'])};
const stages = ${JSON.stringify(STAGE_SIGNALS)};
const stances = ${JSON.stringify(CLAIM_STANCES)};
const strengths = ${JSON.stringify(WORDING_STRENGTHS)};
const clubAgreementStates = ${JSON.stringify(CLUB_AGREEMENT_STATES)};
const personalTermsStates = ${JSON.stringify(PERSONAL_TERMS_STATES)};
const completionClaims = ${JSON.stringify(COMPLETION_CLAIMS)};
const attributionKinds = ${JSON.stringify(ATTRIBUTION_KINDS)};
const moveTypes = ${JSON.stringify(['permanent', 'loan', 'unknown'])};
const medicalStates = ${JSON.stringify(['not_reported', 'scheduled', 'passed', 'failed', 'pending', 'unknown'])};
const agreementStates = ${JSON.stringify(AGREEMENT_STATES)};
const nullableString = (value) => value === null || typeof value === 'string';
const nullableNumber = (value) => value === null || (Number.isFinite(value) && value >= 0);
const nullableCurrency = (value) => value === null || (typeof value === 'string' && /^[A-Z]{3}$/.test(value));
const nullableDate = (value) => value === null || (typeof value === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(value));
const nullableMonthOrDate = (value) => value === null || (typeof value === 'string' && /^\\d{4}-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\\d|3[01]))?$/.test(value));
const nullableBoolean = (value) => value === null || typeof value === 'boolean';
${forMonitor ? `const responses = $input.all();
if (responses.length !== requests.length) throw new Error('Extraction response count does not match request count');
const outcomes = responses` : 'return $input.all()'}.flatMap((item, index) => {
  ${forMonitor ? '// Loop Over Items appends responses in order and links each one to its batch-local index.\n  ' : ''}const requestIndex = ${forMonitor ? 'item.pairedItem?.sourceOverwrite ? index : (item.pairedItem?.item ?? index)' : 'item.pairedItem?.item ?? index'};
  const request = requests[requestIndex]?.json;
  if (!request?.raw_post_id) throw new Error('Missing extraction request metadata for response item ' + index);
  const response = item.json.body ?? item.json;
  const content = response?.choices?.[0]?.message?.content;
${retryK2 ? `  const statusCode = item.json.statusCode ?? 200;
  const k2Response = statusCode >= 200 && statusCode < 300
    && response?.model === 'IFM/K2-Horizon-375B-A23B';
` : ''}  const fence = String.fromCharCode(96, 96, 96);
  const text = typeof content === 'string' ? content.replace(new RegExp('^' + fence + '(json)?\\s*', 'i'), '').replace(new RegExp('\\s*' + fence + '\\s*$'), '') : content;
  let parsed;
  try { parsed = typeof text === 'string' ? JSON.parse(text) : text; } catch { parsed = null; }
  parsed = normalizeExtractionDates(parsed);
  const nullableClub = (value) => typeof value === 'string' && /^(not[ _-]?reported|unknown|n\\/?a)$/i.test(value.trim()) ? null : value;
  if (parsed && Array.isArray(parsed.reports)) parsed.reports = parsed.reports.map((report) => report && typeof report === 'object' && !Array.isArray(report) ? canonicalizeReport({ ...report, current_club_name: nullableClub(report.current_club_name), former_club_name: nullableClub(report.former_club_name), destination_club_name: nullableClub(report.destination_club_name) }) : report);
  const valid = parsed && Object.keys(parsed).length === 2 && 'transfer_related' in parsed && 'reports' in parsed && typeof parsed.transfer_related === 'boolean' && Array.isArray(parsed.reports) && (parsed.transfer_related || parsed.reports.length === 0) && parsed.reports.every((report) => report && typeof report === 'object' && !Array.isArray(report) && Object.keys(report).length === required.length && required.every((field) => field in report) && typeof report.player_name === 'string' && report.player_name.trim().length > 0 && ['player_identity_hint', 'current_club_name', 'former_club_name', 'destination_club_name'].every((field) => nullableString(report[field])) && nullableMonthOrDate(report.move_effective_on) && classes.includes(report.classification) && moveTypes.includes(report.move_type) && ['fee_amount', 'add_ons_amount', 'release_clause_amount', 'sell_on_percentage'].every((field) => nullableNumber(report[field])) && (report.sell_on_percentage === null || report.sell_on_percentage <= 100) && ['fee_currency', 'add_ons_currency', 'release_clause_currency'].every((field) => nullableCurrency(report[field])) && (report.contract_length_months === null || (Number.isInteger(report.contract_length_months) && report.contract_length_months > 0)) && nullableMonthOrDate(report.contract_expires_on) && nullableDate(report.loan_ends_on) && ['has_option_to_buy', 'has_obligation_to_buy'].every((field) => nullableBoolean(report[field])) && medicalStates.includes(report.medical_status) && agreementStates.includes(report.agreement_status) && typeof report.is_huge_rumor === 'boolean' && typeof report.is_digest_worthy === 'boolean' && stages.includes(report.stage_signal) && stances.includes(report.claim_stance) && strengths.includes(report.wording_strength) && clubAgreementStates.includes(report.club_agreement_state) && personalTermsStates.includes(report.personal_terms_state) && completionClaims.includes(report.completion_claim) && attributionKinds.includes(report.attribution_kind) && (report.named_originator === null || (typeof report.named_originator === 'string' && report.named_originator.trim().length > 0)) && Number.isFinite(report.extraction_confidence) && report.extraction_confidence >= 0 && report.extraction_confidence <= 1);
  if (!valid${retryK2 ? " || (k2Response && response?.choices?.[0]?.finish_reason === 'length')" : ''}) {
${forMonitor ? `    const error = item.json.error ?? response?.error;
    const status = Number(error?.statusCode ?? error?.httpCode ?? item.json.statusCode);
    const code = String(error?.code ?? '');
    let errorClass = 'ValidationError';
    let message = 'Malformed or schema-invalid LLM response';
    if (Number.isInteger(status) && status >= 400 && status <= 599) {
      errorClass = 'HttpError';
      message = 'LLM request returned HTTP ' + status;
    } else if (/^E[A-Z0-9_]{1,31}$/.test(code)) {
      errorClass = 'TransportError';
      message = 'LLM transport failure (' + code + ')';
    } else if (error) {
      errorClass = 'RequestError';
      message = 'LLM request failed';
    }
    return [{ json: { valid: false, params: [request.raw_post_id, 'llm-extract-' + request.external_post_id, message, JSON.stringify({ response }), 'x:' + request.external_post_id, 1000, request.workflow_run_id, errorClass]${retryK2 ? `,
      ...(k2Response ? { retry_request: { ...request, body: { ...request.body, model: 'local/qwen4-35b-a3b' } } } : {}),
    ` : ''} } }];` : `    return [{ json: { valid: false, params: [request.raw_post_id, 'llm-schema-' + request.external_post_id, 'Malformed or schema-invalid LLM response', JSON.stringify({ response }), 'x:' + request.external_post_id, 1000, request.workflow_run_id] } }];`}
  }
  if (!parsed.transfer_related) return [{ json: { valid: true, ignored: true, raw_post_id: request.raw_post_id, params: [request.raw_post_id] } }];
${forMonitor ? sourceProvenance.toString() + '\n' : ''}  const post = request.body?.messages?.find((message) => message.role === 'user')?.content ?? '';
  const clubKey = (value) => value.normalize('NFKD').replace(/\\p{M}/gu, '').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();
  const evidenceText = post.replace(/https?:\\/\\/\\S+/gi, ' ');
  const clubEvidence = ' ' + clubKey(evidenceText) + ' ';
  const qwen4Response = ['qwen4-35b-a3b', 'local/qwen4-35b-a3b'].includes(response?.model);
  const clubMentioned = (name) => {
    if (!name) return false;
    const key = clubKey(name);
    return Boolean(key && clubEvidence.includes(' ' + key + ' '))
      || Object.entries(entityAliases.clubs).some(([alias, canonical]) => canonical === name && clubEvidence.includes(' ' + alias + ' '));
  };
  const exercisedOption = /\\bconfirm(?:s|ed)? (?:that )?(?:they |it )?(?:activate[ds]?|exercise[ds]?) (?:the |an )?option to extend\\b/i.test(post);
  const singleContractReport = parsed.reports.length === 1
    && (exercisedOption || /\\b(?:new contract|contract (?:renewal|extension)|(?:renew|extend)(?:s|ed|ing)? (?:his |the )?contract)\\b/i.test(post));
  const stageBeforeSigning = (report) => {
    if (!qwen4Response || parsed.reports.length !== 1 || report.move_type !== 'permanent'
        || report.classification !== 'official_confirmed' || report.completion_claim !== 'reporter_done'
        || report.claim_stance !== 'supports') return null;
    // These English cues apply to one player with explicit pre-signing evidence.
    const mixedClaim = /\\b(?:quoted post|never|denies|denied|no longer|did not|have not|has not)\\b/i;
    const completionWords = /\\b(?:official(?:ly)?|announce(?:s|d|ment)?|signed|put pen to paper|joins|joined|done deal)\\b/i;
    const dealCompleted = /\\b(?:(?:deal|all|everything) (?:is |was )?(?:done|complete[ds]?|finali[sz]ed)|completed (?:the |his )?(?:move|transfer|signing))\\b/i;
    if (mixedClaim.test(evidenceText) || completionWords.test(evidenceText) || dealCompleted.test(evidenceText)) return null;
    const player = clubKey(report.player_name);
    if (!player) return null;
    for (const sentence of evidenceText.match(/[^.!?\\n]+[.!?]?/g) ?? []) {
      if (sentence.endsWith('?')) continue;
      const wording = clubKey(sentence);
      if (!(' ' + wording + ' ').includes(' ' + player + ' ')) continue;
      if (/\\b(?:agreed(?: (?:a|the))?(?: deal| terms)?|(?:seal(?:s|ed)?|reach(?:es|ed)?) (?:an?|the) agreement) to sign\\b/.test(wording)) return 'agreed';
      if (/\\b(?:arrived|landed)\\b.{0,80}\\bto sign\\b/.test(wording)) return 'advanced';
    }
    return null;
  };
  const evidenceFields = ${JSON.stringify(['stage_signal', 'claim_stance', 'wording_strength', 'club_agreement_state', 'personal_terms_state', 'completion_claim', 'attribution_kind', 'named_originator', 'extraction_confidence'])};
  return parsed.reports.map((extracted, reportIndex) => {
    for (const field of ['current_club_name', 'former_club_name', 'destination_club_name']) {
      if (!clubMentioned(extracted[field])) extracted[field] = null;
    }
    const { current_club_name: currentClub, destination_club_name: destinationClub } = extracted;
    if (parsed.reports.length === 1 && extracted.move_type === 'permanent' && extracted.claim_stance === 'supports'
        && extracted.classification !== 'contract_renewal' && currentClub && destinationClub && currentClub !== destinationClub) {
      const player = clubKey(extracted.player_name);
      const surname = player.split(' ').at(-1);
      const sellers = new Set();
      // shortcut: handles explicit sale sentences for a single report, expand only with source examples.
      for (const sentence of evidenceText.match(/[^.!?\\n]+[.!?]?/g) ?? []) {
        if (sentence.endsWith('?')) continue;
        const sale = clubKey(sentence).match(/^(.+?) (?:is|are) (?:prepared|ready|willing) to sell (.+)$/);
        if (!sale) continue;
        const [, seller, object] = sale;
        const [soldPlayer] = object.split(' for ', 1);
        const namesPlayer = soldPlayer === player
          || (soldPlayer === surname && clubEvidence.includes(' ' + player + ' '));
        if (namesPlayer) sellers.add(clubKey(canonicalEntity(seller, entityAliases.clubs)));
      }
      if (sellers.size === 1 && sellers.has(clubKey(destinationClub))) {
        extracted.current_club_name = destinationClub;
        extracted.destination_club_name = currentClub;
      }
    }
    const club = normalizeAlias(extracted.current_club_name);
    const sameClubContract = singleContractReport && club && club === normalizeAlias(extracted.destination_club_name)
      && extracted.move_type !== 'loan' && !['loan', 'rejected_failed'].includes(extracted.classification);
    const confirmedExtension = sameClubContract && exercisedOption
      ? { agreement_status: 'reached', claim_stance: 'supports',
          stage_signal: extracted.completion_claim === 'official_announcement' ? 'official_wording' : 'done',
          completion_claim: extracted.completion_claim === 'official_announcement' ? 'official_announcement' : 'reporter_done' }
      : {};
    const preSigningStage = stageBeforeSigning(extracted);
    const report = extracted.classification === 'contract_renewal' || sameClubContract
      ? { ...extracted, classification: 'contract_renewal', move_type: 'unknown', club_agreement_state: 'not_applicable', ...confirmedExtension }
      : preSigningStage ? { ...extracted, classification: 'advanced_negotiations', stage_signal: preSigningStage, completion_claim: 'none' }
      : extracted;
    return { json: { valid: true, ignored: false, report: {
      ...report,
      raw_post_id: request.raw_post_id,
${forMonitor ? '      external_post_id: request.external_post_id,\n      provenance: { ...sourceProvenance(report, request.source, post, parsed.reports.length, requests), move_type: report.move_type },\n' : ''}      post_url: request.post_url,
      posted_at: request.posted_at,
      source: request.source,
      report_ordinal: reportIndex + 1,
      extraction_schema_version: 'llm-evidence-v1',
      normalized_evidence: Object.fromEntries(evidenceFields.map((field) => [field, report[field]])),
      evaluated_at: request.evaluated_at,
      probability_mode: request.probability_mode,
    } } };
  });
});${forMonitor ? `
const allFailed = outcomes.length === requests.length && outcomes.every((item) => !item.json.valid);
for (const item of outcomes) {
  if (!item.json.valid) item.json.params.push(allFailed);
}
return outcomes;` : ''}`;
}

function mergeCode() {
  return `
${runtimeHelpers()}
const groups = new Map();
const extractedReports = propagateConnectedDigestWorthiness($input.all().map((item) => item.json.report).filter(Boolean));
for (const report of extractedReports) {
  if (!report) continue;
  const groupKey = key(report);
  groups.set(groupKey, [...(groups.get(groupKey) ?? []), report]);
}
const outputs = [];
const evidenceFields = new Set(${JSON.stringify(['stage_signal', 'claim_stance', 'wording_strength', 'club_agreement_state', 'personal_terms_state', 'completion_claim', 'attribution_kind', 'named_originator', 'extraction_confidence'])});
for (const reports of groups.values()) {
  reports.sort(compareSource);
  const best = reports[0];
  const merged = { ...best };
  const conflicts = {};
  for (const field of Object.keys(best)) {
    if (['raw_post_id', 'external_post_id', 'post_url', 'posted_at', 'source', 'provenance'].includes(field)) continue;
    const values = reports.map((report) => report[field]).filter((value) => value !== null && value !== undefined && value !== '');
    if (values.length && !evidenceFields.has(field)) merged[field] = values[0];
    const conflictValues = evidenceFields.has(field) ? reports.map((report) => report[field] ?? null) : values;
    if (new Set(conflictValues.map((value) => JSON.stringify(value))).size > 1) conflicts[field] = conflictValues;
  }
  merged.classification = reports.map((report) => report.classification).sort((a, b) => precedence[b] - precedence[a])[0];
  if (merged.classification === 'contract_renewal') {
    merged.move_type = 'unknown';
    merged.club_agreement_state = 'not_applicable';
  }
  merged.dedupe_key = key(merged);
  merged.first_reported_at = reports.map((report) => report.posted_at).sort()[0];
  merged.last_reported_at = reports.map((report) => report.posted_at).sort().at(-1);
  const snapshot = Object.fromEntries(${JSON.stringify(['player_name', 'player_identity_hint', 'current_club_name', 'former_club_name', 'destination_club_name', 'move_effective_on', 'classification', 'move_type', 'fee_amount', 'fee_currency', 'add_ons_amount', 'add_ons_currency', 'release_clause_amount', 'release_clause_currency', 'contract_length_months', 'contract_expires_on', 'loan_ends_on', 'has_option_to_buy', 'has_obligation_to_buy', 'sell_on_percentage', 'medical_status', 'agreement_status', 'is_huge_rumor', 'is_digest_worthy', 'stage_signal', 'claim_stance', 'wording_strength', 'club_agreement_state', 'personal_terms_state', 'completion_claim', 'attribution_kind', 'named_originator', 'extraction_confidence'])}.map((field) => [field, merged[field] ?? null]));
  snapshot.confidence = merged.extraction_confidence;
  snapshot.dedupe_key = merged.dedupe_key;
  const payload = {
    ...snapshot,
    // The SQL date column requires day precision. The revision keeps month-only expiry.
    contract_expires_on: snapshot.contract_expires_on?.length === 10 ? snapshot.contract_expires_on : null,
    player_identity_key: normalize(merged.player_name).replace(/\\s/g, '-'),
    normalized_player_name: normalize(merged.player_name),
    extraction_confidence: merged.extraction_confidence,
    first_reported_at: merged.first_reported_at,
    last_reported_at: merged.last_reported_at,
    normalized_data: { conflicts, former_club_name: merged.former_club_name ?? null, reported_name_key: unicodeKey(merged.player_name), current_club_key: namedKey(merged.current_club_name), destination_club_key: namedKey(merged.destination_club_name) },
    evaluated_at: best.evaluated_at,
    probability_mode: ['shadow', 'active'].includes(best.probability_mode) ? best.probability_mode : 'off',
    preferred_raw_post_id: String(best.raw_post_id),
    processed_post_external_ids: [...new Set(reports
      .map((report) => String(report.external_post_id ?? '').trim())
      .filter((externalPostId) => /^\\d+$/.test(externalPostId)))],
    sources: reports.map((report) => ({
      raw_post_id: String(report.raw_post_id), external_post_id: String(report.external_post_id ?? ''), posted_at: report.posted_at, post_url: report.post_url, source: report.source,
      report_ordinal: report.report_ordinal, extraction_schema_version: report.extraction_schema_version,
      provenance: report.provenance,
      ...report.normalized_evidence,
      normalized_evidence: report.normalized_evidence,
    })),
    snapshot,
    content_sha256: sha256(Object.fromEntries(Object.entries(snapshot).filter(([field]) => field !== 'is_digest_worthy'))),
  };
  outputs.push({ json: { workflow_outcome: 'merged_report', params: [JSON.stringify(payload)] } });
}
return outputs.length ? outputs : [{ json: { workflow_outcome: 'no_merged_reports' } }];`;
}

function prepareEnrichmentBatchCode() {
  return `
const selected = String($env.PLAYER_ENRICHMENT_MODE ?? 'off').trim().toLowerCase();
const mode = ['shadow', 'active'].includes(selected) ? selected : 'off';
const reportIds = [...new Set($input.all()
  .map((item) => String(item.json.transfer_report_id ?? ''))
  .filter((value) => /^\\d+$/.test(value)))];
const workflowRunId = $('Register workflow run').isExecuted
  ? $('Register workflow run').first().json.workflow_run_id
  : $('Register sample workflow run').first().json.workflow_run_id;
return [{ json: {
  mode,
  workflow_run_id: String(workflowRunId),
  params: [JSON.stringify(reportIds), String(workflowRunId)],
} }];`;
}

function buildEnrichmentRequestCode() {
  return `
${entityAliasHelpers()}
const prepared = $('Prepare enrichment batch query').first().json;
const mode = ['shadow', 'active'].includes(prepared.mode) ? prepared.mode : 'off';
const now = Date.now();
const parseValue = (value, fallback) => {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
};
const unicodeKey = (value) => String(value ?? '')
  .normalize('NFKC')
  .toLocaleLowerCase('und')
  .replace(/[\\p{P}\\p{Z}]+/gu, ' ')
  .trim()
  .replace(/\\s+/gu, ' ');
const namedContext = (value) => {
  const normalized = unicodeKey(value);
  return normalized && !/^(not reported|unknown|n a)$/u.test(normalized) ? normalized : null;
};
const fresh = (value) => {
  const timestamp = Date.parse(String(value ?? ''));
  return Number.isFinite(timestamp) && timestamp > now;
};
const asOfDate = (value) => {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
};
const preparedContexts = [];
if (mode !== 'off') {
  for (const input of $input.all()) {
    const context = input.json ?? {};
    const reportId = String(context.transfer_report_id ?? '');
    const reportedName = typeof context.reported_player_name === 'string' ? context.reported_player_name.trim() : '';
    const providerId = String(context.provider_player_id ?? '');
    if (!/^\\d+$/.test(reportId) || !reportedName || (providerId && !/^\\d+$/.test(providerId))) continue;
    const aliases = parseValue(context.aliases, []);
    const overrides = parseValue(context.identity_overrides, []);
    const latestStatus = String(context.latest_attempt_status ?? '');
    const latestStarted = Date.parse(String(context.latest_attempt_started_at ?? ''));
    const retryAt = Date.parse(String(context.latest_attempt_next_retry_at ?? ''));
    const canonicalCurrentClub = canonicalEntity(context.current_club_name, entityAliases.clubs);
    const globallyCanonicalName = canonicalEntity(reportedName, entityAliases.players);
    const canonicalReportedName = entityAliases.enrichment_player_aliases[normalizeAlias(reportedName) + '|' + normalizeAlias(canonicalCurrentClub)] ?? globallyCanonicalName;
    const canonicalFormerClub = canonicalEntity(context.former_club_name, entityAliases.clubs);
    const canonicalDestinationClub = canonicalEntity(context.destination_club_name, entityAliases.clubs);
    const currentClubKey = namedContext(canonicalCurrentClub);
    const formerClubKey = namedContext(canonicalFormerClub);
    const destinationClubKey = namedContext(canonicalDestinationClub);
    const destinationEligible = destinationClubKey !== null;
    const clubKey = currentClubKey ?? destinationClubKey ?? formerClubKey;
    const reportedNameKey = unicodeKey(canonicalReportedName);
    const nameTokens = reportedNameKey.split(' ').filter(Boolean);
    const allowSurnameOnlyMatch = nameTokens.length === 1
      && !entityAliases.common_surnames.includes(normalizeAlias(nameTokens[0]));
    const allowExactNameWithoutClub = nameTokens.length > 1
      && ['rumor', 'advanced_negotiations'].includes(context.classification)
      && context.move_type !== 'loan';
    const completedMove = context.classification === 'official_confirmed'
      || context.classification === 'loan'
      || context.move_type === 'loan';
    const reportAsOfDate = asOfDate(context.as_of_date);
    if (!providerId && (!reportedNameKey || !clubKey)) continue;
    const groupedItemKey = providerId ? 'provider:' + providerId : 'name:' + reportedNameKey + '|club:' + clubKey;
    const forceResolverRetry = context.force_resolver_retry === true;
    const hardBackoff = !forceResolverRetry && Number.isFinite(retryAt) && retryAt > now;
    const ambiguityCooldown = !providerId
      && !forceResolverRetry
      && ['ambiguous', 'unresolved'].includes(latestStatus)
      && Number.isFinite(latestStarted)
      && latestStarted > now - 86400000;
    const hasActiveOverride = overrides.some((override) => override && typeof override === 'object' && override.active === true);
    const itemKey = hasActiveOverride ? groupedItemKey + '|report:' + reportId : groupedItemKey;
    preparedContexts.push({ context, reportId, reportedName, canonicalReportedName, canonicalCurrentClub, canonicalFormerClub, canonicalDestinationClub, destinationEligible, providerId, aliases, overrides, latestStatus, asOfDate: reportAsOfDate, currentClubKey, formerClubKey, destinationClubKey, reportedNameKey, allowSurnameOnlyMatch, allowExactNameWithoutClub, completedMove, itemKey, forceResolverRetry, hardBackoff, ambiguityCooldown, hasActiveOverride });
  }
}
const enrichmentPriority = ({ context }) => {
  if (context.classification === 'official_confirmed') return 0;
  const username = String(context.source_username ?? '').toLowerCase();
  const displayName = String(context.source_name ?? '').trim().toLowerCase();
  if (username === 'fabrizioromano' || username === 'david_ornstein' || displayName === 'fabrizio romano' || displayName === 'david ornstein') return 1;
  if (context.classification === 'rumor' && context.is_huge_rumor === true) return 2;
  if (context.classification === 'rumor' && Number(context.fee_amount) >= 70000000 && ['EUR', 'GBP'].includes(String(context.fee_currency ?? '').toUpperCase())) return 3;
  return 4;
};
const classificationWeight = { contract_renewal: 6, rejected_failed: 5, loan: 4, official_confirmed: 3, advanced_negotiations: 2, rumor: 1 };
preparedContexts.sort((left, right) => {
  const eligible = ({ context }) => context.is_digest_worthy === true && namedContext(context.current_club_name) && namedContext(context.destination_club_name);
  return Number(right.context.is_current_request !== false) - Number(left.context.is_current_request !== false)
    || Number(eligible(right)) - Number(eligible(left))
    || enrichmentPriority(left) - enrichmentPriority(right)
    || Number(left.context.source_priority_rank ?? 100) - Number(right.context.source_priority_rank ?? 100)
    || Number(right.context.source_reliability_score ?? 0) - Number(left.context.source_reliability_score ?? 0)
    || (classificationWeight[right.context.classification] ?? 0) - (classificationWeight[left.context.classification] ?? 0)
    || Number(right.context.confidence ?? 0) - Number(left.context.confidence ?? 0)
    || Number(left.reportId) - Number(right.reportId);
});
const hardBackoffGroups = new Set(preparedContexts.filter(({ hardBackoff }) => hardBackoff).map(({ itemKey }) => itemKey));
const ambiguityCooldownGroups = new Set(preparedContexts.filter(({ ambiguityCooldown }) => ambiguityCooldown).map(({ itemKey }) => itemKey));
const overrideGroups = new Set(preparedContexts.filter(({ hasActiveOverride }) => hasActiveOverride).map(({ itemKey }) => itemKey));
const forceRetryGroups = new Set(preparedContexts.filter(({ forceResolverRetry }) => forceResolverRetry).map(({ itemKey }) => itemKey));
const groups = new Map();
for (const prepared of preparedContexts) {
    const { context, reportId, reportedName, canonicalReportedName, canonicalCurrentClub, canonicalFormerClub, canonicalDestinationClub, destinationEligible, providerId, aliases, overrides, latestStatus, asOfDate: reportAsOfDate, currentClubKey, formerClubKey, destinationClubKey, reportedNameKey, allowSurnameOnlyMatch, allowExactNameWithoutClub, completedMove, itemKey } = prepared;
    if (!forceRetryGroups.has(itemKey) && (hardBackoffGroups.has(itemKey) || (ambiguityCooldownGroups.has(itemKey) && !overrideGroups.has(itemKey)))) continue;
    if (!forceRetryGroups.has(itemKey) && providerId && fresh(context.profile_fresh_until)
      && (fresh(context.statistics_fresh_until)
        || context.profile_current_provider_team_id === null
        || latestStatus === 'unattached')) continue;
    const existing = groups.get(itemKey);
    if (existing) {
      existing.report_ids.push(reportId);
      for (const alias of aliases) if (typeof alias === 'string' && alias.trim() && !existing.aliases.includes(alias.trim())) existing.aliases.push(alias.trim());
      if (canonicalReportedName !== reportedName && !existing.aliases.includes(reportedName)) existing.aliases.push(reportedName);
      existing.allow_exact_name_without_club ||= allowExactNameWithoutClub;
      existing.completed_move ||= completedMove;
      if (reportAsOfDate && (!existing.as_of_date || reportAsOfDate < existing.as_of_date)) existing.as_of_date = reportAsOfDate;
      if (reportAsOfDate && (!existing.request_context.as_of_date || reportAsOfDate < existing.request_context.as_of_date)) existing.request_context.as_of_date = reportAsOfDate;
      for (const override of overrides) if (!existing.identity_overrides.some((candidate) => JSON.stringify(candidate) === JSON.stringify(override))) existing.identity_overrides.push(override);
      continue;
    }
    groups.set(itemKey, {
      item_key: itemKey,
      reported_name: canonicalReportedName,
      allow_surname_only_match: allowSurnameOnlyMatch,
      allow_exact_name_without_club: allowExactNameWithoutClub,
      completed_move: completedMove,
      known_provider_player_id: providerId || null,
      as_of_date: reportAsOfDate,
      current_club_name: typeof canonicalCurrentClub === 'string' ? canonicalCurrentClub : null,
      current_club_aliases: entityAliases.club_variants[normalizeAlias(canonicalCurrentClub)] ?? [],
      former_club_name: typeof canonicalFormerClub === 'string' ? canonicalFormerClub : null,
      former_club_aliases: entityAliases.club_variants[normalizeAlias(canonicalFormerClub)] ?? [],
      destination_club_name: destinationEligible && typeof canonicalDestinationClub === 'string' ? canonicalDestinationClub : null,
      destination_club_aliases: destinationEligible ? entityAliases.club_variants[normalizeAlias(canonicalDestinationClub)] ?? [] : [],
      report_ids: [reportId],
      aliases: [...new Set([...aliases, canonicalReportedName !== reportedName ? reportedName : null].filter((alias) => typeof alias === 'string' && alias.trim()).map((alias) => alias.trim()))],
      identity_overrides: overrides,
      team_mapping: context.team_mapping_fresh === true ? parseValue(context.team_mapping, null) : null,
      season_mapping: context.season_mapping_fresh === true ? parseValue(context.season_mapping, null) : null,
      request_context: { reported_name_key: reportedNameKey, current_club_key: currentClubKey, former_club_key: formerClubKey, destination_club_key: destinationClubKey, as_of_date: reportAsOfDate },
    });
}
const players = [...groups.values()].slice(0, 25);
const request = players.length ? {
  request_id: 'sofascore:' + prepared.workflow_run_id,
  deadline_ms: 75000,
  players,
} : null;
return [{ json: {
  mode,
  workflow_run_id: prepared.workflow_run_id,
  refresh_required: request !== null,
  request,
} }];`;
}

function normalizeEnrichmentCode() {
  return `
${runtimeHelpers()}
const requestItem = $('Build soccerdata enrichment request').first().json;
const request = requestItem.request;
const players = Array.isArray(request?.players) ? request.players : [];
const failure = (player, code) => ({
  item_key: player.item_key,
  report_ids: player.report_ids,
  request_context: player.request_context ?? {},
  status: 'schema_failure',
  resolver_version: 'identity-v9',
  retryable: true,
  provider_calls: 0,
  cache_hits: 0,
  identity: null,
  profile: null,
  statistics: null,
  candidates: [],
  error: { code },
});
const failAll = (code) => ({ request_id: request?.request_id ?? '', items: players.map((player) => failure(player, code)) });
const normalizeEnrichmentCandidates = (candidates) => {
  if (!Array.isArray(candidates)) return [];
  const normalized = [];
  for (const candidate of candidates) {
    const providerPlayerId = typeof candidate?.provider_player_id === 'string' ? candidate.provider_player_id : '';
    const canonicalName = typeof candidate?.canonical_name === 'string' ? candidate.canonical_name.trim() : '';
    if (!/^\\d+$/.test(providerPlayerId) || !canonicalName || typeof candidate?.score !== 'number' || !Number.isFinite(candidate.score) || candidate.score < 0 || candidate.score > 100) continue;
    normalized.push({ provider_player_id: providerPlayerId, canonical_name: canonicalName, score: candidate.score });
    if (normalized.length === 5) break;
  }
  return normalized;
};
const allowed = new Set(['cache_hit', 'fresh', 'partial', 'unresolved', 'ambiguous', 'deferred', 'provider_failure', 'rate_limited', 'timeout', 'schema_failure', 'unsupported_competition', 'missing_season', 'club_conflict', 'unattached']);
let normalized;
const statusCode = Number($json.statusCode ?? (typeof $json.status === 'number' ? $json.status : 200));
if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode > 299 || $json.error) {
  normalized = failAll('enrichment_service_failed');
} else {
  let body = $json.body ?? $json;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch { body = null; }
  if (!body || typeof body !== 'object' || body.request_id !== request?.request_id || !Array.isArray(body.items)) {
    normalized = failAll(body === null ? 'enrichment_response_not_json' : 'service_contract_invalid');
  } else {
    const byKey = new Map();
    let invalid = false;
    for (const item of body.items) {
      if (!item || typeof item !== 'object' || typeof item.item_key !== 'string' || byKey.has(item.item_key)) invalid = true;
      else byKey.set(item.item_key, item);
    }
    if (invalid) {
      normalized = failAll('service_contract_invalid');
    } else {
      normalized = {
        request_id: request.request_id,
        items: players.map((player) => {
          const item = byKey.get(player.item_key);
          if (!item || !allowed.has(item.status) || typeof item.resolver_version !== 'string' || !item.resolver_version) return failure(player, 'service_contract_invalid');
          const identity = item.identity;
          const providerId = String(identity?.provider_player_id ?? '');
          const identityForbidden = ['unresolved', 'ambiguous', 'deferred', 'provider_failure', 'rate_limited', 'timeout', 'schema_failure'].includes(item.status);
          if (identityForbidden && identity !== null) return failure(player, 'service_contract_invalid');
          if (identity !== null && (!identity || identity.provider !== 'sofascore' || !/^\\d+$/.test(providerId) || typeof identity.score !== 'number' || !Number.isFinite(identity.score) || identity.score < 0 || identity.score > 100 || typeof identity.margin !== 'number' || !Number.isFinite(identity.margin) || identity.margin < 0 || identity.margin > 100 || identity.margin > identity.score)) return failure(player, 'service_contract_invalid');
          if (['fresh', 'cache_hit', 'partial'].includes(item.status) && (!identity || !item.profile || typeof item.profile !== 'object')) return failure(player, 'service_contract_invalid');
          if (['fresh', 'cache_hit'].includes(item.status) && (!item.statistics || typeof item.statistics !== 'object')) return failure(player, 'service_contract_invalid');
          if (item.profile && (!Number.isFinite(Date.parse(String(item.profile.retrieved_at ?? ''))) || (item.profile.current_club !== null && (typeof item.profile.current_club !== 'object' || !/^\\d+$/.test(String(item.profile.current_club.provider_team_id ?? '')) || typeof item.profile.current_club.name !== 'string' || !item.profile.current_club.name.trim())) || (item.profile.market_value_currency !== null && item.profile.market_value_currency !== undefined && !/^[A-Z]{3}$/.test(String(item.profile.market_value_currency))))) return failure(player, 'service_contract_invalid');
          if (item.statistics && (!/^\\d+$/.test(String(item.statistics.provider_unique_tournament_id ?? '')) || !/^\\d+$/.test(String(item.statistics.provider_season_id ?? '')) || !['active', 'latest_completed'].includes(item.statistics.season_state) || item.statistics.scope !== 'selected_domestic_league_all_clubs' || !Number.isFinite(Date.parse(String(item.statistics.retrieved_at ?? ''))))) return failure(player, 'service_contract_invalid');
          const statisticsSelection = item.provenance?.statistics_selection;
          if (statisticsSelection !== undefined && statisticsSelection !== null && (typeof statisticsSelection !== 'object' || typeof statisticsSelection.selector_version !== 'string' || !statisticsSelection.selector_version || typeof statisticsSelection.basis !== 'string' || !statisticsSelection.basis || (statisticsSelection.chosen_team !== null && (typeof statisticsSelection.chosen_team !== 'object' || !/^\\d+$/.test(String(statisticsSelection.chosen_team.provider_team_id ?? '')) || typeof statisticsSelection.chosen_team.name !== 'string' || !statisticsSelection.chosen_team.name.trim())))) return failure(player, 'service_contract_invalid');
          const rawProfile = item.provenance?.raw_payloads?.profile && typeof item.provenance.raw_payloads.profile === 'object' ? item.provenance.raw_payloads.profile : {};
          const rawStatistics = item.provenance?.raw_payloads?.statistics && typeof item.provenance.raw_payloads.statistics === 'object' ? item.provenance.raw_payloads.statistics : {};
          return {
            item_key: player.item_key,
            report_ids: player.report_ids,
            request_context: player.request_context ?? {},
            status: item.status,
            resolver_version: item.resolver_version,
            retryable: item.error?.retryable === true || (Array.isArray(item.warnings) && item.warnings.some((warning) => warning?.retryable === true)),
            provider_calls: Number.isInteger(item.provider_calls) && item.provider_calls >= 0 ? item.provider_calls : 0,
            cache_hits: Number(item.provenance?.profile_cache === 'hit') + Number(item.provenance?.statistics_cache === 'hit'),
            identity: identity ? {
              provider: 'sofascore',
              provider_player_id: providerId,
              stable_source_identifier: String(identity.stable_source_identifier ?? 'sofascore:player:' + providerId),
              canonical_name: typeof item.profile?.canonical_name === 'string' ? item.profile.canonical_name : player.reported_name,
              score: Number.isFinite(identity.score) ? identity.score : null,
              margin: Number.isFinite(identity.margin) ? identity.margin : null,
              resolver_version: typeof identity.resolver_version === 'string' && identity.resolver_version ? identity.resolver_version : item.resolver_version,
            } : null,
            profile: item.profile && typeof item.profile === 'object' ? {
              ...item.profile,
              content_sha256: sha256(item.profile),
              raw_sha256: sha256(rawProfile),
              raw_cache_key: providerId ? 'profile-' + providerId : null,
              raw_payload: rawProfile,
            } : null,
            statistics: item.statistics && typeof item.statistics === 'object' ? {
              ...item.statistics,
              content_sha256: sha256(item.statistics),
              raw_sha256: sha256(rawStatistics),
              raw_cache_key: providerId ? 'statistics-' + providerId + '-' + item.statistics.provider_unique_tournament_id + '-' + item.statistics.provider_season_id : null,
              raw_payload: rawStatistics,
            } : null,
            ...(statisticsSelection ? { statistics_selection: { selector_version: statisticsSelection.selector_version, chosen_team: statisticsSelection.chosen_team === null ? null : { provider_team_id: String(statisticsSelection.chosen_team.provider_team_id), name: statisticsSelection.chosen_team.name.trim() }, basis: statisticsSelection.basis } } : {}),
            candidates: normalizeEnrichmentCandidates(item.candidates),
            warning_codes: Array.isArray(item.warnings) ? item.warnings.map((warning) => String(warning?.code ?? '')).filter(Boolean) : [],
            error: item.error && typeof item.error === 'object' ? { code: String(item.error.code ?? 'enrichment_failed').slice(0, 100) } : null,
          };
        }),
      };
    }
  }
}
return [{ json: {
  params: [JSON.stringify(normalized), requestItem.workflow_run_id],
  normalized,
} }];`;
}

function digestCode() {
  return `
${entityAliasHelpers()}
const precedence = { contract_renewal: 6, rejected_failed: 5, loan: 4, official_confirmed: 3, advanced_negotiations: 2, rumor: 1 };
const truncate = (value, maximum) => {
  const text = String(value ?? '');
  if (text.length <= maximum) return text;
  const segments = typeof Intl.Segmenter === 'function'
    ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(({ segment }) => segment)
    : [...text];
  let result = '';
  for (const segment of segments) {
    if (result.length + segment.length + 1 > maximum) break;
    result += segment;
  }
  return result + '…';
};
const amount = (value, currency) => value === null || value === undefined ? null : (Number(value).toLocaleString('en-US') + ' ' + (currency ?? '')).trim();
const monthDateLine = (value, label) => {
  const match = /^(\\d{4})-(0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\\d|3[01]))?$/.exec(String(value ?? ''));
  if (!match) return null;
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return label + ': ' + months[Number(match[2]) - 1] + ' ' + match[1];
};
const finiteNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const probabilityLines = (report) => {
  let probability = null;
  if (report.probability_status === 'active_scored') {
    probability = report.probability;
    const validStages = ['link', 'interest', 'talks', 'advanced', 'agreed', 'done', 'collapsed'];
    const validTerminalStates = ['open', 'official', 'collapsed'];
    if (!probability || typeof probability !== 'object' || Array.isArray(probability)
      || probability.engine_version !== 'probability-v1'
      || finiteNumber(probability.normalized_probability) === null
      || finiteNumber(probability.normalized_probability) < 0
      || finiteNumber(probability.normalized_probability) > 1
      || !validStages.includes(probability.current_stage)
      || !validTerminalStates.includes(probability.terminal_state)
      || !probability.explanation || typeof probability.explanation !== 'object'
      || Array.isArray(probability.explanation)) {
      throw new Error('active_scored report ' + (report.revision_id || report.player_name || 'unknown') + ' has invalid deterministic probability payload');
    }
  }
  const value = finiteNumber(probability?.normalized_probability);
  if (value === null) return ['Confidence of Model Understanding (CoMU): ' + Math.round(report.confidence * 100) + '%'];
  const previous = finiteNumber(probability.previous_probability);
  const delta = finiteNumber(probability.probability_delta);
  const points = delta === null ? null : Math.round(delta * 100);
  const deltaLabel = points === null ? '' : ' (' + (points > 0 ? '▲ +' + points : points < 0 ? '▼ ' + points : '— 0') + ')';
  const terminal = probability.terminal_state;
  const stageLabels = { link: 'Link', interest: 'Interest', talks: 'Talks', advanced: 'Advanced talks', agreed: 'Agreed', done: 'Done · awaiting official announcement', collapsed: 'Collapsed' };
  const lines = [
    'Probability: ' + (terminal === 'official' ? 100 : Math.round(value * 100)) + '%' + (previous === null ? '' : deltaLabel),
    'Stage: ' + (terminal === 'collapsed' ? 'Collapsed' : terminal === 'official' ? 'Official confirmation' : (stageLabels[probability.current_stage] ?? probability.current_stage)),
  ];
  const explanation = probability.explanation ?? {};
  const positives = [];
  const reliability = finiteNumber(explanation.primary?.reliability);
  if (reliability !== null) positives.push('strong primary report (' + Math.round(reliability * 100) + '% reliability)');
  const corroborators = Array.isArray(explanation.corroboration) ? explanation.corroboration.length : 0;
  if (corroborators) positives.push('+' + corroborators + ' independent source' + (corroborators === 1 ? '' : 's'));
  let negative = null;
  if (explanation.change_classification === 'competition_only'
    && finiteNumber(probability.probability_delta) < 0
    && finiteNumber(explanation.competition_adjustment) < 0) negative = '-' + Math.round(Math.abs(Number(explanation.competition_adjustment)) * 100) + ' pts from competition';
  else if (Array.isArray(explanation.contradictions) && explanation.contradictions.length) negative = 'contradictory reporting';
  else if (finiteNumber(explanation.story_staleness_adjustment) < 0) negative = 'stale evidence';
  const reasons = [...positives.slice(0, 2), negative].filter(Boolean);
  if (reasons.length) lines.push('Why: ' + reasons.join('; '));
  return lines;
};
const namedEnrichmentValue = (value) => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && !/^(unknown|n\\/?a|not[ _-]?reported)$/i.test(text) ? text : null;
};
const staleLabel = (snapshot, now, maximumAgeMs) => {
  if (snapshot?.stale !== true) return '';
  const retrievedAt = Date.parse(String(snapshot.retrieved_at ?? ''));
  const ageMs = now - retrievedAt;
  if (!Number.isFinite(retrievedAt) || ageMs < 0 || ageMs > maximumAgeMs) return null;
  if (ageMs < 60 * 60 * 1000) return 'stale <1h';
  const hours = Math.floor(ageMs / (60 * 60 * 1000));
  return hours >= 48 ? 'stale ' + Math.floor(hours / 24) + 'd' : 'stale ' + hours + 'h';
};
const compactValue = (value, currency) => {
  const marketValue = finiteNumber(value);
  const code = String(currency ?? '').trim().toUpperCase();
  if (marketValue === null || marketValue < 0 || !/^[A-Z]{3}$/.test(code)) return null;
  const units = marketValue >= 1000000
    ? Number((marketValue / 1000000).toFixed(1)) + 'm'
    : (marketValue >= 1000 ? Number((marketValue / 1000).toFixed(1)) + 'k' : String(marketValue));
  const symbols = { EUR: '€', GBP: '£', USD: '$' };
  return symbols[code] ? symbols[code] + units : units + ' ' + code;
};
const feeContextLine = (report) => {
  const context = report.fee_context;
  const fee = compactValue(report.fee_amount, report.fee_currency);
  const marketValue = compactValue(context?.market_value, context?.market_value_currency);
  const ratio = finiteNumber(context?.guaranteed_fee_ratio);
  if (!context || context.stale !== false || !fee || !marketValue || ratio === null
      || finiteNumber(context.market_value) <= 0
      || String(report.fee_currency ?? '') !== String(context.market_value_currency ?? '')) return null;
  const addOns = compactValue(report.add_ons_amount, report.add_ons_currency);
  const totalRatio = finiteNumber(context.fee_plus_add_ons_ratio);
  const includesAddOns = Boolean(addOns && totalRatio !== null
    && String(report.add_ons_currency ?? '') === String(context.market_value_currency ?? ''));
  const ratios = [Number(ratio.toFixed(2)) + 'x guaranteed'];
  if (includesAddOns) ratios.push(Number(totalRatio.toFixed(2)) + 'x incl. add-ons');
  return { line: 'Fee: ' + fee + (includesAddOns ? ' + ' + addOns + ' add-ons' : '') + ' (' + ratios.join(', ') + ', fresh)', includesAddOns };
};
const integerStatistic = (value, label) => {
  const number = finiteNumber(value);
  return number === null ? null : Math.trunc(number).toLocaleString('en-US') + ' ' + label;
};
const decimalStatistic = (value, label) => {
  const number = finiteNumber(value);
  return number === null ? null : number.toFixed(2) + ' ' + label;
};
const enrichmentGroups = (enrichment, now) => {
  if (!enrichment || typeof enrichment !== 'object' || Array.isArray(enrichment)) return [];
  const profile = enrichment.profile && typeof enrichment.profile === 'object' && !Array.isArray(enrichment.profile) ? enrichment.profile : null;
  const statistics = enrichment.statistics && typeof enrichment.statistics === 'object' && !Array.isArray(enrichment.statistics) ? enrichment.statistics : null;
  const profileClub = namedEnrichmentValue(profile?.current_club_name);
  const profileStale = profile ? staleLabel(profile, now, profileClub ? 72 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000) : null;
  const statisticsStale = statistics ? staleLabel(statistics, now, 72 * 60 * 60 * 1000) : null;
  const competition = namedEnrichmentValue(statistics?.competition_name ?? statistics?.competition);
  const season = namedEnrichmentValue(statistics?.season_label ?? statistics?.season);
  const scope = statistics?.scope === 'selected_domestic_league_all_clubs' ? 'all clubs' : null;
  const statisticsValid = Boolean(statistics && statistics.season_state === 'latest_completed' && statisticsStale !== null && competition && season && scope);
  const primaryStatistics = statisticsValid ? [
    integerStatistic(statistics.appearances, 'app'),
    integerStatistic(statistics.minutes_played, 'min'),
    integerStatistic(statistics.goals, 'G'),
    integerStatistic(statistics.assists, 'A'),
  ].filter(Boolean) : [];
  const marketValue = profile ? compactValue(profile.market_value, profile.market_value_currency) : null;
  const profileParts = profile && profileStale !== null ? [
    profileClub,
    namedEnrichmentValue(profile.nationality),
    finiteNumber(profile.age) === null ? null : String(Math.trunc(finiteNumber(profile.age))),
    namedEnrichmentValue(profile.primary_position),
    marketValue ? 'Sofascore value ' + marketValue : null,
  ].filter(Boolean) : [];
  const profileLine = profileParts.length ? 'Profile' + (profileStale ? ' · ' + profileStale : '') + ': ' + profileParts.join(' · ') : null;
  const advancedStatistics = statisticsValid ? [
    integerStatistic(statistics.starts, 'starts'),
    finiteNumber(statistics.minutes_per_appearance ?? statistics.minutes_per_game) === null ? null : Number(finiteNumber(statistics.minutes_per_appearance ?? statistics.minutes_per_game).toFixed(1)) + ' min/app',
    decimalStatistic(statistics.expected_goals, 'xG'),
    decimalStatistic(statistics.expected_assists, 'xA'),
    decimalStatistic(statistics.average_rating, 'rating'),
  ].filter(Boolean) : [];
  const profileDetails = profile && profileStale !== null ? [
    namedEnrichmentValue(profile.date_of_birth) ? 'Born ' + profile.date_of_birth.trim() : null,
    finiteNumber(profile.height_cm) === null ? null : Math.trunc(finiteNumber(profile.height_cm)) + ' cm',
    namedEnrichmentValue(profile.preferred_foot) ? profile.preferred_foot.trim() + ' foot' : null,
  ].filter(Boolean) : [];
  const lowerPriorityStatistics = statisticsValid ? [
    integerStatistic(statistics.yellow_cards, 'yellow'),
    integerStatistic(statistics.red_cards, 'red'),
    ...(profile?.primary_position === 'Goalkeeper' ? [
      integerStatistic(statistics.goalkeeper_clean_sheets ?? statistics.clean_sheets, 'clean sheets'),
      integerStatistic(statistics.goalkeeper_saves ?? statistics.saves, 'saves'),
    ] : []),
  ].filter(Boolean) : [];
  const statisticsValues = [...primaryStatistics, ...advancedStatistics];
  const statisticsContextLine = statisticsValid && (statisticsValues.length || lowerPriorityStatistics.length || statisticsStale)
    ? (statisticsValues.length || statisticsStale
      ? competition + ' ' + season + ' - ' + scope + ': ' + [...statisticsValues, statisticsStale || null].filter(Boolean).join(' · ')
      : competition + ' ' + season + ' - ' + scope)
    : null;
  return [
    { priority: 1, displayOrder: 1, line: profileLine },
    { priority: 2, displayOrder: 2, line: statisticsContextLine },
    { priority: 3, displayOrder: 3, line: profileDetails.length ? 'Details: ' + profileDetails.join(' · ') : null },
    { priority: 4, displayOrder: 4, line: lowerPriorityStatistics.length ? 'Other: ' + lowerPriorityStatistics.join(' · ') : null },
  ];
};
const hasNamedClub = (value) => typeof value === 'string' && value.trim().length > 0 && !/^(not[ _-]?reported|unknown|n\\/?a)$/i.test(value.trim());
const equivalentClub = (left, right) => {
  if (!hasNamedClub(left) || !hasNamedClub(right)) return false;
  const parts = (value) => normalizeAlias(entityAliases.clubs[normalizeAlias(value)] ?? value).split(' ').filter(Boolean);
  const stripSuffix = (values) => ['afc', 'cf', 'cp', 'fc', 'sc'].includes(values.at(-1)) ? values.slice(0, -1) : values;
  const leftParts = stripSuffix(parts(left));
  const rightParts = stripSuffix(parts(right));
  return leftParts.length > 0 && leftParts.join(' ') === rightParts.join(' ');
};
const withPresentationCurrentClub = (report) => {
  if (report.pending_idempotency_key) return report;
  const profile = report.enrichment?.profile;
  const profileClub = namedEnrichmentValue(profile?.current_club_name);
  const allowedClassification = ['rumor', 'advanced_negotiations', 'rejected_failed'].includes(report.classification);
  if (!profileClub || profile?.stale !== false || !allowedClassification || report.move_type === 'loan') return report;
  const profileName = normalizeAlias(canonicalEntity(profile.canonical_name, entityAliases.players));
  if (!profileName || profileName !== normalizeAlias(report.player_name)) return { ...report, enrichment: null };
  if (equivalentClub(profileClub, report.current_club_name)) return report;
  if (hasNamedClub(report.current_club_name)) {
    return { ...report, current_club_name: null, current_club_conflict: true, enrichment: null };
  }
  if (equivalentClub(profileClub, report.destination_club_name)) return report;
  return { ...report, current_club_name: profileClub };
};
const isDigestEligible = (report) => report.is_digest_worthy === true && hasNamedClub(report.destination_club_name)
  && (hasNamedClub(report.current_club_name) || report.current_club_conflict || report.classification === 'rejected_failed' || (report.classification === 'official_confirmed'
    && ['reporter_done', 'official_announcement'].includes(report.completion_claim)));
const digestHistoryKey = (report) => [report.player_name, report.destination_club_name].map(normalizeAlias).join('|');
const configuredSiblingPair = (left, right) => {
  const leftName = normalizeAlias(left.player_name);
  const rightName = normalizeAlias(right.player_name);
  if (!leftName || leftName === rightName) return false;
  return entityAliases.sibling_groups.some((group) => {
    const members = group.map(normalizeAlias);
    return members.includes(leftName) && members.includes(rightName);
  });
};
const digestPlayerConflict = (left, right) => {
  const leftName = normalizeAlias(left.player_name);
  const rightName = normalizeAlias(right.player_name);
  if (leftName === rightName) {
    const leftPostUrl = left.post_url ?? left.sources?.[0]?.post_url;
    const rightPostUrl = right.post_url ?? right.sources?.[0]?.post_url;
    return normalizeAlias(left.destination_club_name) === normalizeAlias(right.destination_club_name)
      || !(leftPostUrl && rightPostUrl && leftPostUrl === rightPostUrl);
  }
  if (configuredSiblingPair(left, right)) return false;
  const leftTokens = leftName.split(' ').filter(Boolean);
  const rightTokens = rightName.split(' ').filter(Boolean);
  const surname = leftTokens.at(-1);
  if (!surname || surname !== rightTokens.at(-1)) return false;
  if (leftTokens.length === 1 || rightTokens.length === 1) return true;
  if (!entityAliases.common_surnames.includes(surname)) return true;
  const leftGiven = new Set(leftTokens.slice(0, -1).filter((token) => token.length > 1));
  const rightGiven = new Set(rightTokens.slice(0, -1).filter((token) => token.length > 1));
  return leftGiven.size === 0 || rightGiven.size === 0 || [...leftGiven].some((token) => rightGiven.has(token));
};
const digestUpdateFields = ['classification', 'move_type', 'fee_amount', 'fee_currency', 'add_ons_amount', 'add_ons_currency', 'release_clause_amount', 'release_clause_currency', 'contract_length_months', 'contract_expires_on', 'loan_ends_on', 'has_option_to_buy', 'has_obligation_to_buy', 'sell_on_percentage', 'medical_status', 'agreement_status', 'confidence'];
const digestMaterialKey = (report) => JSON.stringify({ ...Object.fromEntries(digestUpdateFields.map((field) => [field, report[field] ?? null])), probability_status: report.probability_status ?? null, probability: report.probability ?? null });
const sameDigestStory = (left, right) => digestHistoryKey(left) === digestHistoryKey(right);
const digestPriority = (report) => {
  if (report.classification === 'official_confirmed') return 0;
  const username = String(report.preferred_source.username ?? '').toLowerCase();
  const displayName = String(report.preferred_source.display_name ?? '').trim().toLowerCase();
  if (username === 'fabrizioromano' || username === 'david_ornstein' || displayName === 'fabrizio romano' || displayName === 'david ornstein') return 1;
  if (report.classification === 'rumor' && report.is_huge_rumor === true) return 2;
  if (report.classification === 'rumor' && Number(report.fee_amount) >= 70000000 && ['EUR', 'GBP'].includes(String(report.fee_currency ?? '').toUpperCase())) return 3;
  return 4;
};
const rows = $input.all().map((item) => ({ row_type: item.json.row_type, payload: typeof item.json.payload === 'string' ? JSON.parse(item.json.payload) : item.json.payload }));
const sentHistory = rows.find((row) => row.row_type === 'sent_history')?.payload ?? [];
const reports = rows.filter((row) => row.row_type === 'candidate').map((row) => {
  const item = row.payload ?? {};
  const snapshot = typeof item.snapshot === 'string' ? JSON.parse(item.snapshot) : item.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || typeof snapshot.classification !== 'string') return null;
  return withPresentationCurrentClub(canonicalizeReport({ ...snapshot, enrichment: item.enrichment ?? null, revision_id: item.revision_id, post_url: item.post_url, pending_idempotency_key: item.pending_idempotency_key, pending_window_started_at: item.pending_window_started_at, pending_window_ended_at: item.pending_window_ended_at, pending_request_payload: item.pending_request_payload, sent_history: sentHistory, preferred_source: { priority_rank: Number(item.priority_rank), reliability_score: Number(item.reliability_score), username: item.source_username, display_name: item.source_name } }));
}).filter(Boolean).sort((a, b) => (digestPriority(a) - digestPriority(b)) || (a.preferred_source.priority_rank - b.preferred_source.priority_rank) || (b.preferred_source.reliability_score - a.preferred_source.reliability_score) || (precedence[b.classification] - precedence[a.classification]) || (b.confidence - a.confidence));
const pending = reports.find((report) => report.pending_idempotency_key);
const isNewDigestUpdate = (report) => {
  const sent = (Array.isArray(report.sent_history) ? report.sent_history : []).filter((entry) => entry?.snapshot && entry?.sent_at).map((entry) => ({ ...entry, snapshot: canonicalizeReport(entry.snapshot) })).filter((entry) => sameDigestStory(report, entry.snapshot));
  const confirmedWithinCooldown = sent.some((entry) => entry.snapshot.classification === 'official_confirmed' && Date.now() - Date.parse(entry.sent_at) < 7 * 24 * 60 * 60 * 1000);
  if (report.classification !== 'rejected_failed' && confirmedWithinCooldown) return false;
  return !sent.some((entry) => digestMaterialKey(entry.snapshot) === digestMaterialKey(report));
};
const candidateReports = pending ? reports.filter((report) => report.pending_idempotency_key === pending.pending_idempotency_key) : reports.filter((report) => isDigestEligible(report) && isNewDigestUpdate(report));
const seenRevisionIds = new Set();
const distinctCandidateReports = [];
for (const report of candidateReports) {
  const revisionId = String(report.revision_id ?? '');
  if (!revisionId || seenRevisionIds.has(revisionId)) continue;
  if (distinctCandidateReports.some((selectedReport) => digestPlayerConflict(selectedReport, report))) continue;
  seenRevisionIds.add(revisionId);
  distinctCandidateReports.push(report);
}
const selected = [...distinctCandidateReports.slice(0, 15), ...distinctCandidateReports.slice(15).filter((report) => digestPriority(report) < 2).slice(0, 3)];
const now = new Date();
const title = 'Football transfer digest';
const footerText = (count) => String(count) + ' new material report' + (count === 1 ? '' : 's');
const fields = [];
for (const report of selected) {
  if (fields.length >= 25) break;
  const name = truncate(String(fields.length + 1) + '. ' + report.player_name, 256);
  const sourceLine = report.post_url ? '[' + report.preferred_source.display_name + '](' + report.post_url + ')' : report.preferred_source.display_name;
  const feeComparison = feeContextLine(report);
  const renewal = report.classification === 'contract_renewal';
  const hasCurrentClub = hasNamedClub(report.current_club_name);
  const reportedSigning = !hasCurrentClub && report.classification === 'official_confirmed'
    && report.completion_claim === 'reporter_done';
  const offerWithoutTalks = renewal && report.agreement_status === 'offered_no_talks';
  const transferLines = [
    renewal ? 'Contract renewal at ' + report.destination_club_name
      : hasCurrentClub ? report.current_club_name + ' → ' + report.destination_club_name
        : report.classification === 'official_confirmed' ? 'Joining ' + report.destination_club_name : report.destination_club_name + ' link',
    reportedSigning ? 'Deal reported complete' : null,
    offerWithoutTalks ? 'Offered · no active talks' : renewal ? '**Contract details**' : '**Transfer details**',
    renewal || reportedSigning ? null : 'Classification: ' + report.classification.replaceAll('_', ' '),
    !renewal && report.move_type && report.move_type !== 'unknown' ? 'Move: ' + report.move_type : null,
    monthDateLine(report.move_effective_on, renewal ? 'Renewal starts' : 'Move starts'),
    feeComparison?.line ?? (amount(report.fee_amount, report.fee_currency) ? 'Fee: ' + amount(report.fee_amount, report.fee_currency) : null),
    !feeComparison?.includesAddOns && amount(report.add_ons_amount, report.add_ons_currency) ? 'Add-ons: ' + amount(report.add_ons_amount, report.add_ons_currency) : null,
    amount(report.release_clause_amount, report.release_clause_currency) ? 'Release clause: ' + amount(report.release_clause_amount, report.release_clause_currency) : null,
    report.contract_length_months !== null && report.contract_length_months !== undefined ? 'Contract length: ' + report.contract_length_months + ' months' : null,
    report.contract_expires_on?.length === 7 ? monthDateLine(report.contract_expires_on, 'Contract expires')
      : report.contract_expires_on ? 'Contract expires: ' + report.contract_expires_on : null,
    report.loan_ends_on ? 'Loan ends: ' + report.loan_ends_on : null,
    report.has_option_to_buy !== null && report.has_option_to_buy !== undefined ? 'Option to buy: ' + (report.has_option_to_buy ? 'Yes' : 'No') : null,
    report.has_obligation_to_buy !== null && report.has_obligation_to_buy !== undefined ? 'Obligation to buy: ' + (report.has_obligation_to_buy ? 'Yes' : 'No') : null,
    report.sell_on_percentage !== null && report.sell_on_percentage !== undefined ? 'Sell-on: ' + report.sell_on_percentage + '%' : null,
    report.medical_status && !['not_reported', 'unknown'].includes(report.medical_status) ? 'Medical: ' + report.medical_status : null,
    report.agreement_status && !['not_reported', 'unknown', 'offered_no_talks'].includes(report.agreement_status) ? 'Agreement: ' + report.agreement_status : null,
  ].filter(Boolean);
  const assessment = probabilityLines(report);
  const assessmentLines = offerWithoutTalks ? [] : [renewal ? '**Renewal assessment**' : '**Transfer assessment**', ...assessment];
  const source = sourceLine;
  const transferOnlyLines = [
    ...transferLines,
    ...assessmentLines,
    source,
  ].filter(Boolean);
  const enrichmentHeading = '**Player profile & statistics**';
  const accepted = [];
  for (const group of enrichmentGroups(report.enrichment, now.valueOf())) {
    if (!group.line) continue;
    const nextAccepted = [...accepted, group];
    const enrichmentLines = nextAccepted.sort((left, right) => left.displayOrder - right.displayOrder).map(({ line }) => line);
    const candidate = [...transferLines, enrichmentHeading, ...enrichmentLines, ...assessmentLines, source].join('\\n');
    if (candidate.length > 1024) continue;
    accepted.push(group);
  }
  const enrichmentLines = accepted.sort((left, right) => left.displayOrder - right.displayOrder).map(({ line }) => line);
  const value = accepted.length
    ? [...transferLines, enrichmentHeading, ...enrichmentLines, ...assessmentLines, source].join('\\n')
    : transferOnlyLines.join('\\n');
  const currentCharacters = title.length + footerText(fields.length).length + fields.reduce((total, field) => total + field.name.length + field.value.length, 0);
  const candidateCharacters = currentCharacters - footerText(fields.length).length + footerText(fields.length + 1).length + name.length + value.length;
  if (value.length > 1024 || candidateCharacters > 6000) continue;
  fields.push({ name, value, inline: false, revision_id: report.revision_id });
}
const start = new Date(now); start.setMinutes(0, 0, 0); start.setHours(Math.floor(start.getHours() / 6) * 6);
const end = new Date(start.valueOf() + 6 * 60 * 60 * 1000);
const payload = { allowed_mentions: { parse: [] }, embeds: [{ title, color: 1940464, fields: fields.map(({ name, value, inline }) => ({ name, value, inline })), footer: { text: footerText(fields.length) } }] };
let discordPayload = payload;
if (pending) {
  try {
    discordPayload = typeof pending.pending_request_payload === 'string'
      ? JSON.parse(pending.pending_request_payload)
      : pending.pending_request_payload;
  } catch {
    throw new Error('Malformed pending Discord payload');
  }
  if (!discordPayload || typeof discordPayload !== 'object' || Array.isArray(discordPayload)) throw new Error('Malformed pending Discord payload');
}
let workflowRunId = '';
try {
  workflowRunId = $('Register workflow run').isExecuted
    ? $('Register workflow run').first().json.workflow_run_id
    : ($('Register sample workflow run').isExecuted
      ? $('Register sample workflow run').first().json.workflow_run_id
      : $('Register stale workflow run').first().json.workflow_run_id);
} catch {}
if (!fields.length) return [{ json: { workflow_outcome: 'no_delivery', workflow_run_id: String(workflowRunId) } }];
return [{ json: { params: [JSON.stringify({ workflow_run_id: String(workflowRunId), idempotency_key: pending?.pending_idempotency_key ?? 'transfer-digest|' + start.toISOString(), window_started_at: pending?.pending_window_started_at ?? start.toISOString(), window_ended_at: pending?.pending_window_ended_at ?? end.toISOString(), revision_ids: fields.map((field) => field.revision_id), discord_payload: discordPayload })] } }];`;
}
function mainWorkflow({ registry, prompt, schema }) {
  const registryJson = JSON.stringify(registry);
  const sampleSource = registry.find((source) => source.external_account_id === '242077026');
  if (!sampleSource) throw new Error('Adam Crafton is missing from the source registry');
  const schemaJson = JSON.stringify(schema);
  const extractionBatchParameters = { batchSize: 4 };
  const extractionHttpParameters = {
    method: 'POST', url: '={{ $env.LLM_CHAT_COMPLETIONS_URL || "http://host.docker.internal:20128/v1/chat/completions" }}', sendHeaders: true,
    headerParameters: { parameters: [
      { name: 'Authorization', value: '={{ "Bearer " + $env.LLM_API_KEY }}' },
    ] },
    sendBody: true,
    contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
  };
  const nodes = [
    node('Every six hours', 'n8n-nodes-base.scheduleTrigger', [-1120, -140], {
      rule: { interval: [{ field: 'cronExpression', expression: '0 0,6,12,18 * * *' }] },
    }, { typeVersion: 1.2 }),
    node('Daily probability decay', 'n8n-nodes-base.scheduleTrigger', [-1120, -340], {
      rule: { interval: [{ field: 'cronExpression', expression: '15 0 * * *' }] },
    }, { typeVersion: 1.2 }),
    node('Manual run', 'n8n-nodes-base.manualTrigger', [-1120, 40], {}, { typeVersion: 1 }),
    node('Manual sample run', 'n8n-nodes-base.manualTrigger', [-1120, 220], {}, { typeVersion: 1 }),
    postgresNode('Recover interrupted deliveries', [-900, -40], `UPDATE digest_deliveries SET status = 'unknown' WHERE status = 'sending' RETURNING id::text AS digest_delivery_id;`),
    postgresNode('Recover interrupted sample deliveries', [-900, 220], `UPDATE digest_deliveries SET status = 'unknown' WHERE status = 'sending' RETURNING id::text AS digest_delivery_id;`),
    postgresNode('Recover interrupted stale deliveries', [-900, -340], `UPDATE digest_deliveries SET status = 'unknown' WHERE status = 'sending' RETURNING id::text AS digest_delivery_id;`),
    postgresNode('Check stale workflow runs', [-900, -540], `
SELECT count(*)::integer AS stale_run_count,
  (count(*) > 0) AS stale_runs
FROM workflow_runs
WHERE status = 'running'
  AND started_at < CURRENT_TIMESTAMP - interval '12 hours';`),
    node('Stale workflow runs?', 'n8n-nodes-base.if', [-680, -540], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.stale_runs }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    httpNode('Send stale-run alert', [-460, -540], {
      method: 'POST', url: '={{ $env.DISCORD_ERRORS_WEBHOOK_URL + "?wait=true" }}', sendBody: true,
      contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify({ content: "Football Transfer Monitor has " + $json.stale_run_count + " workflow run(s) stuck in running for more than 12 hours." }) }}',
    }, { continueOnFail: true }),
    codeNode('Create run context', [-700, -40], `
const now = new Date();
const start = new Date(now); start.setMinutes(0, 0, 0); start.setHours(Math.floor(start.getHours() / 6) * 6);
const collectionStartedAt = now.toISOString();
const collectionCutoffAt = new Date(now.valueOf() - 6 * 60 * 60 * 1000).toISOString();
return [{ json: { params: [String($execution.id), start.toISOString(), JSON.stringify({ trigger: $execution.mode, started_at: collectionStartedAt, collection_cutoff_at: collectionCutoffAt })], logical_run_key: start.toISOString(), collection_started_at: collectionStartedAt, collection_cutoff_at: collectionCutoffAt } }];`),
    codeNode('Create sample run context', [-700, 220], `
const now = new Date();
const start = new Date(now); start.setMinutes(0, 0, 0); start.setHours(Math.floor(start.getHours() / 6) * 6);
const collectionStartedAt = now.toISOString();
const collectionCutoffAt = new Date(now.valueOf() - 6 * 60 * 60 * 1000).toISOString();
return [{ json: { params: [String($execution.id), start.toISOString(), JSON.stringify({ trigger: 'manual_sample', started_at: collectionStartedAt, collection_cutoff_at: collectionCutoffAt, sample: true })], logical_run_key: start.toISOString(), collection_started_at: collectionStartedAt, collection_cutoff_at: collectionCutoffAt } }];`),
    codeNode('Create stale recompute context', [-700, -340], `
const now = new Date();
const selected = String($env.PROBABILITY_MODE ?? '').trim().toLowerCase();
if (!['shadow', 'active'].includes(selected)) return [];
const probabilityMode = selected;
const start = new Date(now); start.setHours(0, 0, 0, 0);
return [{ json: { params: [String($execution.id), 'probability-stale|' + start.toISOString(), JSON.stringify({ trigger: 'daily_probability_decay', started_at: now.toISOString(), probability_mode: probabilityMode })], logical_run_key: 'probability-stale|' + start.toISOString(), collection_started_at: now.toISOString(), collection_cutoff_at: new Date(now.valueOf() - 6 * 60 * 60 * 1000).toISOString(), probability_mode: probabilityMode } }];`),
    postgresNode('Register workflow run', [-500, -40], runRegistrationSql()),
    postgresNode('Register sample workflow run', [-500, 220], runRegistrationSql()),
    postgresNode('Register stale workflow run', [-500, -340], runRegistrationSql()),
    postgresNode('Recompute stale probability cases', [-280, -340], `SELECT
  settle_expired_probability_v1_cases($1::text, $2::timestamptz, 100) AS settled_case_count,
  recompute_stale_probability_v1_cases($1::text, $2::timestamptz, 100) AS recomputed_case_count;`, `={{ [$('Create stale recompute context').first().json.probability_mode, $('Create stale recompute context').first().json.collection_started_at] }}`),
    codeNode('Load generated sources', [-300, -40], `
const sources = ${registryJson};
return sources.map((source) => ({ json: { source, params: [source.platform, source.external_account_id, source.username, source.display_name, source.account_type, source.is_official, source.priority_rank, source.reliability_score, source.seed_reliability, source.publisher_group_key, source.source_kind, source.is_aggregator] } }));`),
    postgresNode('Upsert source accounts', [-100, -40], sourceUpsertSql()),
    codeNode('Load sample source', [-300, 220], `
const source = ${JSON.stringify(sampleSource)};
return [{ json: { source, params: [source.platform, source.external_account_id, source.username, source.display_name, source.account_type, source.is_official, source.priority_rank, source.reliability_score, source.seed_reliability, source.publisher_group_key, source.source_kind, source.is_aggregator] } }];`),
    postgresNode('Upsert sample source account', [-100, 220], sourceUpsertSql()),
    codeNode('Select X collector', [100, -40], `
const collector = String($env.X_COLLECTOR ?? '').trim().toLowerCase();
if (collector !== 'twscrape') throw new Error('X_COLLECTOR must be explicitly set to twscrape');
return $input.all().map((item) => ({ json: { ...item.json, collector } }));`),
    codeNode('Build twscrape collect request', [280, -40], `
const sources = $input.all().map((item) => ({
  source_id: String(item.json.source_account_id),
  username: String(item.json.username),
  x_user_id: String(item.json.external_account_id),
  external_account_id: String(item.json.external_account_id),
  display_name: item.json.display_name,
  priority_rank: item.json.priority_rank,
  reliability_score: item.json.reliability_score,
  is_official: item.json.is_official,
}));
return [{ json: { sources, body: { sources: sources.map(({ source_id, username, x_user_id }) => ({ source_id, username, x_user_id })), limit: 20 } } }];`),
    httpNode('Collect 20 X posts via twscrape', [500, -40], {
      method: 'POST', url: '={{ ($env.TWSCRAPE_BASE_URL || "http://twscrape:8080") + "/collect" }}', sendBody: true,
      contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
    }, { continueOnFail: true, requestOptions: { timeout: (45 * 60 + 10) * 1000 } }),
    codeNode('Normalize twscrape posts', [720, -40], twscrapeParserCode()),
    node('Collected posts?', 'n8n-nodes-base.if', [900, -40], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.workflow_outcome !== "no_posts" }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    codeNode('Load sample collected X posts', [320, 220], `
const source = { platform: 'x', external_account_id: String($json.external_account_id), username: $json.username, display_name: $json.display_name, account_type: $json.account_type, is_official: $json.is_official, priority_rank: Number($json.priority_rank), reliability_score: Number($json.reliability_score), seed_reliability: Number($json.seed_reliability), publisher_group_key: $json.publisher_group_key, source_kind: $json.source_kind, is_aggregator: $json.is_aggregator };
const createdAt = new Date().toUTCString();
const sample = (id, content) => ({ json: { params: [source.external_account_id, id, 'https://x.com/' + source.username + '/status/' + id, content, createdAt, JSON.stringify({ id_str: id, full_text: content, created_at: createdAt }), source.username, source.display_name, source.priority_rank, source.reliability_score, source.is_official] } });
return [
  sample('999000000000000001', 'TEST DATA: Alex Example has agreed to join Test United from Test FC for EUR 25 million. Medical scheduled.'),
  sample('999000000000000002', 'TEST DATA: Jamie Sample is in advanced talks to join Example City from Sample Athletic.'),
];`),
    codeNode('Prepare processed-post Redis lookup', [900, -220], processedPostCacheLookupCode()),
    node('Processed-post Redis cache enabled?', 'n8n-nodes-base.if', [1120, -220], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.redis_lookup === true }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    httpNode('Lookup processed-posts via Upstash', [1340, -380], {
      method: 'POST', url: '={{ $json.rest_url + "/pipeline" }}', sendHeaders: true,
      headerParameters: { parameters: [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Authorization', value: '={{ "Bearer " + $env.UPSTASH_REDIS_REST_TOKEN }}' },
      ] },
      sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.commands) }}',
    }, { continueOnFail: true, requestOptions: { timeout: 5000 } }),
    codeNode('Filter processed-post Redis hits', [1560, -380], processedPostCacheFilterCode()),
    node('Posts remain after cache?', 'n8n-nodes-base.if', [1780, -380], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.workflow_outcome !== "all_posts_processed" }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    codeNode('Bypass processed-post Redis cache', [1340, -120], processedPostCacheBypassCode()),
    postgresNode('Persist raw posts', [760, -40], rawPostUpsertSql()),
    codeNode('Build extraction request', [980, -40], `
const prompt = ${JSON.stringify(prompt)};
const schema = ${schemaJson};
const selectedProbabilityMode = String($env.PROBABILITY_MODE ?? '').trim().toLowerCase();
const probabilityMode = ['shadow', 'active'].includes(selectedProbabilityMode) ? selectedProbabilityMode : 'off';
const runContext = $('Create run context').isExecuted
  ? $('Create run context').first().json
  : $('Create sample run context').first().json;
const workflowRunId = $('Register workflow run').isExecuted
  ? $('Register workflow run').first().json.workflow_run_id
  : $('Register sample workflow run').first().json.workflow_run_id;
return $input.all().map((item) => ({ json: {
  raw_post_id: item.json.raw_post_id, external_post_id: item.json.external_post_id, post_url: item.json.post_url, posted_at: item.json.posted_at,
  workflow_run_id: workflowRunId,
  evaluated_at: runContext.collection_started_at,
  probability_mode: probabilityMode,
  source: { external_account_id: item.json.external_account_id, username: item.json.username, display_name: item.json.display_name, priority_rank: Number(item.json.priority_rank), reliability_score: Number(item.json.reliability_score), seed_reliability: Number(item.json.seed_reliability), publisher_group_key: item.json.publisher_group_key, source_kind: item.json.source_kind, is_aggregator: item.json.is_aggregator, is_official: item.json.is_official },
  body: { model: 'transfers-n8n', temperature: 0, max_tokens: 2048, stream: false, messages: [{ role: 'system', content: prompt + '\\n\\nReturn only raw JSON with no markdown fences that conforms exactly to this JSON Schema:\\n' + JSON.stringify(schema) }, { role: 'user', content: ${extractionUserContent} }], response_format: { type: 'json_object' } }
} }));`),
    node('Batch extraction requests', 'n8n-nodes-base.splitInBatches', [1110, -180], extractionBatchParameters, { typeVersion: 3 }),
    httpNode('Extract via LLM', [1200, -40], extractionHttpParameters, { continueOnFail: true, retryOnFail: true, maxTries: 3, waitBetweenTries: 1000 }),
    codeNode('Validate extraction response', [1420, -40], extractionParseCode({ forMonitor: true, retryK2: true })),
    codeNode('Prepare local Qwen retries', [1420, 200], `
const retries = $input.all().flatMap(({ json }, index) => json.retry_request
  ? [{ json: json.retry_request, pairedItem: { item: index } }]
  : []);
return retries.length ? retries : [{ json: {} }];`),
    node('Retry K2 extraction?', 'n8n-nodes-base.if', [1640, 200], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.raw_post_id !== undefined }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    node('Batch local Qwen retries', 'n8n-nodes-base.splitInBatches', [1840, 540], extractionBatchParameters, { typeVersion: 3 }),
    httpNode('Retry extraction via local Qwen', [1860, 400], extractionHttpParameters, { continueOnFail: true }),
    codeNode('Validate local Qwen retry', [2080, 400], extractionParseCode({ forMonitor: true, requestsNode: 'Prepare local Qwen retries' })),
    codeNode('Finalize extraction responses', [2300, 400], `
const retries = new Map();
for (const { json } of $input.all()) {
  const id = json.report?.raw_post_id ?? json.raw_post_id ?? json.params?.[0];
  if (id === undefined) continue;
  const reports = retries.get(id) ?? [];
  reports.push({ json });
  retries.set(id, reports);
}
const outcomes = $('Validate extraction response').all().flatMap(({ json }) => {
  const { retry_request, ...original } = json;
  return retry_request && retries.has(retry_request.raw_post_id)
    ? retries.get(retry_request.raw_post_id)
    : [{ json: original }];
});
const allFailed = outcomes.length === $('Build extraction request').all().length
  && outcomes.every(({ json }) => !json.valid);
for (const { json } of outcomes) {
  if (!json.valid) json.params = [...json.params.slice(0, 8), allFailed];
}
return outcomes;`),
    node('Extraction response valid', 'n8n-nodes-base.if', [1640, -40], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.valid }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    postgresNode('Record extraction failure', [1640, 160], extractionFailureSql()),
    node('Transfer related', 'n8n-nodes-base.if', [1860, -100], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ !$json.ignored }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    postgresNode('Mark non-transfer ignored', [1860, 80], `UPDATE raw_posts SET processing_state = 'ignored', classified_at = CURRENT_TIMESTAMP WHERE id = $1::bigint RETURNING id::text AS raw_post_id, external_post_id::text AS external_post_id;`),
    codeNode('Prepare ignored processed-post Redis write', [2080, 80], processedPostCacheSetPrepareCode('ignored')),
    node('Ignored processed-post Redis cache enabled?', 'n8n-nodes-base.if', [2300, 80], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.redis_write === true }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    httpNode('Store ignored processed-post markers via Upstash', [2520, 80], processedPostCacheSetHttpParameters(), { continueOnFail: true, requestOptions: { timeout: 5000 } }),
    codeNode('Mark ignored outcome', [2740, 80], `
return [{ json: { workflow_outcome: 'ignored' } }];`),
    codeNode('Merge extracted reports', [2080, -180], mergeCode()),
    node('Merged report payload?', 'n8n-nodes-base.if', [2300, -180], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.workflow_outcome === "merged_report" }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    postgresNode('Persist merged reports and revisions', [2300, -180], mergeReportSql(), undefined, { typeVersion: 2.6 }),
    codeNode('Prepare merged processed-post Redis write', [2520, -380], processedPostCacheSetPrepareCode('merged')),
    node('Merged processed-post Redis cache enabled?', 'n8n-nodes-base.if', [2740, -380], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.redis_write === true }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    httpNode('Store merged processed-post markers via Upstash', [2960, -380], processedPostCacheSetHttpParameters(), { continueOnFail: true, requestOptions: { timeout: 5000 } }),
    codeNode('Resume merged processing after Redis', [3180, -380], processedPostCacheResumeCode()),
    node('Merge workflow outcomes', 'n8n-nodes-base.merge', [3400, -380], { mode: 'append', numberInputs: 3 }, { typeVersion: 3.2 }),
    codeNode('Route workflow outcomes', [3620, -380], `
const outcomes = $input.all();
if (outcomes.some((item) => item.json.all_extractions_failed === true)) {
  const classes = [...new Set(outcomes.map((item) => item.json.error_class))];
  throw new Error('All ' + outcomes.length + ' LLM extractions failed (' + classes.join(', ') + '). See recorded extraction failures.');
}
const reports = outcomes.filter((item) => item.json?.workflow_outcome === 'merged_report');
return reports.length ? reports : [{ json: { workflow_outcome: 'no_merged_reports' } }];`),
    node('Merged reports ready?', 'n8n-nodes-base.if', [3840, -380], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.workflow_outcome === "merged_report" }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    codeNode('Prepare preferred source reset', [2520, -180], `
return $input.all().map((item) => {
  const reportId = String(item.json.transfer_report_id ?? '');
  const rawPostId = String(item.json.preferred_raw_post_id ?? '');
  if (!/^\\d+$/.test(reportId) || !/^\\d+$/.test(rawPostId)) throw new Error('Missing merged report preferred-source metadata');
  return { json: { params: [reportId, rawPostId] } };
});`),
    postgresNode('Clear preferred report source', [2740, -180], `
WITH cleared AS (
  UPDATE transfer_report_sources
  SET is_preferred = false
  WHERE transfer_report_id = $1::bigint AND is_preferred
  RETURNING 1
)
SELECT $1::text AS transfer_report_id, $2::text AS preferred_raw_post_id
FROM (SELECT count(*) FROM cleared) AS completed;`),
    postgresNode('Set preferred report source', [2960, -180], `
UPDATE transfer_report_sources
SET is_preferred = true
WHERE transfer_report_id = $1::bigint AND raw_post_id = $2::bigint
RETURNING $1::text AS transfer_report_id, $2::text AS preferred_raw_post_id;`, '={{ [$json.transfer_report_id, $json.preferred_raw_post_id] }}'),
    codeNode('Prepare enrichment batch query', [3180, -180], prepareEnrichmentBatchCode()),
    node('Enrichment enabled?', 'n8n-nodes-base.if', [3400, -180], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.mode !== "off" }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    postgresNode('Load player enrichment contexts', [3620, -340], enrichmentContextSql(), undefined, { continueOnFail: true }),
    codeNode('Build soccerdata enrichment request', [3840, -340], buildEnrichmentRequestCode()),
    node('Refresh required?', 'n8n-nodes-base.if', [4060, -340], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.refresh_required === true }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    httpNode('Enrich players via soccerdata', [4280, -500], {
      method: 'POST',
      url: '={{ ($env.SOFASCORE_ENRICHMENT_BASE_URL || "http://sofascore-enrichment:8080") + "/v1/enrich" }}',
      sendBody: true,
      contentType: 'json',
      specifyBody: 'json',
      jsonBody: '={{ JSON.stringify($json.request) }}',
    }, { continueOnFail: true, requestOptions: { timeout: 85000 } }),
    codeNode('Normalize soccerdata enrichment result', [4500, -500], normalizeEnrichmentCode()),
    postgresNode('Persist soccerdata enrichment result', [4720, -500], persistEnrichmentSql(), undefined, { continueOnFail: true }),
    codeNode('Prepare digest candidates query', [4940, -180], `
const context = $('Create run context').isExecuted
  ? $('Create run context').first().json
  : ($('Create sample run context').isExecuted ? $('Create sample run context').first().json : $('Create stale recompute context').first().json);
const selectedProbability = String($env.PROBABILITY_MODE ?? '').trim().toLowerCase();
const probabilityMode = ['shadow', 'active'].includes(selectedProbability) ? selectedProbability : 'off';
const selectedEnrichment = String($env.PLAYER_ENRICHMENT_MODE ?? 'off').trim().toLowerCase();
const enrichmentMode = ['shadow', 'active'].includes(selectedEnrichment) ? selectedEnrichment : 'off';
return [{ json: { params: [context.collection_cutoff_at, context.collection_started_at, probabilityMode, enrichmentMode] } }];`),
    postgresNode('Find undelivered revisions', [5160, -180], candidatesSql()),
    codeNode('Build bounded Discord digest', [5380, -180], digestCode()),
    node('Digest has content?', 'n8n-nodes-base.if', [5600, -180], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.workflow_outcome !== "no_delivery" }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    postgresNode('Reserve digest before delivery', [5600, -180], reserveDigestSql()),
    node('Digest reserved', 'n8n-nodes-base.if', [5820, -180], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ !!$json.digest_delivery_id }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    codeNode('Build Discord delivery request', [6040, -260], `
const payload = typeof $json.request_payload === 'string'
  ? JSON.parse($json.request_payload)
  : $json.request_payload;
if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Malformed reserved Discord payload');
return [{ json: { digest_delivery_id: $json.digest_delivery_id, body: payload } }];`),
    httpNode('Send Discord digest once', [6260, -260], {
      method: 'POST', url: '={{ $env.DISCORD_TRANSFERS_WEBHOOK_URL + "?wait=true" }}', sendBody: true,
      contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
    }, { continueOnFail: true }),
    codeNode('Prepare delivery finalization', [6480, -260], `
const request = $('Build Discord delivery request').first().json;
const response = $json.body ?? $json;
const status = Number($json.statusCode ?? $json.status ?? 0);
const workflowRunId = $('Register workflow run').isExecuted
  ? $('Register workflow run').first().json.workflow_run_id
  : ($('Register sample workflow run').isExecuted ? $('Register sample workflow run').first().json.workflow_run_id : $('Register stale workflow run').first().json.workflow_run_id);
return [{ json: { params: [request.digest_delivery_id, status, String(response?.id ?? ''), JSON.stringify(response ?? {}), workflowRunId] } }];`),
    postgresNode('Finalize delivery and run', [6700, -260], `${finalizeDeliverySql()}\nUPDATE workflow_runs SET status = 'succeeded', finished_at = CURRENT_TIMESTAMP WHERE id = $5::bigint;`),
    postgresNode('Complete workflow run without delivery', [5820, 20], completeRunWithoutDeliverySql(), '={{ [$json.workflow_run_id] }}'),
  ];
  const connections = {
    'Every six hours': { main: [[
      { node: 'Recover interrupted deliveries', type: 'main', index: 0 },
      { node: 'Check stale workflow runs', type: 'main', index: 0 },
    ]] },
    'Daily probability decay': { main: [[{ node: 'Recover interrupted stale deliveries', type: 'main', index: 0 }]] },
    'Manual run': { main: [[{ node: 'Recover interrupted deliveries', type: 'main', index: 0 }]] },
    'Manual sample run': { main: [[{ node: 'Recover interrupted sample deliveries', type: 'main', index: 0 }]] },
    'Recover interrupted deliveries': { main: [[{ node: 'Create run context', type: 'main', index: 0 }]] },
    'Recover interrupted sample deliveries': { main: [[{ node: 'Create sample run context', type: 'main', index: 0 }]] },
    'Recover interrupted stale deliveries': { main: [[{ node: 'Create stale recompute context', type: 'main', index: 0 }]] },
    'Check stale workflow runs': { main: [[{ node: 'Stale workflow runs?', type: 'main', index: 0 }]] },
    'Stale workflow runs?': { main: [[{ node: 'Send stale-run alert', type: 'main', index: 0 }], []] },
    'Create run context': { main: [[{ node: 'Register workflow run', type: 'main', index: 0 }]] },
    'Create sample run context': { main: [[{ node: 'Register sample workflow run', type: 'main', index: 0 }]] },
    'Create stale recompute context': { main: [[{ node: 'Register stale workflow run', type: 'main', index: 0 }]] },
    'Register workflow run': { main: [[{ node: 'Load generated sources', type: 'main', index: 0 }]] },
    'Register sample workflow run': { main: [[{ node: 'Load sample source', type: 'main', index: 0 }]] },
    'Register stale workflow run': { main: [[{ node: 'Recompute stale probability cases', type: 'main', index: 0 }]] },
    'Recompute stale probability cases': { main: [[{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Load generated sources': { main: [[{ node: 'Upsert source accounts', type: 'main', index: 0 }]] },
    'Load sample source': { main: [[{ node: 'Upsert sample source account', type: 'main', index: 0 }]] },
    'Upsert source accounts': { main: [[{ node: 'Select X collector', type: 'main', index: 0 }]] },
    'Upsert sample source account': { main: [[{ node: 'Load sample collected X posts', type: 'main', index: 0 }]] },
    'Select X collector': { main: [[{ node: 'Build twscrape collect request', type: 'main', index: 0 }]] },
    'Build twscrape collect request': { main: [[{ node: 'Collect 20 X posts via twscrape', type: 'main', index: 0 }]] },
    'Collect 20 X posts via twscrape': { main: [[{ node: 'Normalize twscrape posts', type: 'main', index: 0 }]] },
    'Normalize twscrape posts': { main: [[{ node: 'Collected posts?', type: 'main', index: 0 }]] },
    'Collected posts?': { main: [[{ node: 'Prepare processed-post Redis lookup', type: 'main', index: 0 }], [{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Prepare processed-post Redis lookup': { main: [[{ node: 'Processed-post Redis cache enabled?', type: 'main', index: 0 }]] },
    'Processed-post Redis cache enabled?': { main: [[{ node: 'Lookup processed-posts via Upstash', type: 'main', index: 0 }], [{ node: 'Bypass processed-post Redis cache', type: 'main', index: 0 }]] },
    'Lookup processed-posts via Upstash': { main: [[{ node: 'Filter processed-post Redis hits', type: 'main', index: 0 }]] },
    'Filter processed-post Redis hits': { main: [[{ node: 'Posts remain after cache?', type: 'main', index: 0 }]] },
    'Posts remain after cache?': { main: [[{ node: 'Persist raw posts', type: 'main', index: 0 }], [{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Bypass processed-post Redis cache': { main: [[{ node: 'Persist raw posts', type: 'main', index: 0 }]] },
    'Load sample collected X posts': { main: [[{ node: 'Persist raw posts', type: 'main', index: 0 }]] },
    'Persist raw posts': { main: [[{ node: 'Build extraction request', type: 'main', index: 0 }]] },
    'Build extraction request': { main: [[{ node: 'Batch extraction requests', type: 'main', index: 0 }]] },
    'Batch extraction requests': { main: [[{ node: 'Validate extraction response', type: 'main', index: 0 }], [{ node: 'Extract via LLM', type: 'main', index: 0 }]] },
    'Extract via LLM': { main: [[{ node: 'Batch extraction requests', type: 'main', index: 0 }]] },
    'Validate extraction response': { main: [[{ node: 'Prepare local Qwen retries', type: 'main', index: 0 }]] },
    'Prepare local Qwen retries': { main: [[{ node: 'Retry K2 extraction?', type: 'main', index: 0 }]] },
    'Retry K2 extraction?': { main: [[{ node: 'Batch local Qwen retries', type: 'main', index: 0 }], [{ node: 'Finalize extraction responses', type: 'main', index: 0 }]] },
    'Batch local Qwen retries': { main: [[{ node: 'Validate local Qwen retry', type: 'main', index: 0 }], [{ node: 'Retry extraction via local Qwen', type: 'main', index: 0 }]] },
    'Retry extraction via local Qwen': { main: [[{ node: 'Batch local Qwen retries', type: 'main', index: 0 }]] },
    'Validate local Qwen retry': { main: [[{ node: 'Finalize extraction responses', type: 'main', index: 0 }]] },
    'Finalize extraction responses': { main: [[{ node: 'Extraction response valid', type: 'main', index: 0 }]] },
    'Extraction response valid': { main: [[{ node: 'Transfer related', type: 'main', index: 0 }], [{ node: 'Record extraction failure', type: 'main', index: 0 }]] },
    'Transfer related': { main: [[{ node: 'Merge extracted reports', type: 'main', index: 0 }], [{ node: 'Mark non-transfer ignored', type: 'main', index: 0 }]] },
    'Mark non-transfer ignored': { main: [[{ node: 'Prepare ignored processed-post Redis write', type: 'main', index: 0 }]] },
    'Prepare ignored processed-post Redis write': { main: [[{ node: 'Ignored processed-post Redis cache enabled?', type: 'main', index: 0 }]] },
    'Ignored processed-post Redis cache enabled?': { main: [[{ node: 'Store ignored processed-post markers via Upstash', type: 'main', index: 0 }], [{ node: 'Mark ignored outcome', type: 'main', index: 0 }]] },
    'Store ignored processed-post markers via Upstash': { main: [[{ node: 'Mark ignored outcome', type: 'main', index: 0 }]] },
    'Mark ignored outcome': { main: [[{ node: 'Merge workflow outcomes', type: 'main', index: 1 }]] },
    'Merge extracted reports': { main: [[{ node: 'Merged report payload?', type: 'main', index: 0 }]] },
    'Merged report payload?': { main: [[{ node: 'Persist merged reports and revisions', type: 'main', index: 0 }], [{ node: 'Merge workflow outcomes', type: 'main', index: 0 }]] },
    'Persist merged reports and revisions': { main: [[{ node: 'Prepare merged processed-post Redis write', type: 'main', index: 0 }]] },
    'Prepare merged processed-post Redis write': { main: [[{ node: 'Merged processed-post Redis cache enabled?', type: 'main', index: 0 }]] },
    'Merged processed-post Redis cache enabled?': { main: [[{ node: 'Store merged processed-post markers via Upstash', type: 'main', index: 0 }], [{ node: 'Resume merged processing after Redis', type: 'main', index: 0 }]] },
    'Store merged processed-post markers via Upstash': { main: [[{ node: 'Resume merged processing after Redis', type: 'main', index: 0 }]] },
    'Resume merged processing after Redis': { main: [[{ node: 'Merge workflow outcomes', type: 'main', index: 0 }]] },
    'Record extraction failure': { main: [[{ node: 'Merge workflow outcomes', type: 'main', index: 2 }]] },
    'Merge workflow outcomes': { main: [[{ node: 'Route workflow outcomes', type: 'main', index: 0 }]] },
    'Route workflow outcomes': { main: [[{ node: 'Merged reports ready?', type: 'main', index: 0 }]] },
    'Merged reports ready?': { main: [[{ node: 'Prepare preferred source reset', type: 'main', index: 0 }], [{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Prepare preferred source reset': { main: [[{ node: 'Clear preferred report source', type: 'main', index: 0 }]] },
    'Clear preferred report source': { main: [[{ node: 'Set preferred report source', type: 'main', index: 0 }]] },
    'Set preferred report source': { main: [[{ node: 'Prepare enrichment batch query', type: 'main', index: 0 }]] },
    'Prepare enrichment batch query': { main: [[{ node: 'Enrichment enabled?', type: 'main', index: 0 }]] },
    'Enrichment enabled?': { main: [[{ node: 'Load player enrichment contexts', type: 'main', index: 0 }], [{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Load player enrichment contexts': { main: [[{ node: 'Build soccerdata enrichment request', type: 'main', index: 0 }]] },
    'Build soccerdata enrichment request': { main: [[{ node: 'Refresh required?', type: 'main', index: 0 }]] },
    'Refresh required?': { main: [[{ node: 'Enrich players via soccerdata', type: 'main', index: 0 }], [{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Enrich players via soccerdata': { main: [[{ node: 'Normalize soccerdata enrichment result', type: 'main', index: 0 }]] },
    'Normalize soccerdata enrichment result': { main: [[{ node: 'Persist soccerdata enrichment result', type: 'main', index: 0 }]] },
    'Persist soccerdata enrichment result': { main: [[{ node: 'Prepare digest candidates query', type: 'main', index: 0 }]] },
    'Prepare digest candidates query': { main: [[{ node: 'Find undelivered revisions', type: 'main', index: 0 }]] },
    'Find undelivered revisions': { main: [[{ node: 'Build bounded Discord digest', type: 'main', index: 0 }]] },
    'Build bounded Discord digest': { main: [[{ node: 'Digest has content?', type: 'main', index: 0 }]] },
    'Digest has content?': { main: [[{ node: 'Reserve digest before delivery', type: 'main', index: 0 }], [{ node: 'Complete workflow run without delivery', type: 'main', index: 0 }]] },
    'Reserve digest before delivery': { main: [[{ node: 'Digest reserved', type: 'main', index: 0 }]] },
    'Digest reserved': { main: [[{ node: 'Build Discord delivery request', type: 'main', index: 0 }], [{ node: 'Complete workflow run without delivery', type: 'main', index: 0 }]] },
    'Build Discord delivery request': { main: [[{ node: 'Send Discord digest once', type: 'main', index: 0 }]] },
    'Send Discord digest once': { main: [[{ node: 'Prepare delivery finalization', type: 'main', index: 0 }]] },
    'Prepare delivery finalization': { main: [[{ node: 'Finalize delivery and run', type: 'main', index: 0 }]] },
  };
  return {
    id: 'football-transfer-monitor',
    name: 'Football Transfer Monitor',
    nodes,
    pinData: {},
    connections,
    active: false,
    settings: { executionOrder: 'v1', timezone: 'Asia/Ho_Chi_Minh', errorWorkflow: errorWorkflowId },
    versionId: '2.31.6',
    meta: { templateCredsSetupCompleted: false, instanceId: 'generated-without-secrets' },
    tags: [],
  };
}

function backfillPayloadCode() {
  return `
${runtimeHelpers()}
const requests = new Map($('Build backfill extraction request').all().map((item) => [String(item.json.raw_post_id), item.json]));
const grouped = new Map();
for (const item of $input.all()) {
  const rawPostId = String(item.json.raw_post_id ?? item.json.report?.raw_post_id ?? '');
  if (!/^\\d+$/.test(rawPostId)) throw new Error('Missing backfill raw-post identifier');
  const group = grouped.get(rawPostId) ?? { ignored: false, reports: [] };
  group.ignored ||= item.json.ignored === true;
  if (item.json.report) group.reports.push(canonicalizeReport(item.json.report));
  grouped.set(rawPostId, group);
}
const outputs = [];
for (const [rawPostId, group] of grouped) {
  const request = requests.get(rawPostId);
  if (!request) throw new Error('Missing backfill request metadata for raw post ' + rawPostId);
  const reports = group.ignored ? [] : propagateConnectedDigestWorthiness(group.reports);
  const payloads = reports.map((report) => {
    const dedupe_key = key(report);
    const normalizedEvidence = report.normalized_evidence;
    return {
      ...report,
      contract_expires_on: report.contract_expires_on?.length === 10 ? report.contract_expires_on : null,
      dedupe_key,
      player_identity_key: normalize(report.player_name).replace(/\\s/g, '-'),
      normalized_player_name: normalize(report.player_name),
      extraction_confidence: report.extraction_confidence,
      first_reported_at: report.posted_at,
      last_reported_at: report.posted_at,
      normalized_data: {
        former_club_name: report.former_club_name ?? null,
        reported_name_key: unicodeKey(report.player_name),
        current_club_key: namedKey(report.current_club_name),
        destination_club_key: namedKey(report.destination_club_name),
      },
      evaluated_at: request.evaluation_time,
      probability_mode: 'shadow',
      sources: [{
        raw_post_id: rawPostId,
        posted_at: report.posted_at,
        post_url: report.post_url,
        source: report.source,
        report_ordinal: report.report_ordinal,
        extraction_schema_version: 'llm-evidence-v1',
        ...normalizedEvidence,
        normalized_evidence: normalizedEvidence,
      }],
    };
  });
  outputs.push({ json: { params: [rawPostId, 'llm-evidence-v1', String($execution.id), request.evaluation_time, JSON.stringify(payloads)] } });
}
return outputs;`;
}

function probabilityBackfillWorkflow({ prompt, schema }) {
  const schemaJson = JSON.stringify(schema);
  const validateCode = extractionParseCode()
    .replace("$('Build extraction request').all()", "$('Build backfill extraction request').all()")
    .replace("if (!parsed.transfer_related) return", "if (!parsed.transfer_related || parsed.reports.length === 0) return");
  const nodes = [
    node('Manual shadow backfill', 'n8n-nodes-base.manualTrigger', [-900, 0], {}, { typeVersion: 1 }),
    codeNode('Prepare shadow backfill', [-680, 0], `
const selected = String($env.PROBABILITY_MODE ?? '').trim();
if (selected !== 'shadow') return [];
const evaluationTime = new Date().toISOString();
return [{ json: { params: ['shadow', evaluationTime, String($execution.id), 'llm-evidence-v1'], evaluation_time: evaluationTime } }];`),
    postgresNode('Claim replay batch', [-460, 0], `
SELECT claim.*, post.raw_payload #>> '{official_announcement,text}' AS official_announcement_text
FROM claim_probability_backfill(
  $1::text, $2::timestamptz, $3::text, $4::text, 100, interval '15 minutes'
) AS claim JOIN raw_posts AS post ON post.id = claim.raw_post_id;`),
    codeNode('Build backfill extraction request', [-240, 0], `
const prompt = ${JSON.stringify(prompt)};
const schema = ${schemaJson};
return $input.all().map((item) => ({ json: {
  raw_post_id: String(item.json.raw_post_id), external_post_id: String(item.json.external_post_id),
  post_url: item.json.post_url, posted_at: item.json.posted_at, evaluation_time: item.json.evaluation_time,
  evaluated_at: item.json.evaluation_time, probability_mode: 'shadow',
  source: {
    external_account_id: item.json.external_account_id, username: item.json.username,
    display_name: item.json.display_name, priority_rank: Number(item.json.priority_rank),
    reliability_score: Number(item.json.reliability_score), seed_reliability: Number(item.json.seed_reliability),
    publisher_group_key: item.json.publisher_group_key, source_kind: item.json.source_kind,
    is_aggregator: item.json.is_aggregator, is_official: item.json.is_official,
  },
  body: { model: 'transfers-n8n', temperature: 0, max_tokens: 2048, stream: false, messages: [
    { role: 'system', content: prompt + '\\n\\nReturn only raw JSON with no markdown fences that conforms exactly to this JSON Schema:\\n' + JSON.stringify(schema) }, { role: 'user', content: ${extractionUserContent} },
  ], response_format: { type: 'json_object' } },
} }));`),
    httpNode('Re-extract via LLM', [-20, 0], {
      method: 'POST', url: '={{ $env.LLM_CHAT_COMPLETIONS_URL || "http://host.docker.internal:20128/v1/chat/completions" }}',
      sendHeaders: true,
      headerParameters: { parameters: [
        { name: 'Authorization', value: '={{ "Bearer " + $env.LLM_API_KEY }}' },
      ] },
      sendBody: true, contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}',
    }, { continueOnFail: true, retryOnFail: true, maxTries: 3, waitBetweenTries: 1000 }),
    codeNode('Validate backfill extraction response', [200, 0], validateCode),
    node('Backfill Extraction response valid', 'n8n-nodes-base.if', [420, 0], { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' }, conditions: [{ leftValue: '={{ $json.valid }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' } }, { typeVersion: 2.2 }),
    codeNode('Build shadow report payloads', [640, -100], backfillPayloadCode()),
    postgresNode('Persist shadow results', [860, -100], `
SELECT complete_probability_backfill(
  $1::bigint, $2::text, $3::text, $4::timestamptz, $5::jsonb
)::text AS raw_post_id;`),
    codeNode('Prepare failed replay release', [640, 120], `
return $input.all().map((item) => ({ json: { params: [
  String(item.json.params?.[0] ?? ''),
  'llm-evidence-v1',
  String($execution.id),
  String(item.json.params?.[2] ?? 'Malformed or schema-invalid LLM response'),
] } }));`),
    postgresNode('Release failed claim', [860, 120], `
SELECT fail_probability_backfill_claim(
  $1::bigint, $2::text, $3::text, $4::text
)::text AS raw_post_id;`),
    codeNode('Aggregate replay outcomes', [1080, 0], `
return [{ json: { params: [String($execution.id), 'llm-evidence-v1'] } }];`),
    postgresNode('Build deterministic audit', [1300, 0], `
SELECT audit FROM probability_backfill_audit($1::text, $2::text);`),
  ];
  return {
    id: 'football-transfer-probability-backfill',
    name: 'Football Transfer Probability Backfill',
    nodes,
    pinData: {},
    connections: {
      'Manual shadow backfill': { main: [[{ node: 'Prepare shadow backfill', type: 'main', index: 0 }]] },
      'Prepare shadow backfill': { main: [[{ node: 'Claim replay batch', type: 'main', index: 0 }]] },
      'Claim replay batch': { main: [[{ node: 'Build backfill extraction request', type: 'main', index: 0 }]] },
      'Build backfill extraction request': { main: [[{ node: 'Re-extract via LLM', type: 'main', index: 0 }]] },
      'Re-extract via LLM': { main: [[{ node: 'Validate backfill extraction response', type: 'main', index: 0 }]] },
      'Validate backfill extraction response': { main: [[{ node: 'Backfill Extraction response valid', type: 'main', index: 0 }]] },
      'Backfill Extraction response valid': { main: [[{ node: 'Build shadow report payloads', type: 'main', index: 0 }], [{ node: 'Prepare failed replay release', type: 'main', index: 0 }]] },
      'Build shadow report payloads': { main: [[{ node: 'Persist shadow results', type: 'main', index: 0 }]] },
      'Persist shadow results': { main: [[{ node: 'Aggregate replay outcomes', type: 'main', index: 0 }]] },
      'Prepare failed replay release': { main: [[{ node: 'Release failed claim', type: 'main', index: 0 }]] },
      'Release failed claim': { main: [[{ node: 'Aggregate replay outcomes', type: 'main', index: 0 }]] },
      'Aggregate replay outcomes': { main: [[{ node: 'Build deterministic audit', type: 'main', index: 0 }]] },
    },
    active: false,
    settings: { executionOrder: 'v1', timezone: 'Asia/Ho_Chi_Minh' },
    versionId: '1.0.0',
    meta: { templateCredsSetupCompleted: false, instanceId: 'generated-without-secrets' },
    tags: [],
  };
}

function errorWorkflow() {
  const nodes = [
    node('Workflow error trigger', 'n8n-nodes-base.errorTrigger', [-440, 0], {}, { typeVersion: 1 }),
    codeNode('Prepare failure record', [-220, 0], `
const execution = $json.execution ?? {};
const error = $json.execution?.error ?? $json.error ?? {};
const executionId = String(execution.id ?? '');
const errorClass = String(error.name ?? 'WorkflowError');
const errorMessage = String(error.message ?? 'Unknown workflow error');
const fingerprint = (executionId || 'unknown') + '|' + errorMessage;
return [{ json: { params: [executionId, 'workflow_error', fingerprint, errorClass, errorMessage, JSON.stringify($json)] } }];`),
    postgresNode('Upsert workflow failure', [0, 0], `
WITH run AS (
  UPDATE workflow_runs
  SET status = 'failed', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
  WHERE workflow_name = 'football-transfer-monitor'
    AND external_execution_id = $1
    AND status IN ('running', 'failed')
  RETURNING id
), failure AS (
  INSERT INTO failures (workflow_run_id, operation_name, error_fingerprint, error_class, error_message, details)
  SELECT (SELECT id FROM run), $2, $3, $4, $5, $6::jsonb
  ON CONFLICT (workflow_run_id, operation_name, error_fingerprint) DO UPDATE
  SET occurrences = failures.occurrences + 1, last_seen_at = CURRENT_TIMESTAMP,
      error_message = EXCLUDED.error_message, details = EXCLUDED.details
  RETURNING id
)
SELECT failure.id::text AS failure_id, (SELECT id::text FROM run) AS workflow_run_id
FROM failure;`),
    httpNode('Send error webhook', [220, 0], {
      method: 'POST', url: '={{ $env.DISCORD_ERRORS_WEBHOOK_URL + "?wait=true" }}', sendBody: true,
      contentType: 'json', specifyBody: 'json', jsonBody: '={{ JSON.stringify({ content: "Football Transfer Monitor failed. Check n8n execution logs." }) }}',
    }, { continueOnFail: true }),
  ];
  return {
    id: errorWorkflowId,
    name: 'Football Transfer Monitor Errors', nodes, pinData: {}, active: false,
    connections: {
      'Workflow error trigger': { main: [[{ node: 'Prepare failure record', type: 'main', index: 0 }]] },
      'Prepare failure record': { main: [[{ node: 'Upsert workflow failure', type: 'main', index: 0 }]] },
      'Upsert workflow failure': { main: [[{ node: 'Send error webhook', type: 'main', index: 0 }]] },
    },
    settings: { executionOrder: 'v1', timezone: 'Asia/Ho_Chi_Minh' }, versionId: '2.31.6', tags: [],
  };
}

async function sameFile(path, content) {
  try { return await readFile(path, 'utf8') === content; } catch { return false; }
}

async function extractionPromptWithWomensBlacklist(prompt) {
  const names = (await readFile(womensBlacklistPath, 'utf8'))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const uniqueNames = [...new Set(names)];
  const siblings = entityAliases.sibling_groups.map((group) => `- ${group.join(' / ')}`).join('\n');
  const commonSurnames = entityAliases.common_surnames.map((surname) => `- ${surname}`).join('\n');
  const guidance = `Women's-football blacklist:\n${uniqueNames.map((name) => `- ${name}`).join('\n')}\n\nIf a post names any player on this blacklist, including a case or diacritic variant, return {"transfer_related":false,"reports":[]}.\n\nKnown football siblings:\n${siblings}\n\nWhen a post uses a surname shared by listed siblings, use the full player name only when the post context identifies that sibling. Do not merge siblings or guess between them.\n\nNormalized common football surnames:\n${commonSurnames}\n\nFor a listed surname, preserve any first or given name stated in the post. Never invent a missing first name, and never reorder a surname-first name. The downstream JavaScript filter is authoritative for digest identity conflicts.`;
  return prompt.trim().replace('{{entity_guidance}}', () => guidance);
}

async function main() {
  const check = process.argv.includes('--check');
  const [registry, aliases] = await Promise.all([
    loadSourceRegistry(resolve(root, 'docs/journalist_list.md')),
    loadEntityAliases(entityAliasesPath),
  ]);
  entityAliases = aliases;
  const prompt = await extractionPromptWithWomensBlacklist(await readFile(resolve(here, 'extraction-system-prompt.md'), 'utf8'));
  const schema = JSON.parse(await readFile(resolve(here, 'extraction-response-schema.json'), 'utf8'));
  const files = [
    [outputPath, `${JSON.stringify(mainWorkflow({ registry, prompt, schema }), null, 2)}\n`],
    [errorOutputPath, `${JSON.stringify(errorWorkflow(), null, 2)}\n`],
    [backfillOutputPath, `${JSON.stringify(probabilityBackfillWorkflow({ prompt, schema }), null, 2)}\n`],
  ];
  const stale = [];
  for (const [path, content] of files) {
    if (check) {
      if (!await sameFile(path, content)) stale.push(path);
    } else {
      await writeFile(path, content);
    }
  }
  if (stale.length) throw new Error(`Generated workflow files are stale: ${stale.join(', ')}. Run node workflow/build-workflows.mjs`);
  process.stdout.write(`${check ? 'Checked' : 'Generated'} ${registry.length} sources and ${files.length} workflow files.\n`);
}

await main();
