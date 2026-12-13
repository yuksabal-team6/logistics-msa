-- 트랜잭션이 열려 있는 hub 연결 수 (#287)
-- k6가 끝나도 hub는 order(k6)가 포기한 요청까지 끝까지 처리한다.
-- run.sh는 이 값이 0이 될 때까지 기다린 뒤 verify.sql을 실행한다 (idle in transaction 포함).

\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on

SELECT count(*)
FROM pg_stat_activity
WHERE datname = current_database()
  AND application_name = 'PostgreSQL JDBC Driver'
  AND xact_start IS NOT NULL;
