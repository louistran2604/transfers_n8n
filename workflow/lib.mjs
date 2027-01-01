import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const CLASSIFICATIONS = Object.freeze([
  'official_confirmed',
  'advanced_negotiations',
  'rumor',
  'rejected_failed',
  'contract_renewal',
  'loan',
]);

export const MOVE_TYPES = Object.freeze(['permanent', 'loan', 'unknown']);
export const MEDICAL_STATES = Object.freeze([
  'not_reported', 'scheduled', 'passed', 'failed', 'pending', 'unknown',
]);
export const AGREEMENT_STATES = Object.freeze([
  'not_reported', 'reached', 'close', 'negotiating', 'offered_no_talks', 'rejected', 'unknown',
]);
export const STAGE_SIGNALS = Object.freeze([
  'link', 'interest', 'talks', 'advanced', 'agreed', 'done',
  'setback', 'collapsed', 'official_wording', 'not_reported',
]);
export const CLAIM_STANCES = Object.freeze(['supports', 'contradicts', 'neutral']);
export const WORDING_STRENGTHS = Object.freeze(['hedged', 'reported', 'direct', 'definitive']);
export const CLUB_AGREEMENT_STATES = Object.freeze([
  'not_reported', 'not_applicable', 'talks', 'agreed', 'rejected', 'collapsed',
]);
export const PERSONAL_TERMS_STATES = Object.freeze(['not_reported', 'talks', 'agreed', 'rejected']);
export const COMPLETION_CLAIMS = Object.freeze(['none', 'reporter_done', 'official_announcement']);
export const ATTRIBUTION_KINDS = Object.freeze(['original', 'cites_named_source', 'aggregation', 'unknown']);

const REPORT_FIELDS = Object.freeze([
  'player_name',
  'player_identity_hint',
  'current_club_name',
  'former_club_name',
  'destination_club_name',
  'move_effective_on',
  'classification',
  'move_type',
  'fee_amount',
  'fee_currency',
  'add_ons_amount',
  'add_ons_currency',
  'release_clause_amount',
  'release_clause_currency',
  'contract_length_months',
  'contract_expires_on',
  'loan_ends_on',
  'has_option_to_buy',
  'has_obligation_to_buy',
  'sell_on_percentage',
  'medical_status',
  'agreement_status',
  'is_huge_rumor',
  'is_digest_worthy',
  'confidence',
]);

export const EVIDENCE_FIELDS = Object.freeze([
  'stage_signal',
  'claim_stance',
  'wording_strength',
  'club_agreement_state',
  'personal_terms_state',
  'completion_claim',
  'attribution_kind',
  'named_originator',
  'extraction_confidence',
]);
const EXTRACTION_REPORT_FIELDS = Object.freeze([
  ...REPORT_FIELDS.filter((field) => field !== 'confidence'),
  ...EVIDENCE_FIELDS,
]);
const LEGACY_EVIDENCE_DEFAULTS = Object.freeze({
  stage_signal: 'not_reported',
  claim_stance: 'neutral',
  wording_strength: 'hedged',
  club_agreement_state: 'not_reported',
  personal_terms_state: 'not_reported',
  completion_claim: 'none',
  attribution_kind: 'unknown',
  named_originator: null,
});

const CLASSIFICATION_PRECEDENCE = Object.freeze({
  contract_renewal: 6,
  rejected_failed: 5,
  loan: 4,
  official_confirmed: 3,
  advanced_negotiations: 2,
  rumor: 1,
});

const SOURCE_KINDS = new Set(['journalist', 'publisher', 'club_official', 'league_official', 'aggregator']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_OR_DATE = /^\d{4}-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?$/;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const DECIMAL_ID = /^\d+$/;
const PROCESSED_POST_CACHE_KEY_PREFIX = 'ftm:v1:processed-post:x:';
const MAX_PIPELINE_COMMANDS = 1000;

export const PROCESSED_POST_CACHE_DEFAULT_TTL_SECONDS = 86_400;
export const PROCESSED_POST_CACHE_MAX_TTL_SECONDS = 31_536_000;
export const PROCESSED_POST_CACHE_BATCH_SIZE = 100;
export const PROCESSED_POST_CACHE_STATES = Object.freeze(['ignored', 'merged']);

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizeIdentity(value) {
  return normalizeText(value).replace(/\s/g, '-');
}

export function normalizePlayerName(value) {
  return normalizeText(value) || String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

export function hasPlayerName(value) {
  return typeof value === 'string' && /\p{L}/u.test(value);
}

const EMPTY_ENTITY_ALIASES = Object.freeze({
  clubs: Object.freeze({}),
  club_variants: Object.freeze({}),
  players: Object.freeze({}),
  enrichment_player_aliases: Object.freeze({}),
  sibling_groups: Object.freeze([]),
  common_surnames: Object.freeze([]),
});

function aliasMap(entries, label) {
  if (!Array.isArray(entries)) throw new Error(`${label} aliases must be an array`);
  const aliases = {};
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.canonical !== 'string' || !entry.canonical.trim() || !Array.isArray(entry.aliases) || !entry.aliases.every((alias) => typeof alias === 'string' && alias.trim())) {
      throw new Error(`Invalid ${label} alias entry`);
    }
    for (const name of [entry.canonical, ...entry.aliases]) {
      const key = normalizeText(name);
      if (aliases[key] && aliases[key] !== entry.canonical) throw new Error(`Conflicting ${label} alias: ${name}`);
      aliases[key] = entry.canonical;
    }
  }
  return Object.freeze(aliases);
}

function aliasVariants(entries, label) {
  if (!Array.isArray(entries)) throw new Error(`${label} aliases must be an array`);
  const variants = {};
  for (const entry of entries) {
    const names = [entry.canonical, ...entry.aliases];
    for (const name of names) variants[normalizeText(name)] = Object.freeze([...names]);
  }
  return Object.freeze(variants);
}

export function parseEntityAliases(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Entity aliases must be an object');
  const clubs = aliasMap(value.clubs, 'club');
  const canonicalClubs = new Set(value.clubs.map((entry) => entry.canonical));
  if ('enrichment_player_aliases' in value) throw new Error('enrichment_player_aliases has been merged into players: move each entry into players with its reported forms under aliases and its club scope under current_clubs');
  if (!Array.isArray(value.players)) throw new Error('Player aliases must be an array');
  const players = {};
  const enrichmentPlayerAliases = {};
  for (const entry of value.players) {
    if (!entry || typeof entry !== 'object' || typeof entry.canonical !== 'string' || !entry.canonical.trim() || !Array.isArray(entry.aliases) || !entry.aliases.every((alias) => typeof alias === 'string' && alias.trim())) {
      throw new Error('Invalid player alias entry');
    }
    const names = [entry.canonical, ...entry.aliases];
    if (!Array.isArray(entry.current_clubs)) {
      for (const name of names) {
        const key = normalizeText(name);
        if (players[key] && players[key] !== entry.canonical) throw new Error(`Conflicting player alias: ${name}`);
        players[key] = entry.canonical;
      }
      continue;
    }
    if (entry.current_clubs.length === 0 || !entry.current_clubs.every((club) => typeof club === 'string' && club.trim())) {
      throw new Error('Invalid player alias entry');
    }
    const canonical = entry.canonical.trim();
    for (const club of entry.current_clubs) {
      const canonicalClub = clubs[normalizeText(club)];
      if (!canonicalClub || !canonicalClubs.has(canonicalClub)) throw new Error(`Unknown player alias club: ${club}`);
      for (const name of names) {
        const key = `${normalizeText(name)}|${normalizeText(canonicalClub)}`;
        if (enrichmentPlayerAliases[key] && enrichmentPlayerAliases[key] !== canonical) {
          throw new Error(`Conflicting player alias scope: ${name} / ${canonicalClub}`);
        }
        enrichmentPlayerAliases[key] = canonical;
      }
    }
  }
  if (!Array.isArray(value.sibling_groups) || !value.sibling_groups.every((group) => Array.isArray(group) && group.length >= 2 && group.every((name) => typeof name === 'string' && name.trim()))) {
    throw new Error('Sibling groups must contain at least two player names');
  }
  if (!Array.isArray(value.common_surnames)) throw new Error('Common surnames must be an array');
  const commonSurnames = [];
  const seenSurnames = new Set();
  for (const surname of value.common_surnames) {
    const normalized = typeof surname === 'string' ? normalizeText(surname) : '';
    if (!normalized || normalized.includes(' ') || surname.normalize('NFD') !== surname) throw new Error(`Invalid common surname: ${surname}`);
    if (seenSurnames.has(normalized)) throw new Error(`Duplicate common surname: ${surname}`);
    seenSurnames.add(normalized);
    commonSurnames.push(normalized);
  }
  return Object.freeze({
    clubs,
    club_variants: aliasVariants(value.clubs, 'club'),
    players: Object.freeze(players),
    enrichment_player_aliases: Object.freeze(enrichmentPlayerAliases),
    sibling_groups: Object.freeze(value.sibling_groups.map((group) => Object.freeze([...group]))),
    common_surnames: Object.freeze(commonSurnames),
  });
}

export async function loadEntityAliases(path) {
  return parseEntityAliases(JSON.parse(await readFile(path, 'utf8')));
}

export function canonicalizeReport(report, entityAliases = EMPTY_ENTITY_ALIASES) {
  const canonical = (value, aliases) => typeof value === 'string' ? aliases[normalizeText(value)] ?? value.trim() : value;
  return {
    ...report,
    player_name: canonical(report.player_name, entityAliases.players),
    current_club_name: canonical(report.current_club_name, entityAliases.clubs),
    former_club_name: canonical(report.former_club_name, entityAliases.clubs),
    destination_club_name: canonical(report.destination_club_name, entityAliases.clubs),
  };
}

export function enrichmentMode(value) {
  return ['shadow', 'active'].includes(String(value ?? '').trim().toLowerCase())
    ? String(value).trim().toLowerCase()
    : 'off';
}

export function normalizeProcessedPostCacheTtl(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= PROCESSED_POST_CACHE_MAX_TTL_SECONDS ? value : null;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const ttl = Number(value.trim());
  return Number.isSafeInteger(ttl) && ttl >= 1 && ttl <= PROCESSED_POST_CACHE_MAX_TTL_SECONDS ? ttl : null;
}

function normalizeProcessedPostCacheUrl(value) {
  const candidate = String(value ?? '').trim();
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return candidate.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function normalizeProcessedPostCacheConfig(config = {}) {
  const settings = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const read = (key, environmentKey) => settings[key] ?? settings[environmentKey];
  const mode = String(read('mode', 'UPSTASH_REDIS_MODE') ?? 'off').trim().toLowerCase();
  const ttlInput = settings.postTtlSeconds === undefined && settings.UPSTASH_REDIS_POST_TTL_SECONDS === undefined
    ? PROCESSED_POST_CACHE_DEFAULT_TTL_SECONDS
    : read('postTtlSeconds', 'UPSTASH_REDIS_POST_TTL_SECONDS');
  const ttl = normalizeProcessedPostCacheTtl(ttlInput);
  const restUrl = normalizeProcessedPostCacheUrl(read('restUrl', 'UPSTASH_REDIS_REST_URL'));
  const restToken = String(read('restToken', 'UPSTASH_REDIS_REST_TOKEN') ?? '').trim();
  if (mode !== 'active' || !restUrl || !restToken || ttl === null) {
    return { mode: 'off', restUrl: '', restToken: '', postTtlSeconds: PROCESSED_POST_CACHE_DEFAULT_TTL_SECONDS };
  }
  return { mode: 'active', restUrl, restToken, postTtlSeconds: ttl };
}

function normalizeProcessedPostId(value) {
  const id = String(value ?? '').trim();
  if (!DECIMAL_ID.test(id)) throw new Error('Processed-post cache requires a decimal external post ID');
  return id;
}

function normalizePipelineBatchSize(value) {
  const size = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PIPELINE_COMMANDS) throw new Error('Processed-post cache batch size must be between 1 and 1000');
  return size;
}

function chunkPipelineCommands(commands, maxBatchSize) {
  const size = normalizePipelineBatchSize(maxBatchSize);
  const batches = [];
  for (let offset = 0; offset < commands.length; offset += size) batches.push(commands.slice(offset, offset + size));
  return batches;
}

export function processedPostCacheKey(externalPostId) {
  return PROCESSED_POST_CACHE_KEY_PREFIX + normalizeProcessedPostId(externalPostId);
}

export function buildProcessedPostLookupBatches(externalPostIds, maxBatchSize = PROCESSED_POST_CACHE_BATCH_SIZE) {
  const seen = new Set();
  const commands = [];
  for (const externalPostId of externalPostIds ?? []) {
    const id = normalizeProcessedPostId(externalPostId);
    if (seen.has(id)) continue;
    seen.add(id);
    commands.push(['GET', processedPostCacheKey(id)]);
  }
  return chunkPipelineCommands(commands, maxBatchSize);
}

export function buildProcessedPostSetBatches(entries, ttlSeconds = PROCESSED_POST_CACHE_DEFAULT_TTL_SECONDS, maxBatchSize = PROCESSED_POST_CACHE_BATCH_SIZE) {
  const ttl = normalizeProcessedPostCacheTtl(ttlSeconds);
  if (ttl === null) throw new Error('Processed-post cache TTL must be a positive integer between 1 and 31536000 seconds');
  const seen = new Set();
  const commands = [];
  for (const entry of entries ?? []) {
    const externalPostId = Array.isArray(entry) ? entry[0] : entry?.externalPostId ?? entry?.external_post_id;
    const state = String(Array.isArray(entry) ? entry[1] : entry?.state ?? '').trim().toLowerCase();
    const id = normalizeProcessedPostId(externalPostId);
    if (!PROCESSED_POST_CACHE_STATES.includes(state)) throw new Error('Processed-post cache requires a terminal state');
    if (seen.has(id)) continue;
    seen.add(id);
    commands.push(['SET', processedPostCacheKey(id), state, 'EX', String(ttl)]);
  }
  return chunkPipelineCommands(commands, maxBatchSize);
}

export function enrichmentUnicodeKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase('und')
    .replace(/[\p{P}\p{Z}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

function enrichmentNamedContext(value) {
  const normalized = enrichmentUnicodeKey(value);
  return normalized && !/^(not reported|unknown|n a)$/u.test(normalized) ? normalized : null;
}

function enrichmentFresh(value, now) {
  const timestamp = Date.parse(String(value ?? ''));
  return Number.isFinite(timestamp) && timestamp > now;
}

function enrichmentAsOfDate(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function enrichmentContextComparator(left, right) {
  const report = (context) => ({
    ...context,
    preferred_source: {
      username: context.source_username,
      display_name: context.source_name,
      priority_rank: Number(context.source_priority_rank ?? 100),
      reliability_score: Number(context.source_reliability_score ?? 0),
    },
  });
  const leftReport = report(left.context);
  const rightReport = report(right.context);
  return Number(right.context.is_current_request !== false) - Number(left.context.is_current_request !== false)
    || Number(isDigestEligible(rightReport)) - Number(isDigestEligible(leftReport))
    || digestPriority(leftReport) - digestPriority(rightReport)
    || sourceComparator(leftReport, rightReport)
    || classificationWeight(rightReport.classification) - classificationWeight(leftReport.classification)
    || Number(rightReport.confidence ?? 0) - Number(leftReport.confidence ?? 0)
    || Number(left.reportId) - Number(right.reportId);
}

export function buildEnrichmentRequest(contexts, {
  mode,
  requestId,
  now = Date.now(),
  maximumItems = 25,
  entityAliases = EMPTY_ENTITY_ALIASES,
} = {}) {
  const selectedMode = enrichmentMode(mode);
  if (selectedMode === 'off') return { mode: 'off', refreshRequired: false, request: null };

  const preparedContexts = [];
  for (const context of Array.isArray(contexts) ? contexts : []) {
    const reportId = String(context?.transfer_report_id ?? '');
    const reportedName = typeof context?.reported_player_name === 'string' ? context.reported_player_name.trim() : '';
    const knownProviderId = String(context?.provider_player_id ?? '');
    if (!/^\d+$/.test(reportId) || !reportedName || (knownProviderId && !DECIMAL_ID.test(knownProviderId))) continue;
    const canonicalCurrentClub = typeof context.current_club_name === 'string'
      ? entityAliases.clubs[normalizeText(context.current_club_name)] ?? context.current_club_name.trim()
      : context.current_club_name;
    const globallyCanonicalName = entityAliases.players[normalizeText(reportedName)] ?? reportedName;
    const canonicalReportedName = entityAliases.enrichment_player_aliases[
      `${normalizeText(reportedName)}|${normalizeText(canonicalCurrentClub)}`
    ] ?? globallyCanonicalName;
    const canonicalDestinationClub = typeof context.destination_club_name === 'string'
      ? entityAliases.clubs[normalizeText(context.destination_club_name)] ?? context.destination_club_name.trim()
      : context.destination_club_name;
    const canonicalFormerClub = typeof context.former_club_name === 'string'
      ? entityAliases.clubs[normalizeText(context.former_club_name)] ?? context.former_club_name.trim()
      : context.former_club_name;
    const currentClubKey = enrichmentNamedContext(canonicalCurrentClub);
    const destinationClubKey = enrichmentNamedContext(canonicalDestinationClub);
    const destinationEligible = destinationClubKey !== null;
    const formerClubKey = enrichmentNamedContext(canonicalFormerClub);
    const clubKey = currentClubKey ?? destinationClubKey ?? formerClubKey;
    const reportedNameKey = enrichmentUnicodeKey(canonicalReportedName);
    const nameTokens = reportedNameKey.split(' ').filter(Boolean);
    const allowSurnameOnlyMatch = nameTokens.length === 1
      && !entityAliases.common_surnames.includes(normalizeText(nameTokens[0]));
    const allowExactNameWithoutClub = nameTokens.length > 1
      && ['rumor', 'advanced_negotiations'].includes(context.classification)
      && context.move_type !== 'loan';
    const completedMove = context.classification === 'official_confirmed'
      || context.classification === 'loan'
      || context.move_type === 'loan';
    const asOfDate = enrichmentAsOfDate(context.as_of_date);
    if (!knownProviderId && (!reportedNameKey || !clubKey)) continue;
    const overrides = Array.isArray(context.identity_overrides) ? context.identity_overrides : [];
    const latestStatus = String(context.latest_attempt_status ?? '');
    const latestStartedAt = Date.parse(String(context.latest_attempt_started_at ?? ''));
    const retryAt = Date.parse(String(context.latest_attempt_next_retry_at ?? ''));
    const groupedItemKey = knownProviderId ? `provider:${knownProviderId}` : `name:${reportedNameKey}|club:${clubKey}`;
    const forceResolverRetry = context.force_resolver_retry === true;
    const hardBackoff = !forceResolverRetry && Number.isFinite(retryAt) && retryAt > now;
    const ambiguityCooldown = !knownProviderId
      && !forceResolverRetry
      && ['ambiguous', 'unresolved'].includes(latestStatus)
      && Number.isFinite(latestStartedAt)
      && latestStartedAt > now - 24 * 60 * 60 * 1000;
    const hasActiveOverride = overrides.some((override) => override && typeof override === 'object' && override.active === true);
    const itemKey = hasActiveOverride ? `${groupedItemKey}|report:${reportId}` : groupedItemKey;
    preparedContexts.push({ context, reportId, reportedName, canonicalReportedName, canonicalCurrentClub, canonicalFormerClub, canonicalDestinationClub, destinationEligible, knownProviderId, currentClubKey, formerClubKey, destinationClubKey, reportedNameKey, allowSurnameOnlyMatch, allowExactNameWithoutClub, completedMove, overrides, latestStatus, asOfDate, itemKey, forceResolverRetry, hardBackoff, ambiguityCooldown, hasActiveOverride });
  }
  const hardBackoffGroups = new Set(preparedContexts.filter(({ hardBackoff }) => hardBackoff).map(({ itemKey }) => itemKey));
  const ambiguityCooldownGroups = new Set(preparedContexts.filter(({ ambiguityCooldown }) => ambiguityCooldown).map(({ itemKey }) => itemKey));
  const overrideGroups = new Set(preparedContexts.filter(({ hasActiveOverride }) => hasActiveOverride).map(({ itemKey }) => itemKey));
  const forceRetryGroups = new Set(preparedContexts.filter(({ forceResolverRetry }) => forceResolverRetry).map(({ itemKey }) => itemKey));
  const groups = new Map();
  for (const prepared of preparedContexts.toSorted(enrichmentContextComparator)) {
    const { context, reportId, reportedName, canonicalReportedName, canonicalCurrentClub, canonicalFormerClub, canonicalDestinationClub, destinationEligible, knownProviderId, currentClubKey, formerClubKey, destinationClubKey, reportedNameKey, allowSurnameOnlyMatch, allowExactNameWithoutClub, completedMove, overrides, latestStatus, asOfDate, itemKey } = prepared;
    if (!forceRetryGroups.has(itemKey) && (hardBackoffGroups.has(itemKey) || (ambiguityCooldownGroups.has(itemKey) && !overrideGroups.has(itemKey)))) continue;
    const profileFresh = enrichmentFresh(context.profile_fresh_until, now);
    const statisticsFresh = enrichmentFresh(context.statistics_fresh_until, now);
    if (
      !forceRetryGroups.has(itemKey)
      && knownProviderId
      && profileFresh
      && (
        statisticsFresh
        || context.profile_current_provider_team_id === null
        || latestStatus === 'unattached'
      )
    ) continue;

    const existing = groups.get(itemKey);
    if (existing) {
      existing.report_ids.push(reportId);
      for (const alias of Array.isArray(context.aliases) ? context.aliases : []) {
        if (typeof alias === 'string' && alias.trim() && !existing.aliases.includes(alias.trim())) {
          existing.aliases.push(alias.trim());
        }
      }
      if (canonicalReportedName !== reportedName && !existing.aliases.includes(reportedName)) existing.aliases.push(reportedName);
      existing.allow_exact_name_without_club ||= allowExactNameWithoutClub;
      existing.completed_move ||= completedMove;
      if (asOfDate && (!existing.as_of_date || asOfDate < existing.as_of_date)) existing.as_of_date = asOfDate;
      if (asOfDate && (!existing.request_context.as_of_date || asOfDate < existing.request_context.as_of_date)) existing.request_context.as_of_date = asOfDate;
      for (const override of overrides) {
        if (!existing.identity_overrides.some((candidate) => JSON.stringify(candidate) === JSON.stringify(override))) {
          existing.identity_overrides.push(override);
        }
      }
      continue;
    }

    groups.set(itemKey, {
      item_key: itemKey,
      reported_name: canonicalReportedName,
      allow_surname_only_match: allowSurnameOnlyMatch,
      allow_exact_name_without_club: allowExactNameWithoutClub,
      completed_move: completedMove,
      known_provider_player_id: knownProviderId || null,
      as_of_date: asOfDate,
      current_club_name: typeof canonicalCurrentClub === 'string'
        ? canonicalCurrentClub
        : null,
      current_club_aliases: entityAliases.club_variants[normalizeText(canonicalCurrentClub)] ?? [],
      former_club_name: typeof canonicalFormerClub === 'string' ? canonicalFormerClub : null,
      former_club_aliases: entityAliases.club_variants[normalizeText(canonicalFormerClub)] ?? [],
      destination_club_name: destinationEligible && typeof canonicalDestinationClub === 'string'
        ? canonicalDestinationClub
        : null,
      destination_club_aliases: destinationEligible
        ? entityAliases.club_variants[normalizeText(canonicalDestinationClub)] ?? []
        : [],
      report_ids: [reportId],
      aliases: [...new Set([...(Array.isArray(context.aliases) ? context.aliases : []), canonicalReportedName !== reportedName ? reportedName : null]
        .filter((alias) => typeof alias === 'string' && alias.trim())
        .map((alias) => alias.trim()))],
      identity_overrides: overrides,
      team_mapping: context.team_mapping_fresh === true && context.team_mapping
        ? context.team_mapping
        : null,
      season_mapping: context.season_mapping_fresh === true && context.season_mapping
        ? context.season_mapping
        : null,
      request_context: {
        reported_name_key: reportedNameKey,
        current_club_key: currentClubKey,
        former_club_key: formerClubKey,
        destination_club_key: destinationClubKey,
        as_of_date: asOfDate,
      },
    });
  }

  const players = [...groups.values()].slice(0, maximumItems);
  return {
    mode: selectedMode,
    refreshRequired: players.length > 0,
    request: players.length > 0 ? {
      request_id: String(requestId ?? ''),
      deadline_ms: 75_000,
      players,
    } : null,
  };
}

const ENRICHMENT_STATUSES = new Set([
  'cache_hit', 'fresh', 'partial', 'unresolved', 'ambiguous', 'deferred',
  'provider_failure', 'rate_limited', 'timeout', 'schema_failure',
  'unsupported_competition', 'missing_season', 'club_conflict', 'unattached',
]);

function enrichmentFailure(player, code = 'service_contract_invalid') {
  return {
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
  };
}

function normalizeEnrichmentCandidates(candidates) {
  if (!Array.isArray(candidates)) return [];
  const normalized = [];
  for (const candidate of candidates) {
    const providerPlayerId = typeof candidate?.provider_player_id === 'string'
      ? candidate.provider_player_id
      : '';
    const canonicalName = typeof candidate?.canonical_name === 'string'
      ? candidate.canonical_name.trim()
      : '';
    if (
      !DECIMAL_ID.test(providerPlayerId)
      || !canonicalName
      || typeof candidate?.score !== 'number'
      || !Number.isFinite(candidate.score)
      || candidate.score < 0
      || candidate.score > 100
    ) continue;
    normalized.push({
      provider_player_id: providerPlayerId,
      canonical_name: canonicalName,
      score: candidate.score,
    });
    if (normalized.length === 5) break;
  }
  return normalized;
}

function enrichmentHash(value) {
  return createHash('sha256').update(JSON.stringify(value ?? {})).digest('hex');
}

export function normalizeEnrichmentResponse(request, response) {
  const players = Array.isArray(request?.players) ? request.players : [];
  const failAll = (code) => ({
    request_id: String(request?.request_id ?? ''),
    items: players.map((player) => enrichmentFailure(player, code)),
  });
  if (!request || typeof request.request_id !== 'string' || players.length === 0) {
    return failAll('invalid_enrichment_request');
  }

  const statusCode = Number(
    response?.statusCode ?? (typeof response?.status === 'number' ? response.status : 200),
  );
  if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode > 299 || response?.error) {
    return failAll('enrichment_service_failed');
  }
  let body = response?.body ?? response;
  try {
    if (typeof body === 'string') body = JSON.parse(body);
  } catch {
    return failAll('enrichment_response_not_json');
  }
  if (
    !body
    || typeof body !== 'object'
    || body.request_id !== request.request_id
    || !Array.isArray(body.items)
  ) return failAll('service_contract_invalid');

  const byKey = new Map();
  for (const item of body.items) {
    if (!item || typeof item !== 'object' || typeof item.item_key !== 'string' || byKey.has(item.item_key)) {
      return failAll('service_contract_invalid');
    }
    byKey.set(item.item_key, item);
  }

  return {
    request_id: request.request_id,
    items: players.map((player) => {
      const item = byKey.get(player.item_key);
      if (!item || !ENRICHMENT_STATUSES.has(item.status) || typeof item.resolver_version !== 'string' || !item.resolver_version) return enrichmentFailure(player);
      const identity = item.identity;
      const providerPlayerId = String(identity?.provider_player_id ?? '');
      const identityForbidden = ['unresolved', 'ambiguous', 'deferred', 'provider_failure', 'rate_limited', 'timeout', 'schema_failure'].includes(item.status);
      if (identityForbidden && identity !== null) return enrichmentFailure(player);
      if (identity !== null && (
        !identity
        || identity.provider !== 'sofascore'
        || !DECIMAL_ID.test(providerPlayerId)
        || typeof identity.score !== 'number'
        || !Number.isFinite(identity.score)
        || identity.score < 0
        || identity.score > 100
        || typeof identity.margin !== 'number'
        || !Number.isFinite(identity.margin)
        || identity.margin < 0
        || identity.margin > 100
        || identity.margin > identity.score
      )) return enrichmentFailure(player);
      if (
        ['fresh', 'cache_hit', 'partial'].includes(item.status)
        && (!identity || !item.profile || typeof item.profile !== 'object')
      ) return enrichmentFailure(player);
      if (
        ['fresh', 'cache_hit'].includes(item.status)
        && (!item.statistics || typeof item.statistics !== 'object')
      ) return enrichmentFailure(player);
      if (
        item.profile
        && (
          !Number.isFinite(Date.parse(String(item.profile.retrieved_at ?? '')))
          || (item.profile.current_club !== null && (
            typeof item.profile.current_club !== 'object'
            || !DECIMAL_ID.test(String(item.profile.current_club.provider_team_id ?? ''))
            || typeof item.profile.current_club.name !== 'string'
            || !item.profile.current_club.name.trim()
          ))
          || (item.profile.market_value_currency !== null
            && item.profile.market_value_currency !== undefined
            && !ISO_CURRENCY.test(String(item.profile.market_value_currency)))
        )
      ) return enrichmentFailure(player);
      if (
        item.statistics
        && (
          !DECIMAL_ID.test(String(item.statistics.provider_unique_tournament_id ?? ''))
          || !DECIMAL_ID.test(String(item.statistics.provider_season_id ?? ''))
          || !['active', 'latest_completed'].includes(item.statistics.season_state)
          || item.statistics.scope !== 'selected_domestic_league_all_clubs'
          || !Number.isFinite(Date.parse(String(item.statistics.retrieved_at ?? '')))
        )
      ) return enrichmentFailure(player);

      const statisticsSelection = item.provenance?.statistics_selection;
      if (statisticsSelection !== undefined && statisticsSelection !== null && (
        typeof statisticsSelection !== 'object'
        || typeof statisticsSelection.selector_version !== 'string'
        || !statisticsSelection.selector_version
        || typeof statisticsSelection.basis !== 'string'
        || !statisticsSelection.basis
        || (statisticsSelection.chosen_team !== null && (
          typeof statisticsSelection.chosen_team !== 'object'
          || !DECIMAL_ID.test(String(statisticsSelection.chosen_team.provider_team_id ?? ''))
          || typeof statisticsSelection.chosen_team.name !== 'string'
          || !statisticsSelection.chosen_team.name.trim()
        ))
      )) return enrichmentFailure(player);

      const rawPayloads = item.provenance?.raw_payloads;
      const rawProfile = rawPayloads?.profile && typeof rawPayloads.profile === 'object'
        ? rawPayloads.profile
        : {};
      const rawStatistics = rawPayloads?.statistics && typeof rawPayloads.statistics === 'object'
        ? rawPayloads.statistics
        : {};
      const cacheHits = Number(item.provenance?.profile_cache === 'hit')
        + Number(item.provenance?.statistics_cache === 'hit');
      return {
        item_key: player.item_key,
        report_ids: player.report_ids,
        request_context: player.request_context ?? {},
        status: item.status,
        resolver_version: item.resolver_version,
        retryable: item.error?.retryable === true
          || (Array.isArray(item.warnings) && item.warnings.some((warning) => warning?.retryable === true)),
        provider_calls: Number.isInteger(item.provider_calls) && item.provider_calls >= 0
          ? item.provider_calls
          : 0,
        cache_hits: cacheHits,
        identity: identity ? {
          provider: 'sofascore',
          provider_player_id: providerPlayerId,
          stable_source_identifier: String(identity.stable_source_identifier ?? `sofascore:player:${providerPlayerId}`),
          canonical_name: typeof item.profile?.canonical_name === 'string'
            ? item.profile.canonical_name
            : player.reported_name,
          score: Number.isFinite(identity.score) ? identity.score : null,
          margin: Number.isFinite(identity.margin) ? identity.margin : null,
          resolver_version: typeof identity.resolver_version === 'string' && identity.resolver_version
            ? identity.resolver_version
            : item.resolver_version,
        } : null,
        profile: item.profile && typeof item.profile === 'object' ? {
          ...item.profile,
          content_sha256: enrichmentHash(item.profile),
          raw_sha256: enrichmentHash(rawProfile),
          raw_cache_key: providerPlayerId ? `profile-${providerPlayerId}` : null,
          raw_payload: rawProfile,
        } : null,
        statistics: item.statistics && typeof item.statistics === 'object' ? {
          ...item.statistics,
          content_sha256: enrichmentHash(item.statistics),
          raw_sha256: enrichmentHash(rawStatistics),
          raw_cache_key: providerPlayerId
            ? `statistics-${providerPlayerId}-${item.statistics.provider_unique_tournament_id}-${item.statistics.provider_season_id}`
            : null,
          raw_payload: rawStatistics,
        } : null,
        ...(statisticsSelection ? { statistics_selection: {
          selector_version: statisticsSelection.selector_version,
          chosen_team: statisticsSelection.chosen_team === null ? null : {
            provider_team_id: String(statisticsSelection.chosen_team.provider_team_id),
            name: statisticsSelection.chosen_team.name.trim(),
          },
          basis: statisticsSelection.basis,
        } } : {}),
        candidates: normalizeEnrichmentCandidates(item.candidates),
        warning_codes: Array.isArray(item.warnings)
          ? item.warnings.map((warning) => String(warning?.code ?? '')).filter(Boolean)
          : [],
        error: item.error && typeof item.error === 'object'
          ? { code: String(item.error.code ?? 'enrichment_failed').slice(0, 100) }
          : null,
      };
    }),
  };
}

export function parseSourceRegistry(markdown) {
  let accountType = null;
  const accounts = [];
  const seenIds = new Set();
  const lines = String(markdown).split(/\r?\n/);

  for (const line of lines) {
    if (/^##\s+Individuals/i.test(line)) {
      accountType = 'individual';
      continue;
    }
    if (/^##\s+Organizations/i.test(line)) {
      accountType = 'organization';
      continue;
    }
    if (!accountType || !line.trimStart().startsWith('|')) continue;

    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (/^(name|organization)$/i.test(cells[0]) || /^-+$/.test(cells[0].replace(/\s/g, ''))) continue;
    if (cells.length !== 8) throw new Error(`Missing explicit source metadata for ${cells[0]}`);
    const username = cells[1].replace(/`/g, '').replace(/^@/, '').trim();
    const externalAccountId = cells[3].replace(/`/g, '').trim();
    if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) {
      throw new Error(`Invalid X username for ${cells[0]}: ${username}`);
    }
    if (!DECIMAL_ID.test(externalAccountId)) {
      throw new Error(`Invalid decimal X ID for @${username}: ${externalAccountId}`);
    }
    if (seenIds.has(externalAccountId)) {
      throw new Error(`Duplicate X ID in source registry: ${externalAccountId}`);
    }
    seenIds.add(externalAccountId);
    accounts.push(sourceMetadata({
      display_name: cells[0],
      username,
      external_account_id: externalAccountId,
      account_type: accountType,
      source_kind: cells[4],
      publisher_group_key: cells[5].replace(/`/g, '').trim(),
      is_aggregator: cells[6] === 'true' ? true : cells[6] === 'false' ? false : cells[6],
      seed_reliability: cells[7] === '' ? Number.NaN : Number(cells[7]),
    }));
  }

  if (accounts.length !== 79) {
    throw new Error(`Expected 79 source accounts, found ${accounts.length}`);
  }
  return accounts;
}

export async function loadSourceRegistry(path) {
  return parseSourceRegistry(await readFile(path, 'utf8'));
}

export function sourceMetadata(account) {
  const username = String(account.username).replace(/^@/, '');
  const source_kind = account.source_kind;
  const publisher_group_key = account.publisher_group_key;
  const is_aggregator = account.is_aggregator;
  const seed_reliability = account.seed_reliability;
  if (!SOURCE_KINDS.has(source_kind)) throw new Error(`Invalid source kind for @${username}: ${source_kind}`);
  if (typeof publisher_group_key !== 'string' || !/^[a-z0-9]+(?::[a-z0-9]+(?:-[a-z0-9]+)*)?$/.test(publisher_group_key)) {
    throw new Error(`Invalid publisher group for @${username}: ${publisher_group_key}`);
  }
  const expectedGroupPrefix = source_kind === 'journalist' ? 'reporter' : source_kind === 'publisher' ? 'publisher' : source_kind === 'club_official' ? 'club' : null;
  const expectedGroupKey = expectedGroupPrefix && `${expectedGroupPrefix}:${normalizeIdentity(source_kind === 'journalist' ? username : account.display_name)}`;
  if (expectedGroupKey && publisher_group_key !== expectedGroupKey) {
    throw new Error(`Invalid publisher group for @${username}: expected ${expectedGroupKey}`);
  }
  if (typeof is_aggregator !== 'boolean') throw new Error(`Invalid aggregator value for @${username}: ${is_aggregator}`);
  if (typeof seed_reliability !== 'number' || !Number.isFinite(seed_reliability) || seed_reliability < 0 || seed_reliability > 1) {
    throw new Error(`Invalid seed reliability for @${username}: ${account.seed_reliability}`);
  }
  if ((source_kind === 'aggregator') !== is_aggregator) throw new Error(`Inconsistent aggregator metadata for @${username}`);
  const is_official = source_kind === 'club_official' || source_kind === 'league_official';
  const priority_rank = is_official ? 1 : seed_reliability >= 0.95 ? 2 : account.account_type === 'organization' ? 3 : 4;
  return {
    platform: 'x',
    external_account_id: String(account.external_account_id),
    username,
    display_name: String(account.display_name),
    account_type: account.account_type,
    seed_reliability,
    publisher_group_key,
    source_kind,
    is_aggregator,
    is_official,
    priority_rank,
    reliability_score: seed_reliability,
  };
}

function isNullableString(value) {
  return value === null || typeof value === 'string';
}

function isNullableNumber(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isNullableBoolean(value) {
  return value === null || typeof value === 'boolean';
}

function isNullableInteger(value) {
  return value === null || (Number.isInteger(value) && value > 0);
}

function isNullableDate(value) {
  return value === null || (typeof value === 'string' && ISO_DATE.test(value));
}

function isNullableMonthOrDate(value) {
  return value === null || (typeof value === 'string' && ISO_MONTH_OR_DATE.test(value));
}

function isNullableCurrency(value) {
  return value === null || (typeof value === 'string' && ISO_CURRENCY.test(value));
}

export function normalizeExtractionDates(value) {
  if (!value || !Array.isArray(value.reports)) return value;
  return {
    ...value,
    reports: value.reports.map((report) => {
      if (!report || typeof report !== 'object' || Array.isArray(report)) return report;
      const normalized = { ...report };
      for (const field of ['move_effective_on', 'contract_expires_on', 'loan_ends_on']) {
        const date = report[field];
        if (typeof date === 'string' && /^[0-9]{4}$/.test(date)) normalized[field] = null;
      }
      // A same-club contract renewal has no loan end date.
      if (report.classification === 'contract_renewal' && report.move_type === 'unknown'
          && !Object.hasOwn(report, 'loan_ends_on')) {
        normalized.loan_ends_on = null;
      }
      return normalized;
    }),
  };
}

export function validateExtractionResponse(value) {
  const canonical = canonicalizeExtractionResponse(value);
  const errors = [];
  if (!canonical || typeof canonical !== 'object' || Array.isArray(canonical)) {
    return { valid: false, errors: ['response must be an object'] };
  }
  const expected = new Set(['transfer_related', 'reports']);
  for (const key of Object.keys(canonical)) if (!expected.has(key)) errors.push(`unexpected response property: ${key}`);
  for (const key of expected) if (!(key in canonical)) errors.push(`missing response property: ${key}`);
  if (typeof canonical.transfer_related !== 'boolean') errors.push('transfer_related must be boolean');
  if (!Array.isArray(canonical.reports)) errors.push('reports must be an array');
  if (canonical.transfer_related === false && Array.isArray(canonical.reports) && canonical.reports.length) errors.push('non-transfer responses cannot include reports');
  if (Array.isArray(canonical.reports)) {
    canonical.reports.forEach((report, index) => {
      const label = `reports[${index}]`;
      if (!report || typeof report !== 'object' || Array.isArray(report)) {
        errors.push(`${label} must be an object`);
        return;
      }
      const keys = new Set(Object.keys(report));
      for (const field of EXTRACTION_REPORT_FIELDS) if (!keys.has(field)) errors.push(`${label}.${field} is required`);
      for (const field of keys) if (!EXTRACTION_REPORT_FIELDS.includes(field)) errors.push(`${label}.${field} is not allowed`);
      if (!hasPlayerName(report.player_name)) errors.push(`${label}.player_name must contain a letter`);
      for (const field of ['player_identity_hint', 'current_club_name', 'former_club_name', 'destination_club_name']) {
        if (!isNullableString(report[field])) errors.push(`${label}.${field} must be string or null`);
      }
      if (!CLASSIFICATIONS.includes(report.classification)) errors.push(`${label}.classification is invalid`);
      if (!MOVE_TYPES.includes(report.move_type)) errors.push(`${label}.move_type is invalid`);
      for (const field of ['fee_amount', 'add_ons_amount', 'release_clause_amount', 'sell_on_percentage']) {
        if (!isNullableNumber(report[field]) || (report[field] !== null && report[field] < 0)) errors.push(`${label}.${field} must be non-negative number or null`);
      }
      if (Number.isFinite(report.sell_on_percentage) && report.sell_on_percentage > 100) errors.push(`${label}.sell_on_percentage cannot exceed 100`);
      for (const field of ['fee_currency', 'add_ons_currency', 'release_clause_currency']) {
        if (!isNullableCurrency(report[field])) errors.push(`${label}.${field} must be ISO currency or null`);
      }
      if (!isNullableInteger(report.contract_length_months)) errors.push(`${label}.contract_length_months must be positive integer or null`);
      for (const field of ['contract_expires_on', 'move_effective_on']) {
        if (!isNullableMonthOrDate(report[field])) errors.push(`${label}.${field} must be YYYY-MM or YYYY-MM-DD or null`);
      }
      if (!isNullableDate(report.loan_ends_on)) errors.push(`${label}.loan_ends_on must be ISO date or null`);
      for (const field of ['has_option_to_buy', 'has_obligation_to_buy']) {
        if (!isNullableBoolean(report[field])) errors.push(`${label}.${field} must be boolean or null`);
      }
      if (!MEDICAL_STATES.includes(report.medical_status)) errors.push(`${label}.medical_status is invalid`);
      if (!AGREEMENT_STATES.includes(report.agreement_status)) errors.push(`${label}.agreement_status is invalid`);
      if (typeof report.is_huge_rumor !== 'boolean') errors.push(`${label}.is_huge_rumor must be boolean`);
      if (typeof report.is_digest_worthy !== 'boolean') errors.push(`${label}.is_digest_worthy must be boolean`);
      if (!STAGE_SIGNALS.includes(report.stage_signal)) errors.push(`${label}.stage_signal is invalid`);
      if (!CLAIM_STANCES.includes(report.claim_stance)) errors.push(`${label}.claim_stance is invalid`);
      if (!WORDING_STRENGTHS.includes(report.wording_strength)) errors.push(`${label}.wording_strength is invalid`);
      if (!CLUB_AGREEMENT_STATES.includes(report.club_agreement_state)) errors.push(`${label}.club_agreement_state is invalid`);
      if (!PERSONAL_TERMS_STATES.includes(report.personal_terms_state)) errors.push(`${label}.personal_terms_state is invalid`);
      if (!COMPLETION_CLAIMS.includes(report.completion_claim)) errors.push(`${label}.completion_claim is invalid`);
      if (!ATTRIBUTION_KINDS.includes(report.attribution_kind)) errors.push(`${label}.attribution_kind is invalid`);
      if (report.named_originator !== null && (typeof report.named_originator !== 'string' || !report.named_originator.trim())) errors.push(`${label}.named_originator must be non-empty string or null`);
      if (typeof report.extraction_confidence !== 'number' || !Number.isFinite(report.extraction_confidence) || report.extraction_confidence < 0 || report.extraction_confidence > 1) errors.push(`${label}.extraction_confidence must be between 0 and 1`);
    });
  }
  return { valid: errors.length === 0, errors, value: canonical };
}

export function canonicalizeExtractionResponse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.reports)) return value;
  return {
    ...value,
    reports: value.reports.map((report) => {
      if (!report || typeof report !== 'object' || Array.isArray(report)) return report;
      const keys = Object.keys(report);
      const legacyFields = REPORT_FIELDS.filter((field) => field !== 'move_effective_on');
      const currentReport = keys.length === REPORT_FIELDS.length && REPORT_FIELDS.every((field) => field in report);
      const legacyReport = keys.length === legacyFields.length && legacyFields.every((field) => field in report);
      if (!currentReport && !legacyReport) return report;
      const { confidence, ...legacy } = report;
      return { ...legacy, move_effective_on: report.move_effective_on ?? null, ...LEGACY_EVIDENCE_DEFAULTS, extraction_confidence: confidence };
    }),
  };
}

export function chooseClassification(classifications) {
  return [...classifications]
    .filter((classification) => CLASSIFICATIONS.includes(classification))
    .sort((left, right) => CLASSIFICATION_PRECEDENCE[right] - CLASSIFICATION_PRECEDENCE[left])[0] ?? 'rumor';
}

export function dedupeKey(report, entityAliases = EMPTY_ENTITY_ALIASES) {
  const canonical = canonicalizeReport(report, entityAliases);
  return [normalizePlayerName(canonical.player_name).replace(/\s/g, '-'),
    normalizeIdentity(canonical.current_club_name || 'unknown'),
    normalizeIdentity(canonical.destination_club_name || 'unknown')].join('|');
}

export function sourceComparator(left, right) {
  const leftSource = left.source ?? left.preferred_source ?? left;
  const rightSource = right.source ?? right.preferred_source ?? right;
  return (leftSource.priority_rank - rightSource.priority_rank)
    || (rightSource.reliability_score - leftSource.reliability_score)
    || String(left.posted_at ?? '').localeCompare(String(right.posted_at ?? ''))
    || String(left.post_url ?? '').localeCompare(String(right.post_url ?? ''));
}

export function compareMergeSources(left, right) {
  return (left.source.priority_rank - right.source.priority_rank)
    || (right.source.reliability_score - left.source.reliability_score)
    || (Date.parse(right.posted_at) - Date.parse(left.posted_at))
    || String(left.post_url ?? '').localeCompare(String(right.post_url ?? ''));
}

function firstDefined(reports, field, conflicts) {
  const populated = reports.filter((report) => report[field] !== null && report[field] !== undefined && report[field] !== '');
  if (!populated.length) return null;
  const value = populated[0][field];
  const distinct = [...new Set(populated.map((report) => JSON.stringify(report[field])))];
  if (distinct.length > 1) conflicts[field] = populated.map((report) => report[field]);
  return value;
}

export function mergeReportGroup(group, entityAliases = EMPTY_ENTITY_ALIASES) {
  if (!Array.isArray(group) || !group.length) throw new Error('Cannot merge an empty report group');
  const sorted = group.map((report) => canonicalizeReport(report, entityAliases)).sort(compareMergeSources);
  const conflicts = {};
  const merged = {};
  for (const field of REPORT_FIELDS) merged[field] = firstDefined(sorted, field, conflicts);
  merged.player_name = firstDefined(sorted, 'player_name', conflicts) ?? 'Unknown player';
  merged.classification = chooseClassification(sorted.map((report) => report.classification));
  if (merged.classification === 'contract_renewal') merged.move_type = 'unknown';
  merged.confidence = Math.max(...sorted.map((report) => report.confidence));
  merged.dedupe_key = dedupeKey(merged, entityAliases);
  merged.first_reported_at = sorted.map((report) => report.posted_at).sort()[0];
  merged.last_reported_at = sorted.map((report) => report.posted_at).sort().at(-1);
  merged.preferred_source = sorted[0].source;
  merged.sources = sorted.map((report) => ({
    raw_post_id: report.raw_post_id ?? null,
    post_url: report.post_url,
    posted_at: report.posted_at,
    source: report.source,
  }));
  merged.normalized_data = {
    conflicts,
    former_club_name: merged.former_club_name,
    reported_name_key: enrichmentUnicodeKey(merged.player_name),
    current_club_key: enrichmentNamedContext(merged.current_club_name),
    destination_club_key: enrichmentNamedContext(merged.destination_club_name),
  };
  return merged;
}

function effectiveMoveTimestamp(value) {
  if (typeof value !== 'string' || !ISO_MONTH_OR_DATE.test(value)) return null;
  const timestamp = Date.parse(value.length === 7 ? `${value}-01T00:00:00Z` : `${value}T00:00:00Z`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function connectedTransferSiblingGroup(reports) {
  if (reports.length < 2) return false;
  const hasLoan = reports.some((report) => report.move_type === 'loan' || report.classification === 'loan');
  const hasPermanent = reports.some((report) => {
    if (report.move_type === 'loan' || report.classification === 'loan') return false;
    const effective = effectiveMoveTimestamp(report.move_effective_on);
    const posted = Date.parse(String(report.posted_at ?? ''));
    return report.classification === 'official_confirmed'
      || (effective !== null && Number.isFinite(posted) && effective > posted);
  });
  return hasLoan && hasPermanent;
}

export function propagateConnectedDigestWorthiness(reports, entityAliases = EMPTY_ENTITY_ALIASES) {
  const normalized = (Array.isArray(reports) ? reports : []).map((report) => canonicalizeReport(report, entityAliases));
  const groups = new Map();
  normalized.forEach((report, index) => {
    const rawPostId = String(report.raw_post_id ?? '');
    if (!rawPostId) return;
    const player = enrichmentUnicodeKey(report.player_name);
    const sourceClub = enrichmentNamedContext(report.current_club_name || report.former_club_name);
    const key = `${rawPostId}|${player}|${sourceClub ?? ''}`;
    const group = groups.get(key) ?? [];
    group.push(index);
    groups.set(key, group);
  });
  for (const indexes of groups.values()) {
    const group = indexes.map((index) => normalized[index]);
    if (!connectedTransferSiblingGroup(group) || !group.some((report) => report.is_digest_worthy === true)) continue;
    for (const index of indexes) normalized[index] = { ...normalized[index], is_digest_worthy: true };
  }
  return normalized;
}

export function materialSnapshot(report) {
  const snapshot = {};
  for (const field of REPORT_FIELDS) snapshot[field] = report[field] ?? null;
  snapshot.dedupe_key = report.dedupe_key;
  return snapshot;
}

export function materialRevision(existingHash, report) {
  const snapshot = materialSnapshot(report);
  const materialSnapshotForHash = { ...snapshot };
  delete materialSnapshotForHash.is_digest_worthy;
  const content_sha256 = createHash('sha256').update(JSON.stringify(materialSnapshotForHash)).digest('hex');
  return { changed: content_sha256 !== existingHash, content_sha256, snapshot };
}

export function retryDelayMs({ attempt, retryAfter, rateResetEpochSeconds, now = Date.now(), maximumMs = 300_000 }) {
  const retryAfterSeconds = Number(retryAfter);
  const rateResetMs = Number(rateResetEpochSeconds) * 1000 - now;
  const headerDelay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
    ? retryAfterSeconds * 1000
    : (Number.isFinite(rateResetMs) && rateResetMs >= 0 ? rateResetMs : null);
  const exponential = Math.min(maximumMs, 1000 * (2 ** Math.max(0, Number(attempt) - 1)));
  return Math.min(maximumMs, Math.max(exponential, headerDelay ?? 0));
}

export function shouldRetry(service, statusCode) {
  const status = Number(statusCode);
  if (service === 'discord') return status === 429 || (status >= 500 && status <= 599);
  return status === 429 || (status >= 500 && status <= 599) || status === 0;
}

function classificationWeight(classification) {
  return CLASSIFICATION_PRECEDENCE[classification] ?? 0;
}

function digestPriority(report) {
  if (report.classification === 'official_confirmed') return 0;
  const source = report.preferred_source ?? report.source ?? {};
  const username = String(source.username ?? '').toLowerCase();
  const displayName = normalizeText(source.display_name);
  if (username === 'fabrizioromano' || username === 'david_ornstein' || displayName === 'fabrizio romano' || displayName === 'david ornstein') return 1;
  if (report.classification === 'rumor' && report.is_huge_rumor === true) return 2;
  if (report.classification === 'rumor' && Number(report.fee_amount) >= 70_000_000 && ['EUR', 'GBP'].includes(String(report.fee_currency ?? '').toUpperCase())) return 3;
  return 4;
}

function formatAmount(amount, currency) {
  if (amount === null || amount === undefined) return null;
  return `${Number(amount).toLocaleString('en-US')} ${currency ?? ''}`.trim();
}

function hasNamedClub(value) {
  return typeof value === 'string'
    && value.trim().length > 0
    && !/^(not[ _-]?reported|unknown|n\/?a)$/i.test(value.trim());
}

function equivalentClub(left, right, entityAliases) {
  if (!hasNamedClub(left) || !hasNamedClub(right)) return false;
  const canonical = (value) => entityAliases.clubs[normalizeText(value)] ?? value;
  const parts = (value) => normalizeText(canonical(value)).split(' ').filter(Boolean);
  const stripSuffix = (values) => ['afc', 'cf', 'cp', 'fc', 'sc'].includes(values.at(-1)) ? values.slice(0, -1) : values;
  const leftParts = stripSuffix(parts(left));
  const rightParts = stripSuffix(parts(right));
  return leftParts.length > 0 && leftParts.join(' ') === rightParts.join(' ');
}

function withPresentationCurrentClub(report, entityAliases) {
  if (report.pending_idempotency_key) return report;
  const profile = report.enrichment?.profile;
  const profileClub = namedEnrichmentValue(profile?.current_club_name);
  const allowedClassification = ['rumor', 'advanced_negotiations', 'rejected_failed'].includes(report.classification);
  if (!profileClub || profile?.stale !== false || !allowedClassification || report.move_type === 'loan') return report;
  const nameKey = normalizeText(profile.canonical_name);
  const profileName = normalizeText(entityAliases.players[nameKey] ?? profile.canonical_name);
  if (!profileName || profileName !== normalizeText(report.player_name)) return { ...report, enrichment: null };
  if (equivalentClub(profileClub, report.current_club_name, entityAliases)) return report;
  if (hasNamedClub(report.current_club_name)) {
    return { ...report, current_club_name: null, current_club_conflict: true, enrichment: null };
  }
  if (equivalentClub(profileClub, report.destination_club_name, entityAliases)) return report;
  return { ...report, current_club_name: profileClub };
}

function digestHistoryKey(report) {
  return [normalizePlayerName(report.player_name).replace(/\s/g, '-'), normalizeIdentity(report.destination_club_name)].join('|');
}

function configuredSiblingPair(left, right, entityAliases) {
  const leftName = normalizeText(left.player_name);
  const rightName = normalizeText(right.player_name);
  if (!leftName || leftName === rightName) return false;
  return entityAliases.sibling_groups.some((group) => {
    const members = group.map(normalizeText);
    return members.includes(leftName) && members.includes(rightName);
  });
}

function digestPlayerConflict(left, right, entityAliases) {
  const leftName = normalizePlayerName(left.player_name);
  const rightName = normalizePlayerName(right.player_name);
  if (leftName === rightName) {
    const leftPostUrl = left.post_url ?? left.sources?.[0]?.post_url;
    const rightPostUrl = right.post_url ?? right.sources?.[0]?.post_url;
    return normalizeIdentity(left.destination_club_name) === normalizeIdentity(right.destination_club_name)
      || !(leftPostUrl && rightPostUrl && leftPostUrl === rightPostUrl);
  }
  if (configuredSiblingPair(left, right, entityAliases)) return false;
  const leftTokens = leftName.split(' ').filter(Boolean);
  const rightTokens = rightName.split(' ').filter(Boolean);
  const surname = leftTokens.at(-1);
  if (!surname || surname !== rightTokens.at(-1)) return false;
  if (leftTokens.length === 1 || rightTokens.length === 1) return true;
  if (!entityAliases.common_surnames.includes(surname)) return true;
  const leftGiven = new Set(leftTokens.slice(0, -1).filter((token) => token.length > 1));
  const rightGiven = new Set(rightTokens.slice(0, -1).filter((token) => token.length > 1));
  return leftGiven.size === 0
    || rightGiven.size === 0
    || [...leftGiven].some((token) => rightGiven.has(token));
}

function isDigestEligible(report, entityAliases = EMPTY_ENTITY_ALIASES) {
  return report.is_digest_worthy === true
    && hasNamedClub(report.destination_club_name)
    && (report.classification === 'contract_renewal' || !equivalentClub(report.current_club_name, report.destination_club_name, entityAliases))
    && (hasNamedClub(report.current_club_name) || report.current_club_conflict || report.classification === 'rejected_failed' || (report.classification === 'official_confirmed'
      && ['reporter_done', 'official_announcement'].includes(report.completion_claim)));
}

const DIGEST_UPDATE_FIELDS = Object.freeze([
  'classification', 'move_type', 'fee_amount', 'fee_currency', 'add_ons_amount', 'add_ons_currency',
  'release_clause_amount', 'release_clause_currency', 'contract_length_months', 'contract_expires_on',
  'loan_ends_on', 'has_option_to_buy', 'has_obligation_to_buy', 'sell_on_percentage', 'medical_status',
  'agreement_status', 'confidence',
]);

function digestMaterialKey(report) {
  return JSON.stringify({
    ...Object.fromEntries(DIGEST_UPDATE_FIELDS.map((field) => [field, report[field] ?? null])),
    probability_status: report.probability_status ?? null,
    probability: report.probability ?? null,
  });
}

function sameDigestStory(left, right) {
  return digestHistoryKey(left) === digestHistoryKey(right);
}

function isNewDigestUpdate(report, entityAliases, now) {
  const sent = (Array.isArray(report.sent_history) ? report.sent_history : [])
    .filter((entry) => entry && entry.snapshot && entry.sent_at)
    .map((entry) => ({ ...entry, snapshot: canonicalizeReport(entry.snapshot, entityAliases) }))
    .filter((entry) => sameDigestStory(report, entry.snapshot));
  const confirmedWithinCooldown = sent.some((entry) => entry.snapshot.classification === 'official_confirmed'
    && now - Date.parse(entry.sent_at) < 7 * 24 * 60 * 60 * 1000);
  if (report.classification !== 'rejected_failed' && confirmedWithinCooldown) return false;
  return !sent.some((entry) => digestMaterialKey(entry.snapshot) === digestMaterialKey(report));
}

function monthDateLine(value, label) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$/.exec(String(value ?? ''));
  if (!match) return null;
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${label}: ${months[Number(match[2]) - 1]} ${match[1]}`;
}

function storySections(report) {
  const renewal = report.classification === 'contract_renewal';
  const hasCurrentClub = hasNamedClub(report.current_club_name);
  const reportedSigning = !hasCurrentClub && report.classification === 'official_confirmed'
    && report.completion_claim === 'reporter_done';
  const offerWithoutTalks = renewal && report.agreement_status === 'offered_no_talks';
  const clubDirection = renewal ? `Contract renewal at ${report.destination_club_name}`
    : hasCurrentClub ? `${report.current_club_name} → ${report.destination_club_name}`
      : report.classification === 'official_confirmed' ? `Joining ${report.destination_club_name}` : `${report.destination_club_name} link`;
  const feeComparison = feeContextLine(report);
  const details = [
    offerWithoutTalks ? 'Offered · no active talks' : renewal ? '**Contract details**' : '**Transfer details**',
    renewal || reportedSigning ? null : `Classification: ${report.classification.replaceAll('_', ' ')}`,
    !renewal && report.move_type && report.move_type !== 'unknown' ? `Move: ${report.move_type}` : null,
    monthDateLine(report.move_effective_on, renewal ? 'Renewal starts' : 'Move starts'),
    feeComparison?.line ?? (formatAmount(report.fee_amount, report.fee_currency) ? `Fee: ${formatAmount(report.fee_amount, report.fee_currency)}` : null),
    !feeComparison?.includesAddOns && formatAmount(report.add_ons_amount, report.add_ons_currency) ? `Add-ons: ${formatAmount(report.add_ons_amount, report.add_ons_currency)}` : null,
    formatAmount(report.release_clause_amount, report.release_clause_currency) ? `Release clause: ${formatAmount(report.release_clause_amount, report.release_clause_currency)}` : null,
    report.contract_length_months !== null && report.contract_length_months !== undefined ? `Contract length: ${report.contract_length_months} months` : null,
    report.contract_expires_on?.length === 7 ? monthDateLine(report.contract_expires_on, 'Contract expires')
      : report.contract_expires_on ? `Contract expires: ${report.contract_expires_on}` : null,
    report.loan_ends_on ? `Loan ends: ${report.loan_ends_on}` : null,
    report.has_option_to_buy !== null && report.has_option_to_buy !== undefined ? `Option to buy: ${report.has_option_to_buy ? 'Yes' : 'No'}` : null,
    report.has_obligation_to_buy !== null && report.has_obligation_to_buy !== undefined ? `Obligation to buy: ${report.has_obligation_to_buy ? 'Yes' : 'No'}` : null,
    report.sell_on_percentage !== null && report.sell_on_percentage !== undefined ? `Sell-on: ${report.sell_on_percentage}%` : null,
    report.medical_status && !['not_reported', 'unknown'].includes(report.medical_status) ? `Medical: ${report.medical_status}` : null,
    report.agreement_status && !['not_reported', 'unknown', 'offered_no_talks'].includes(report.agreement_status) ? `Agreement: ${report.agreement_status}` : null,
  ];
  const source = report.preferred_source?.display_name ?? report.source?.display_name ?? 'Source';
  const sourceUrl = report.sources?.[0]?.post_url ?? report.post_url;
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
      throw new Error(`active_scored report ${report.revision_id ?? report.player_name ?? 'unknown'} has invalid deterministic probability payload`);
    }
  }
  const probabilityValue = finiteNumber(probability?.normalized_probability);
  const previousProbability = finiteNumber(probability?.previous_probability);
  const delta = finiteNumber(probability?.probability_delta);
  const terminal = probability?.terminal_state;
  const stageLabels = {
    link: 'Link', interest: 'Interest', talks: 'Talks', advanced: 'Advanced talks',
    agreed: 'Agreed', done: 'Done · awaiting official announcement', collapsed: 'Collapsed',
  };
  const probabilityLines = [];
  if (probabilityValue !== null) {
    const points = delta === null ? null : Math.round(delta * 100);
    const deltaLabel = points === null ? '' : ` (${points > 0 ? `▲ +${points}` : points < 0 ? `▼ ${points}` : '— 0'})`;
    probabilityLines.push(`Probability: ${terminal === 'official' ? 100 : Math.round(probabilityValue * 100)}%${previousProbability === null ? '' : deltaLabel}`);
    probabilityLines.push(`Stage: ${terminal === 'collapsed' ? 'Collapsed' : terminal === 'official' ? 'Official confirmation' : stageLabels[probability.current_stage] ?? probability.current_stage}`);
    const explanation = probability.explanation ?? {};
    const positives = [];
    const reliability = finiteNumber(explanation.primary?.reliability);
    if (reliability !== null) positives.push(`strong primary report (${Math.round(reliability * 100)}% reliability)`);
    const corroborators = Array.isArray(explanation.corroboration) ? explanation.corroboration.length : 0;
    if (corroborators) positives.push(`+${corroborators} independent source${corroborators === 1 ? '' : 's'}`);
    let negative = null;
    if (explanation.change_classification === 'competition_only'
      && finiteNumber(probability.probability_delta) < 0
      && finiteNumber(explanation.competition_adjustment) < 0) {
      negative = `-${Math.round(Math.abs(Number(explanation.competition_adjustment)) * 100)} pts from competition`;
    } else if (Array.isArray(explanation.contradictions) && explanation.contradictions.length) negative = 'contradictory reporting';
    else if (finiteNumber(explanation.story_staleness_adjustment) < 0) negative = 'stale evidence';
    const reasons = [...positives.slice(0, 2), negative].filter(Boolean);
    if (reasons.length) probabilityLines.push(`Why: ${reasons.join('; ')}`);
  } else {
    probabilityLines.push(`Confidence of Model Understanding (CoMU): ${Math.round(report.confidence * 100)}%`);
  }
  return {
    transferLines: [clubDirection, reportedSigning ? 'Deal reported complete' : null, ...details].filter(Boolean),
    assessmentLines: offerWithoutTalks ? [] : [renewal ? '**Renewal assessment**' : '**Transfer assessment**', ...probabilityLines],
    sourceLine: sourceUrl ? `[${source}](${sourceUrl})` : source,
  };
}

function truncate(value, maximum) {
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
  return `${result}…`;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function namedEnrichmentValue(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && !/^(unknown|n\/?a|not[ _-]?reported)$/i.test(text) ? text : null;
}

function staleLabel(snapshot, now, maximumAgeMs) {
  if (snapshot?.stale !== true) return '';
  const retrievedAt = Date.parse(String(snapshot.retrieved_at ?? ''));
  const ageMs = now - retrievedAt;
  if (!Number.isFinite(retrievedAt) || ageMs < 0 || ageMs > maximumAgeMs) return null;
  if (ageMs < 60 * 60 * 1000) return 'stale <1h';
  const hours = Math.floor(ageMs / (60 * 60 * 1000));
  return hours >= 48 ? `stale ${Math.floor(hours / 24)}d` : `stale ${hours}h`;
}

function compactValue(value, currency) {
  const amount = finiteNumber(value);
  const code = String(currency ?? '').trim().toUpperCase();
  if (amount === null || amount < 0 || !ISO_CURRENCY.test(code)) return null;
  const units = amount >= 1_000_000
    ? `${Number((amount / 1_000_000).toFixed(1))}m`
    : (amount >= 1_000 ? `${Number((amount / 1_000).toFixed(1))}k` : String(amount));
  const symbols = { EUR: '€', GBP: '£', USD: '$' };
  return symbols[code] ? `${symbols[code]}${units}` : `${units} ${code}`;
}

function feeContextLine(report) {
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
  const ratios = [`${Number(ratio.toFixed(2))}x guaranteed`];
  if (includesAddOns) ratios.push(`${Number(totalRatio.toFixed(2))}x incl. add-ons`);
  return {
    line: `Fee: ${fee}${includesAddOns ? ` + ${addOns} add-ons` : ''} (${ratios.join(', ')}, fresh)`,
    includesAddOns,
  };
}

function integerStatistic(value, label) {
  const number = finiteNumber(value);
  return number === null ? null : `${Math.trunc(number).toLocaleString('en-US')} ${label}`;
}

function decimalStatistic(value, label) {
  const number = finiteNumber(value);
  return number === null ? null : `${number.toFixed(2)} ${label}`;
}

function enrichmentGroups(enrichment, now) {
  if (!enrichment || typeof enrichment !== 'object' || Array.isArray(enrichment)) return [];
  const profile = enrichment.profile && typeof enrichment.profile === 'object' && !Array.isArray(enrichment.profile)
    ? enrichment.profile
    : null;
  const statistics = enrichment.statistics && typeof enrichment.statistics === 'object' && !Array.isArray(enrichment.statistics)
    ? enrichment.statistics
    : null;

  const profileClub = namedEnrichmentValue(profile?.current_club_name);
  const profileStale = profile
    ? staleLabel(profile, now, profileClub ? 72 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000)
    : null;
  const statisticsStale = statistics
    ? staleLabel(statistics, now, 72 * 60 * 60 * 1000)
    : null;

  const competition = namedEnrichmentValue(statistics?.competition_name ?? statistics?.competition);
  const season = namedEnrichmentValue(statistics?.season_label ?? statistics?.season);
  const scope = statistics?.scope === 'selected_domestic_league_all_clubs' ? 'all clubs' : null;
  const statisticsValid = Boolean(
    statistics
    && statistics.season_state === 'latest_completed'
    && statisticsStale !== null
    && competition
    && season
    && scope
  );
  const primaryStatistics = statisticsValid ? [
    integerStatistic(statistics.appearances, 'app'),
    integerStatistic(statistics.minutes_played, 'min'),
    integerStatistic(statistics.goals, 'G'),
    integerStatistic(statistics.assists, 'A'),
  ].filter(Boolean) : [];
  const profileParts = profile && profileStale !== null ? [
    profileClub,
    namedEnrichmentValue(profile.nationality),
    finiteNumber(profile.age) === null ? null : String(Math.trunc(finiteNumber(profile.age))),
    namedEnrichmentValue(profile.primary_position),
    compactValue(profile.market_value, profile.market_value_currency)
      ? `Sofascore value ${compactValue(profile.market_value, profile.market_value_currency)}`
      : null,
  ].filter(Boolean) : [];
  const profileLine = profileParts.length
    ? `Profile${profileStale ? ` · ${profileStale}` : ''}: ${profileParts.join(' · ')}`
    : null;

  const advancedStatistics = statisticsValid ? [
    integerStatistic(statistics.starts, 'starts'),
    finiteNumber(statistics.minutes_per_appearance ?? statistics.minutes_per_game) === null
      ? null
      : `${Number(finiteNumber(statistics.minutes_per_appearance ?? statistics.minutes_per_game).toFixed(1))} min/app`,
    decimalStatistic(statistics.expected_goals, 'xG'),
    decimalStatistic(statistics.expected_assists, 'xA'),
    decimalStatistic(statistics.average_rating, 'rating'),
  ].filter(Boolean) : [];

  const profileDetails = profile && profileStale !== null ? [
    namedEnrichmentValue(profile.date_of_birth) ? `Born ${profile.date_of_birth.trim()}` : null,
    finiteNumber(profile.height_cm) === null ? null : `${Math.trunc(finiteNumber(profile.height_cm))} cm`,
    namedEnrichmentValue(profile.preferred_foot) ? `${profile.preferred_foot.trim()} foot` : null,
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
  const statisticsContextLine = statisticsValid && (
    statisticsValues.length || lowerPriorityStatistics.length || statisticsStale
  )
    ? (statisticsValues.length || statisticsStale
      ? `${competition} ${season} - ${scope}: ${[
        ...statisticsValues,
        statisticsStale || null,
      ].filter(Boolean).join(' · ')}`
      : `${competition} ${season} - ${scope}`)
    : null;

  return [
    profileLine,
    statisticsContextLine,
    profileDetails.length ? `Details: ${profileDetails.join(' · ')}` : null,
    lowerPriorityStatistics.length ? `Other: ${lowerPriorityStatistics.join(' · ')}` : null,
  ];
}

export function buildDigestEmbed(selected, title, now) {
  const footerText = (count) => `${count} new material report${count === 1 ? '' : 's'}`;
  const fields = [];
  const stories = [];
  let used = title.length;
  for (const report of selected) {
    if (fields.length >= 25) break;
    const name = truncate(`${fields.length + 1}. ${report.player_name}`, 256);
    const { transferLines, assessmentLines, sourceLine } = storySections(report);
    const value = [...transferLines, ...assessmentLines, sourceLine].join('\n');
    const next = used + name.length + value.length;
    if (value.length > 1024 || next + footerText(fields.length + 1).length > 6000) continue;
    used = next;
    fields.push({ name, value, inline: false });
    stories.push({ report, transferLines, assessmentLines, sourceLine });
  }

  // Reserve every transfer and source link before adding optional statistics.
  const footer = { text: footerText(fields.length) };
  let remaining = 6000 - used - footer.text.length;
  for (const [index, { report, transferLines, assessmentLines, sourceLine }] of stories.entries()) {
    const field = fields[index];
    const accepted = ['**Player profile & statistics**'];
    for (const line of enrichmentGroups(report.enrichment, now)) {
      if (!line) continue;
      const value = [...transferLines, ...accepted, line, ...assessmentLines, sourceLine].join('\n');
      const extra = value.length - field.value.length;
      if (value.length > 1024 || extra > remaining) continue;
      remaining -= extra;
      field.value = value;
      accepted.push(line);
    }
  }
  return {
    embed: { title, color: 0x1d9bf0, fields, footer },
    revisionIds: stories.map(({ report }) => report.revision_id),
  };
}

export function selectDigestReports(reports, { entityAliases = EMPTY_ENTITY_ALIASES, now = Date.now() } = {}) {
  const sorted = reports
    .map((report) => canonicalizeReport(report, entityAliases))
    .map((report) => withPresentationCurrentClub(report, entityAliases))
    .filter((report) => isDigestEligible(report, entityAliases) && isNewDigestUpdate(report, entityAliases, now))
    .sort((left, right) => (
    digestPriority(left) - digestPriority(right)
    || sourceComparator(left, right)
    || classificationWeight(right.classification) - classificationWeight(left.classification)
    || right.confidence - left.confidence
    || String(right.last_reported_at ?? '').localeCompare(String(left.last_reported_at ?? ''))
    ));
  const seenRevisionIds = new Set();
  const distinct = [];
  for (const report of sorted) {
    const revisionId = String(report.revision_id ?? '');
    if (revisionId && seenRevisionIds.has(revisionId)) continue;
    if (distinct.some((selected) => digestPlayerConflict(selected, report, entityAliases))) continue;
    if (revisionId) seenRevisionIds.add(revisionId);
    distinct.push(report);
  }
  const normal = distinct.slice(0, 15);
  const extra = distinct.slice(15).filter((report) => digestPriority(report) < 2).slice(0, 3);
  return [...normal, ...extra];
}

export function buildDiscordDigest(reports, { windowStartedAt, windowEndedAt, entityAliases, now = Date.now() } = {}) {
  const selected = selectDigestReports(reports, { entityAliases, now });
  const range = windowStartedAt && windowEndedAt ? ` (${windowStartedAt} to ${windowEndedAt})` : '';
  const title = truncate(`Football transfer digest${range}`, 256);
  const { embed } = buildDigestEmbed(selected, title, Number(now));
  return { allowed_mentions: { parse: [] }, embeds: [embed] };
}

export function recoverInterruptedDelivery(delivery) {
  if (delivery?.status === 'sending') return { ...delivery, status: 'unknown', retryable: false };
  return { ...delivery, retryable: delivery?.status === 'pending' || delivery?.status === 'failed' };
}

export const REPORT_FIELD_NAMES = REPORT_FIELDS;
export const EXTRACTION_REPORT_FIELD_NAMES = EXTRACTION_REPORT_FIELDS;

export function sourceProvenance(report, source, post, reportCount, requests = []) {
  const unknown = { kind: 'unknown', origin: null, evidence: null };
  if (reportCount !== 1) return unknown;
  const [body, quote, nested] = post.split(/Quoted post:/i);
  if (nested !== undefined) return unknown;
  const named = body.match(/\b[Aa]ccording to ([\p{Lu}][\p{L}.-]*(?: [\p{Lu}][\p{L}.-]*){0,4}),/u);
  const speaker = body.match(/^[^\p{L}\n]*([\p{Lu}][\p{L}'’-]*(?: [\p{Lu}][\p{L}'’-]*){0,3})(?:(?: on |, sobre )[^:\n]{1,60}:\s*["“]|, [^,\n]{1,70}, says | have confirmed )/u);
  const director = body.match(/\bdirector ([\p{Lu}][\p{L}'’-]+) announces /u);
  const matches = [named, speaker, director].filter(Boolean);
  if (matches.length > 1 || (body.match(/\baccording to\b/gi) ?? []).length > 1) return unknown;
  if (matches.length) {
    const [evidence, name] = matches[0];
    const origin = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    return { kind: 'citation', origin, evidence: evidence.trim() };
  }
  if (quote !== undefined) {
    const evidence = quote.trim();
    if (evidence.length < 40) return unknown;
    const originals = requests.filter(({ json }) =>
      json.body?.messages?.find(message => message.role === 'user')?.content?.trim() === evidence);
    const author = originals.length === 1 && originals[0].json.source?.username;
    if (!author || author.toLowerCase() !== source?.username?.toLowerCase()) return unknown;
    return { kind: 'citation', origin: author.toLowerCase(), evidence };
  }
  const citations = [...post.matchAll(/\b(?:according to|via|source:|as reported by)\s+@([a-z0-9_]{1,15})\b/gi)];
  if (citations.length === 1 && report.attribution_kind === 'cites_named_source') {
    const [evidence, handle] = citations[0];
    if (report.named_originator?.replace(/^@/, '').toLowerCase() === handle.toLowerCase()
        && post.match(/@/g)?.length === 1) {
      return { kind: 'citation', origin: handle.toLowerCase(), evidence };
    }
  }
  const evidence = post.match(/\b(?:I can independently confirm|we have independently confirmed|our sources confirm|my sources confirm)\b/i)?.[0];
  if (report.attribution_kind === 'original' && !report.named_originator && evidence
      && source?.is_aggregator === false && source.username
      && !/@|\b(?:according to|via|reported by|citing|per)\b/i.test(post)) {
    return { kind: 'firsthand', origin: source.username.toLowerCase(), evidence };
  }
  return unknown;
}
