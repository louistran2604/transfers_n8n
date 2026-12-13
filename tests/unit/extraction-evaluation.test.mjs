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
