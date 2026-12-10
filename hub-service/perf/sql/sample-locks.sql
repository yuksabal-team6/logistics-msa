-- hub DB 연결의 대기 상태를 짧은 간격으로 기록 (#287)
-- k6와 동시에 실행해, 측정 중 잠금 대기가 언제 얼마나 쌓였는지 CSV로 남긴다.
--   interval  기록 간격(초), 기본 0.2
--   count     기록 횟수, 기본 1500 (0.2초 × 1500 = 5분). run.sh가 측정 시간에 맞춰 넘긴다
--
-- hub 연결은 JDBC 기본 application_name("PostgreSQL JDBC Driver")으로 구분한다.
-- 이 모니터링 세션(perf-monitor)과 지연 주입 세션(perf-stall)은 집계에서 빠진다.
-- hub 커넥션 풀이 10개라 DB 쪽 세션은 최대 10개다. 풀을 기다리는 요청(Hikari waiting)은 여기 안 보이고 hub 로그에 남는다.
-- 모두 순간 표본이라 표본 사이에 생겼다 사라진 대기는 잡히지 않는다.
--
-- 열 (CSV)
--   ts           기록 시각
--   active       쿼리 실행 중인 hub 세션 수 (잠금 대기 포함)
--   idle_in_tx   트랜잭션을 연 채 쉬는 hub 세션 수 (앱이 다음 쿼리를 준비하는 중)
--   lock_wait    잠금을 기다리는 hub 세션 수 (wait_event_type = Lock)
--   blocked      다른 세션에 막혀 있는 hub 세션 수 (pg_blocking_pids가 비어 있지 않음)
--   open_tx      트랜잭션이 열려 있는 hub 세션 수
--   waits        대기 종류별 세션 수 (예: Lock:transactionid=3;IO:WalSync=1)

\set ON_ERROR_STOP on
\if :{?interval}
\else
  \set interval 0.2
\endif
\if :{?count}
\else
  \set count 1500
\endif

SET application_name = 'perf-monitor';
\pset format unaligned
\pset tuples_only on
\pset fieldsep ','
\pset footer off

\echo ts,active,idle_in_tx,lock_wait,blocked,open_tx,waits

WITH s AS (
    SELECT pid, state, wait_event_type, wait_event, xact_start
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND application_name = 'PostgreSQL JDBC Driver'
)
SELECT to_char(clock_timestamp(), 'YYYY-MM-DD"T"HH24:MI:SS.MS'),
       count(*) FILTER (WHERE state = 'active'),
       count(*) FILTER (WHERE state = 'idle in transaction'),
       count(*) FILTER (WHERE wait_event_type = 'Lock'),
       count(*) FILTER (WHERE cardinality(pg_blocking_pids(pid)) > 0),
       count(*) FILTER (WHERE xact_start IS NOT NULL),
       coalesce((SELECT string_agg(w || '=' || n, ';' ORDER BY w)
                 FROM (SELECT wait_event_type || ':' || wait_event AS w, count(*) AS n
                       FROM s
                       WHERE state = 'active' AND wait_event IS NOT NULL
                       GROUP BY 1) x), '')
FROM s
\watch i=:interval c=:count
