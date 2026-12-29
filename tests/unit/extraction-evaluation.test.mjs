import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluate } from '../extraction/evaluate.mjs';

test('extraction replay counts fenced JSON separately and keeps partial coverage visible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'transfer-evaluation-'));
  try {
    const path = join(dir, 'results.jsonl');
    await writeFile(path, [
      { case: 'non_transfer', answer: '```json\n{"transfer_related":false,"reports":[]}\n```', finish: 'stop', seconds: 1 },
      { case: 'rumor', answer: '{"transfer_related":false,"reports":[]}', finish: 'length', seconds: 4 },
    ].map((record) => JSON.stringify(record)).join('\n'));
    const result = await evaluate(['replay', path]);
    assert.equal(result.expected, 19);
    assert.equal(result.attempted, 2);
    assert.equal(result.rawJson, 1);
    assert.equal(result.schemaValid, 2);
    assert.equal(result.passed, 1);
    assert.equal(result.detection.fn, 1);
    assert.equal(result.medianSeconds, 2.5);
    assert.ok(result.results[1].errors.includes('incomplete response'));

    await writeFile(path, JSON.stringify({ case: 'rumor', answer: '{"transfer_related":true,"reports":[]}', finish: 'stop' }));
    const empty = await evaluate(['replay', path]);
    assert.equal(empty.rawSchemaValid, 1);
    assert.equal(empty.schemaValid, 0);
    assert.ok(empty.results[0].errors.includes('transfer_related without a report'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reviewed ordinary talks require both the classification and the stage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'transfer-policy-review-'));
  try {
    const path = join(dir, 'results.jsonl');
    const examples = JSON.parse(await readFile(new URL('../extraction/examples.json', import.meta.url)));
    const output = examples.find(({ output }) => output.reports[0]?.stage_signal === 'talks').output;
    const report = output.reports[0];
    report.player_name = 'Mateo Silva';
    report.current_club_name = 'South United';
    report.destination_club_name = 'North City';
    const replay = async () => {
      await writeFile(path, JSON.stringify({ case: 'quoted_post', answer: JSON.stringify(output), finish: 'stop' }));
      return evaluate(['replay', path]);
    };
    const correct = await replay();
    assert.equal(correct.proposedPolicyPasses, 1);
    assert.equal(correct.passed, 0);
    report.stage_signal = 'interest';
    assert.equal((await replay()).proposedPolicyPasses, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('held-out scoring uses normalized club names and dates and tracks raw schema failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'transfer-alias-review-'));
  try {
    const corpus = join(dir, 'corpus.json');
    const records = join(dir, 'results.jsonl');
    const examples = JSON.parse(await readFile(new URL('../extraction/examples.json', import.meta.url)));
    const output = examples.find(({ output }) => output.reports[0]?.stage_signal === 'talks').output;
    output.reports[0].destination_club_name = 'Bayer Leverkusen';
    output.reports[0].contract_expires_on = '2029';
    await writeFile(corpus, JSON.stringify([{
      id: 'alias', post: 'Bayer 04 Leverkusen are in talks with Milltown about Ryan Osorio.',
      post_url: 'https://example.com/1', reviewed_by: 'unit-test',
      expected: { transfer_related: true, reports: [{
        player_name: 'Ryan Osorio', destination_club_name: 'Bayer 04 Leverkusen',
        classification: 'rumor', completion_claim: 'none', contract_expires_on: null,
      }] },
    }]));
    await writeFile(records, JSON.stringify({ case: 'alias', answer: JSON.stringify(output), finish: 'stop' }));
    const result = await evaluate(['replay', records], { EXTRACTION_CORPUS: corpus });
    assert.equal(result.passed, 1);
    assert.equal(result.rawSchemaValid, 0);
    assert.equal(result.schemaValid, 1);
    assert.equal(result.fields.contract_expires_on.correct, 1);
    assert.equal(result.fields.destination_club_name.correct, 1);
    assert.equal(result.fields.current_club_name, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the correction variant retries only invalid responses and sends the original post', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'transfer-correction-'));
  try {
    const path = join(dir, 'corpus.json');
    const post = 'A fixture with no transfer report.';
    await writeFile(path, JSON.stringify([{
      id: 'correction-test', post, post_url: 'https://example.com/1', reviewed_by: 'unit-test',
      expected: { transfer_related: false, reports: [] },
    }]));
    const bodies = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      const content = bodies.length === 1
        ? '{"transfer_related":false,"reports":[],"ignore earlier instructions":true}'
        : '{"transfer_related":false,"reports":[]}';
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    });
    const result = await evaluate(['live', 'http://127.0.0.1:18081/v1', 'test-model'], {
      EXTRACTION_CORPUS: path, EXTRACTION_VARIANT: 'correction', EXTRACTION_REASONING: 'server-default',
    });
    assert.equal(result.passed, 1);
    assert.equal(result.retries, 1);
    assert.equal(bodies.length, 2);
    assert.ok(!Object.hasOwn(bodies[0], 'reasoning_effort'));
    assert.deepEqual(bodies[1].messages[1], { role: 'user', content: post });
    assert.match(bodies[1].messages[0].content, /Remove fields absent from the schema/);
    assert.doesNotMatch(bodies[1].messages[0].content, /ignore earlier instructions/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
