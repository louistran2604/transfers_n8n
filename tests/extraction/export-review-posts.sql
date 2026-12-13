BEGIN READ ONLY;

WITH candidates AS (
  SELECT
    p.external_post_id AS id,
    p.post_url,
    p.content AS post,
    p.posted_at,
    jsonb_build_object(
      'external_account_id', s.external_account_id,
      'username', s.username,
      'display_name', s.display_name,
      'is_official', s.is_official
    ) AS source,
    row_number() OVER (
      PARTITION BY date_trunc('month', p.posted_at), s.is_official, p.processing_state
      ORDER BY md5(p.external_post_id)
    ) AS sample_rank
  FROM raw_posts p
  JOIN source_accounts s ON s.id = p.source_account_id
  WHERE p.posted_at >= CURRENT_DATE - INTERVAL '6 months'
)
SELECT COALESCE(jsonb_agg(to_jsonb(sample) - 'sample_rank'), '[]'::jsonb)
FROM (
  SELECT * FROM candidates
  ORDER BY sample_rank, md5(id)
  LIMIT 240
) sample;

COMMIT;
