-- One row per origin and claim. Only observed firsthand reports count.
WITH evidence AS (
  SELECT s.transfer_report_id, a.username,
         a.publisher_group_key, s.extracted_data ->> 'stage_signal' AS stage,
         s.extracted_data ->> 'completion_claim' AS completion,
         s.extracted_data ->> 'claim_stance' AS stance,
         s.extracted_data -> 'provenance' ->> 'move_type' AS move_type,
         s.extracted_data -> 'provenance' ->> 'kind' AS kind,
         s.extracted_data -> 'provenance' ->> 'origin' AS origin
  FROM transfer_report_sources s
  JOIN raw_posts p ON p.id = s.raw_post_id
  JOIN source_accounts a ON a.id = p.source_account_id
), roots AS (
  SELECT transfer_report_id, move_type, stage, completion, origin,
         count(*) AS posts,
         max(CASE WHEN kind = 'firsthand' AND lower(username) = origin
                  AND stance = 'supports' THEN publisher_group_key END) AS supporting_group,
         max(CASE WHEN stance = 'contradicts' THEN 1 ELSE 0 END) AS disputed
  FROM evidence
  GROUP BY transfer_report_id, move_type, stage, completion, origin
), review AS (
  SELECT roots.*,
         min(supporting_group) OVER claim AS first_group,
         max(supporting_group) OVER claim AS last_group,
         max(disputed) OVER (PARTITION BY transfer_report_id) AS has_denial
  FROM roots
  WINDOW claim AS (PARTITION BY transfer_report_id, move_type, stage, completion)
)
SELECT r.transfer_report_id, t.reported_player_name, t.destination_club_name,
       r.move_type, r.stage, r.completion, coalesce(r.origin, 'unknown') AS origin,
       r.posts, r.has_denial,
       CASE WHEN t.destination_club_name IS NOT NULL AND r.has_denial = 0
                 AND r.move_type <> 'unknown' AND r.completion IS NOT NULL
                 AND r.stage IN ('link','interest','talks','advanced','agreed','done','official_wording')
                 AND r.first_group <> r.last_group THEN 'high' ELSE 'normal' END AS review_priority
FROM review r JOIN transfer_reports t ON t.id = r.transfer_report_id
ORDER BY review_priority, r.transfer_report_id, r.stage, origin;
