-- Aggregated D1 scan jobs only. Offline-only hits do not create a server job.
-- The old worker used the start time twice. Omit those zero intervals.
WITH usage AS (
 SELECT scan_id, SUM(estimated_cost_microusd) AS cost, COUNT(*) AS attempts
 FROM ai_usage_log WHERE scan_id IS NOT NULL GROUP BY scan_id
), samples AS (
 SELECT COALESCE(p.product_type, 'unknown') AS product_type, s.status,
        p.id IS NOT NULL AS identified, p.source = 'manual' AS manual,
        CASE WHEN s.status = 'completed' AND s.updated_at > s.created_at
             THEN (julianday(s.updated_at) - julianday(s.created_at)) * 86400000 END AS elapsed_ms,
        u.cost, u.attempts
 FROM scan_jobs s LEFT JOIN products p ON p.gtin = s.gtin
 LEFT JOIN usage u ON u.scan_id = s.id
)
SELECT product_type, COUNT(*) AS jobs, SUM(identified) AS identified, COALESCE(SUM(manual),0) AS manual,
       SUM(status != 'completed') AS pending_or_failed, COUNT(elapsed_ms) AS timed_jobs,
       ROUND(AVG(elapsed_ms)) AS mean_completion_ms, COALESCE(SUM(attempts),0) AS ai_attempts,
       SUM(cost) / 1000000.0 AS estimated_usd
FROM samples GROUP BY product_type ORDER BY product_type;
