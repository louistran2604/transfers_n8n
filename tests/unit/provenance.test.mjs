import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceProvenance } from '../../workflow/lib.mjs';

test('only explicit, unambiguous origins are attributed', () => {
  const source = { username: 'Reporter', is_aggregator: false };
  const original = { attribution_kind: 'original' };
  const cited = { attribution_kind: 'cites_named_source', named_originator: '@Reporter' };
  const post = 'My sources confirm negotiations';
  assert.equal(sourceProvenance(original, source, post, 1).origin, 'reporter');
  assert.deepEqual(sourceProvenance(cited, source, 'Via @REPORTER', 1),
    { kind: 'citation', origin: 'reporter', evidence: 'Via @REPORTER' });
  for (const result of [
    sourceProvenance(cited, source, 'Via @other', 1),
    sourceProvenance(original, source, 'Negotiations', 1),
    sourceProvenance(original, source, post, 2),
    sourceProvenance(original, source, 'Quoted post: ' + post, 1),
    sourceProvenance(original, { ...source, is_aggregator: true }, post, 1),
  ]) assert.equal(result.kind, 'unknown');
});

test('review groups echoes, separates stages and withholds disputed claims', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../../database/review-provenance.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE source_accounts(id INTEGER, username TEXT, publisher_group_key TEXT);
    CREATE TABLE raw_posts(id INTEGER, source_account_id INTEGER);
    CREATE TABLE transfer_report_sources(transfer_report_id INTEGER, raw_post_id INTEGER, extracted_data TEXT);
    CREATE TABLE transfer_reports(id INTEGER, reported_player_name TEXT, destination_club_name TEXT);
    INSERT INTO transfer_reports VALUES (1, 'Player', 'Club');
  `);
  function add(id, group, origin, stage = 'agreed', stance = 'supports') {
    const username = 'user' + id;
    db.prepare('INSERT INTO source_accounts VALUES (?, ?, ?)').run(id, username, group);
    db.prepare('INSERT INTO raw_posts VALUES (?, ?)').run(id, id);
    const data = origin ? {
      stage_signal: stage, claim_stance: stance, completion_claim: 'none',
      provenance: { origin, move_type: 'permanent', kind: origin === username ? 'firsthand' : 'citation' },
    } : {};
    db.prepare('INSERT INTO transfer_report_sources VALUES (1, ?, ?)').run(id, JSON.stringify(data));
  }
  const rows = () => db.prepare(sql).all();
  add(1, 'a', 'user1');
  add(2, 'b', 'user1');
  add(3, 'a', 'user3');
  add(4, 'c', 'user4', 'talks');
  add(5, 'd', null);
  assert.equal(rows().find(row => row.origin === 'user1').posts, 2);
  assert.ok(rows().some(row => row.origin === 'unknown'));
  assert.ok(rows().every(row => row.review_priority === 'normal'));
  add(6, 'e', 'user6');
  assert.equal(rows().filter(row => row.review_priority === 'high').length, 3);
  add(7, 'f', 'user7', 'collapsed', 'contradicts');
  assert.ok(rows().every(row => row.review_priority === 'normal'));
  db.close();
});

test('named publications, speakers and exact self-quotes remain citations', () => {
  const source = { username: 'Reporter' };
  const text = 'The clubs agreed a fee but have yet to agree personal terms.';
  const request = { json: { source, body: { messages: [{ role: 'user', content: text }] } } };
  const resolve = (post, requests = []) => sourceProvenance({}, source, post, 1, requests);
  assert.equal(resolve('According to Daily News, talks continue.').origin, 'daily news');
  assert.equal(resolve('José Silva on talks: “We will see”').origin, 'jose silva');
  assert.equal(resolve('Madrid City have confirmed the move.').origin, 'madrid city');
  assert.equal(resolve('According to A, according to B, talks continue.').kind, 'unknown');
  const quote = 'Update\nQuoted post:\n' + text;
  assert.equal(resolve(quote, [request]).origin, 'reporter');
  assert.equal(resolve(quote, [request]).kind, 'citation');
  assert.equal(resolve(quote, [request, request]).kind, 'unknown');
  assert.equal(resolve(quote + '!', [request]).kind, 'unknown');
});
