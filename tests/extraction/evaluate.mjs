import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { canonicalizeReport, loadEntityAliases, validateExtractionResponse } from '../../workflow/lib.mjs';

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
export async function evaluate([mode, target, model], env = {}) {
  const fixturePath = env.EXTRACTION_CORPUS ?? new URL('./fixtures.json', import.meta.url);
  const workflowPath = env.EXTRACTION_WORKFLOW ?? new URL('../../workflow/football-transfer-monitor.json', import.meta.url);
  const [fixtures, workflow, aliases] = await Promise.all([
    readJson(fixturePath),
    readJson(workflowPath),
    loadEntityAliases(new URL('../../workflow/entity-aliases.json', import.meta.url)),
  ]);
  const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const code = (name) => workflow.nodes.find((node) => node.name === name).parameters.jsCode;
  const build = new AsyncFunction('$input', '$', '$env', code('Build extraction request'));
  const validate = new AsyncFunction('$input', '$', code('Validate extraction response'));
  const context = { collection_started_at: '2026-01-01T00:00:00Z', workflow_run_id: '1' };
  assert.ok(fixtures.length, 'The extraction corpus is empty');
  assert.equal(new Set(fixtures.map(({ id }) => id)).size, fixtures.length, 'Duplicate fixture ID');
  for (const { id, post, expected, reviewed_by: reviewer, post_url: postUrl } of fixtures) {
    assert.ok(id && typeof post === 'string' && post.trim() && typeof expected?.transfer_related === 'boolean', 'Incomplete fixture: ' + id);
    if (env.EXTRACTION_CORPUS) {
      assert.ok(reviewer?.trim() && postUrl?.startsWith('https://') && Array.isArray(expected.reports), 'Missing review, source URL, or report labels: ' + id);
      assert.equal(expected.transfer_related, expected.reports.length > 0, 'Inconsistent held-out label: ' + id);
      for (const report of expected.reports) {
        assert.ok(report.player_name && report.classification && report.completion_claim
          && Object.hasOwn(report, 'destination_club_name'), 'Incomplete report label: ' + id);
      }
    }
  }
  const inputs = fixtures.map(({ id, post, post_url, source }) => ({ json: {
    raw_post_id: id, external_post_id: id, content: post, post_url, ...source,
  } }));
  const requests = await build({ all: () => inputs }, () => ({ isExecuted: true, first: () => ({ json: context }) }), {});
  assert.ok(['replay', 'live'].includes(mode) && target && (mode === 'replay' || model),
    'Usage: node tests/extraction/evaluate.mjs replay RESULTS.jsonl | live http://127.0.0.1:PORT/v1 MODEL');

  let records;
  if (mode === 'replay') {
    records = (await readFile(target, 'utf8')).trim().split('\n').filter(Boolean).map((row) => JSON.parse(row));
  } else {
    const endpoint = new URL(target);
    assert.ok(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1' && endpoint.port
      && endpoint.pathname === '/v1' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash,
    'Use an explicit loopback /v1 endpoint');
    const headers = { 'content-type': 'application/json' };
    if (env.EXTRACTION_API_KEY) headers.authorization = 'Bearer ' + env.EXTRACTION_API_KEY;
    records = [];
    for (let index = 0; index < fixtures.length; index += 1) {
      const { id } = fixtures[index];
      const body = { ...requests[index].json.body, model, reasoning_effort: 'off' };
      const started = performance.now();
      const response = await fetch(endpoint.href + '/chat/completions', {
        method: 'POST', body: JSON.stringify(body), headers, redirect: 'error',
        signal: AbortSignal.timeout(120_000),
      });
      const result = await response.json();
      const choice = result.choices?.[0];
      const message = choice?.message;
      const answer = message?.content ?? '';
      const record = {
        case: id, model: result.model, status: response.status, answer, finish: choice?.finish_reason,
        seconds: (performance.now() - started) / 1000, usage: result.usage,
        thinking: Boolean(message?.reasoning || message?.reasoning_content
          || result.usage?.completion_tokens_details?.reasoning_tokens || /<\/?think>|<\|(?:thinking|reasoning)[^|]*\|>/i.test(answer)),
      };
      if (env.EXTRACTION_RECORDS === '1') console.error(JSON.stringify(record));
      records.push(record);
    }
  }

  const byId = new Map(records.map((record) => [record.case, record]));
  const parse = (answer) => { try { return JSON.parse(answer); } catch { return undefined; } };
  const results = [];
  for (let index = 0; index < fixtures.length; index += 1) {
    const { id, expected, canonicalize } = fixtures[index];
    const record = byId.get(id);
    if (!record) continue;
    const raw = parse(record.answer);
    const parsed = raw ?? parse(record.answer.replace(/^```(json)?\s*/i, '').replace(/\s*```\s*$/, ''));
    const response = { model: record.model, choices: [{ message: { content: record.answer }, finish_reason: record.finish }] };
    const processed = await validate({ all: () => [{ json: { statusCode: record.status ?? 200, body: response } }] },
      () => ({ all: () => [requests[index]] }));
    const validation = validateExtractionResponse(parsed);
    const schemaValid = validation.valid && processed.every(({ json }) => json.valid);
    const errors = [...validation.errors];
    if (validation.valid && !schemaValid) errors.push('workflow rejected the response');
    if (record.finish !== 'stop') errors.push('incomplete response');
    if (record.thinking) errors.push('reasoning leaked');
    if (record.status && record.status !== 200) errors.push('HTTP ' + record.status);
    const reports = processed.flatMap(({ json }) => json.report ? [json.report] : []);
    const fieldChecks = [];
    if (schemaValid) {
      if (parsed.transfer_related !== expected.transfer_related) errors.push('transfer_related mismatch');
      if (parsed.transfer_related && !parsed.reports.length) errors.push('transfer_related without a report');
      if (parsed.reports.length !== (expected.reports?.length ?? expected.report_count)) errors.push('report count mismatch');
      for (const name of expected.player_names ?? []) {
        if (!parsed.reports.some((report) => report.player_name === name)) errors.push('missing player ' + name);
      }
      if (expected.first) {
        const first = parsed.reports[0];
        const scored = first && canonicalize ? canonicalizeReport(first, aliases) : first;
        for (const [field, value] of Object.entries(expected.first)) {
          fieldChecks.push({ field, expected: value, actual: scored?.[field] });
        }
      }
    }
    const unmatched = [...reports];
    let falseConfirmations = 0;
    for (const label of expected.reports ?? []) {
      let match = unmatched.findIndex((report) => report.player_name === label.player_name && report.destination_club_name === label.destination_club_name);
      if (match < 0) match = unmatched.findIndex((report) => report.player_name === label.player_name);
      if (match < 0 && expected.reports.length === 1 && unmatched.length === 1) match = 0;
      const actual = match < 0 ? undefined : unmatched.splice(match, 1)[0];
      for (const [field, value] of Object.entries(label)) fieldChecks.push({ field, expected: value, actual: actual?.[field] });
      if (actual?.completion_claim === 'official_announcement' && label.completion_claim !== 'official_announcement') falseConfirmations += 1;
    }
    if (expected.reports) {
      falseConfirmations += unmatched.filter((report) => report.completion_claim === 'official_announcement').length;
    }
    errors.push(...fieldChecks.filter(({ expected: want, actual }) => want !== actual).map(({ field }) => field + ' mismatch'));
    results.push({
      id, rawJson: raw !== undefined, schemaValid, errors, fieldChecks, falseConfirmations,
      extraReports: expected.reports ? unmatched.length : undefined,
      expectedTransfer: expected.transfer_related, detectedTransfer: schemaValid && reports.length > 0,
      seconds: record.seconds, promptTokens: record.usage?.prompt_tokens,
    });
  }

  const count = (test) => results.filter(test).length;
  const tp = count((r) => r.expectedTransfer && r.detectedTransfer);
  const fp = count((r) => !r.expectedTransfer && r.detectedTransfer);
  const fn = count((r) => r.expectedTransfer && !r.detectedTransfer);
  const ratio = (a, b) => b ? a / b : null;
  const latencies = results.map((r) => r.seconds).filter(Number.isFinite).sort((a, b) => a - b);
  const middle = Math.floor(latencies.length / 2);
  const fields = {};
  for (const { field, expected, actual } of results.flatMap((r) => r.fieldChecks)) {
    fields[field] ??= { correct: 0, labeled: 0, unsupportedValues: 0 };
    fields[field].labeled += 1;
    if (expected === actual) fields[field].correct += 1;
    if (expected === null && actual != null) fields[field].unsupportedValues += 1;
  }
  return {
    corpus: digest(fixtures), workflow: digest(workflow), requestSet: digest(requests.map(({ json }) => json.body)),
    expected: fixtures.length, attempted: results.length,
    rawJson: count((r) => r.rawJson), schemaValid: count((r) => r.schemaValid), passed: count((r) => !r.errors.length),
    detection: { tp, fp, fn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), f1: ratio(2 * tp, 2 * tp + fp + fn) },
    fields, falseConfirmations: env.EXTRACTION_CORPUS ? results.reduce((total, r) => total + r.falseConfirmations, 0) : null,
    medianSeconds: latencies.length ? (latencies[middle] + latencies[Math.floor((latencies.length - 1) / 2)]) / 2 : null,
    p95Seconds: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
    maxPromptTokens: Math.max(0, ...results.map((r) => r.promptTokens ?? 0)) || null,
    results,
  };
}

if (import.meta.main) {
  console.log(JSON.stringify(await evaluate(process.argv.slice(2), process.env), null, 2));
}
