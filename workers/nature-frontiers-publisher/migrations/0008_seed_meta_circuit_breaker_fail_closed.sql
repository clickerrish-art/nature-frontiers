-- A missing circuit-breaker row must never be interpreted as a closed breaker.
-- Existing owner-reviewed state is preserved; only a missing row is seeded open.
INSERT OR IGNORE INTO publisher_circuit_breaker
  (id, is_open, reason, opened_at, opened_by, updated_at)
VALUES
  (1, 1, 'fail_closed_initial_state', CURRENT_TIMESTAMP, 'system', CURRENT_TIMESTAMP);
