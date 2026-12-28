-- Internal read-only diagnostic, not an SLA. Run via publication-queue-probe.sh.
-- Field order: health, overdue_due_count, overdue_max_seconds, stuck_publishing_count,
-- stuck_publishing_max_seconds, historical_unknown_delivery_count.
WITH observed AS (
  SELECT status, provider_error_code,
    CASE WHEN status IN ('SCHEDULED', 'QUEUED') AND scheduled_at IS NOT NULL
      THEN CURRENT_TIMESTAMP - GREATEST(scheduled_at, next_retry_at) END AS due_age,
    CASE WHEN status = 'PUBLISHING'
      THEN CURRENT_TIMESTAMP - COALESCE(last_attempt_at, updated_at) END AS claim_age
  FROM publications
  WHERE status IN ('SCHEDULED', 'QUEUED', 'PUBLISHING')
     OR provider_error_code = 'AMBIGUOUS_DELIVERY'
), summary AS (
  SELECT
    count(*) FILTER (WHERE due_age >= interval '15 minutes') AS overdue,
    max(floor(EXTRACT(EPOCH FROM due_age))) FILTER (WHERE due_age >= interval '15 minutes')::bigint AS oldest_due,
    count(*) FILTER (WHERE claim_age >= interval '15 minutes') AS stuck,
    max(floor(EXTRACT(EPOCH FROM claim_age))) FILTER (WHERE claim_age >= interval '15 minutes')::bigint AS oldest_claim,
    count(*) FILTER (WHERE provider_error_code = 'AMBIGUOUS_DELIVERY') AS unknown
  FROM observed
)
SELECT CASE WHEN overdue > 0 OR stuck > 0 THEN 'ATTENTION' ELSE 'OK' END,
       overdue, COALESCE(oldest_due, 0), stuck, COALESCE(oldest_claim, 0), unknown
FROM summary;
