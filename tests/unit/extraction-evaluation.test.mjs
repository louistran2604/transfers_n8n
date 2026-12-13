import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
      EXTRACTION_CORPUS: path, EXTRACTION_VARIANT: 'correction',
    });
    assert.equal(result.passed, 1);
    assert.equal(result.retries, 1);
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[1].messages[1], { role: 'user', content: post });
    assert.match(bodies[1].messages[0].content, /Remove fields absent from the schema/);
    assert.doesNotMatch(bodies[1].messages[0].content, /ignore earlier instructions/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
