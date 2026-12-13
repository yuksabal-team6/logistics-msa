#!/usr/bin/env bash
# 측정 한 회차 실행 (#287)
#   초기화(seed) → CHECKPOINT → 표본 수집 시작 → k6 (+ D는 지연 주입) → hub 열린 트랜잭션 0 대기 → 정합성 검증 → 결과 저장
# 측정 환경(perf-postgres·perf-hub)이 떠 있어야 한다 (docker-compose.perf.yml 주석 참고).
#
# 사용법: bash hub-service/perf/run.sh <결과 이름> <시나리오> [변수=값 ...]
#   예) bash run.sh a-r1 A
#       bash run.sh s-x2-cap600-r1 S PEAK_RATE=400 BG_RATE=30 MAX_VUS=600 HOT_STOCK=1600
#       bash run.sh d-stall10-cap200-r1 D RATE=100 MAX_VUS=200 STALL_SECONDS=10
#
# 시나리오별 재고 (seed.sql)
#   A·D    집중 상품 HOT_STOCK (기본 1억: 품절이 섞이지 않게 충분히 큼)
#   B      다른 상품 SPREAD_COUNT개(기본 1000) × SPREAD_STOCK(기본 1000만)
#   C      집중 상품 재고 0
#   S      집중 상품 HOT_STOCK(필수, 몰림 구간 예상 주문 수의 10%) + 다른 상품(배경 부하용)
#   smoke  집중 상품 10
# k6에 넘기는 변수: VUS WARMUP DURATION PEAK_RATE BG_RATE BG_MAX_VUS RATE D_DURATION MAX_VUS SPREAD_COUNT (k6 스크립트 주석 참고)
# D 전용: STALL_SECONDS(필수), STALL_AFTER(k6 시작 후 지연을 넣는 시각, 기본 30초)
#
# 결과: results/<결과 이름>/
#   k6.csv               k6 지표 전체 (1밀리초 시각, 요청·주문 태그와 order_id 메타데이터)
#   k6-summary.json      k6 요약, k6-stdout.txt 콘솔 출력
#   locks.csv            0.2초마다 hub DB 연결의 잠금 대기 표본 (sample-locks.sql)
#   docker-stats.csv     컨테이너별 CPU·메모리 (약 1~2초마다, docker stats가 한 번에 1초 넘게 걸림)
#   pc-cpu.csv           PC 전체 CPU 사용률·성능(부스트) 1초마다 (Windows typeperf)
#   hikari.log           hub 커넥션 풀 1초 상태 (Pool stats ... waiting=N)
#   stall.csv            D: 잠금 시작·해제 시각
#   verify.txt           정합성 검증 결과
#   meta.json            측정 조건(시나리오·변수·커밋·PC 상태·Docker 자원·JVM 옵션)과 유효 여부
# 회차가 무효면(아래 조건) meta.json의 valid가 false이고 INVALID 파일에 이유를 남긴다. 결과는 지우지 않는다.
#   정합성 FAIL / 열린 트랜잭션이 120초 안에 0이 안 됨 / k6 실패 / 주문 결과에 client_error(409 외 4xx, 예: 시드에 없는 상품 404)가 있음
#   / 측정 중 전원 모드·충전기 바뀜 / 대기 모드 진입(또는 확인 불가)
#
# 백그라운드 수집기는 hub의 열린 트랜잭션이 0이 되고 OBSERVE_AFTER초(기본 5) 뒤에 멈춘다. 멈추지 못해도 정해진 시간이 지나면 스스로 끝난다
# (Windows Git Bash에서는 백그라운드 docker exec를 kill로 멈출 수 없어, 잠금 표본은 DB 쪽에서 세션을 끝내고 docker stats는 표시 파일로 멈춘다)
set -euo pipefail
export MSYS_NO_PATHCONV=1

cd "$(dirname "$0")"
LABEL=${1:?결과 이름을 주세요 (예: a-r1)}
SCENARIO=$(echo "${2:?시나리오를 주세요 (smoke|A|B|C|S|D)}" | tr '[:lower:]' '[:upper:]')
shift 2
for kv in "$@"; do
    case "$kv" in
        *=*) export "${kv?}" ;;
        *) echo "변수는 이름=값 형식이어야 합니다: $kv" >&2; exit 1 ;;
    esac
done

OUT=results/$LABEL
if [ -e "$OUT" ]; then
    echo "이미 있는 결과 이름입니다: $OUT" >&2
    exit 1
fi

COMPOSE=(docker compose -f docker-compose.perf.yml)
psql_file() { local f=$1; shift; docker exec -i hub-perf-postgres psql -U postgres -d logistics -q "$@" <"$f"; }
psql_cmd() { docker exec -i hub-perf-postgres psql -U postgres -d logistics -qAt -c "$1"; }
to_seconds() {
    case "$1" in
        *m) echo $(( ${1%m} * 60 )) ;;
        *s) echo "${1%s}" ;;
        *) echo "$1" ;;
    esac
}
now_ms() { date +%s%3N; }
json_str() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

# ---------- 측정 전 확인 ----------
if [ "$(docker inspect -f '{{.State.Health.Status}}' hub-perf-hub 2>/dev/null)" != healthy ]; then
    echo "측정 hub(hub-perf-hub)가 떠 있지 않습니다. docker compose -f docker-compose.perf.yml up -d 후 다시 실행합니다." >&2
    exit 1
fi

# PC 상태를 읽지 못하면 직전·직후 비교가 "둘 다 unknown이라 같음"으로 통과하므로 측정하지 않는다 (TravelPay measure.sh와 같은 기준)
require_pc_state() {
    if [ -z "$1" ]; then
        echo "PC 상태를 읽지 못했습니다(pc-state.sh 출력 없음). 측정하지 않습니다." >&2
        exit 1
    fi
    if echo "$1" | grep -q '"os": "windows"' && echo "$1" | grep -q '"powerMode": "unknown"\|"charger": "unknown"'; then
        echo "PC 전원 모드나 충전기 상태를 읽지 못했습니다: $1. 측정하지 않습니다." >&2
        exit 1
    fi
}
pc_before=$(bash scripts/pc-state.sh)
require_pc_state "$pc_before"
if echo "$pc_before" | grep -q '"teamServicePorts": [1-9]' && [ "${ALLOW_TEAM_PORTS:-0}" != 1 ]; then
    echo "PC에 팀 서비스 포트(8080~8085, 8761)가 열려 있습니다: $pc_before" >&2
    echo "  IntelliJ·팀 compose로 띄운 서비스를 끄고 다시 실행합니다 (그대로 재려면 ALLOW_TEAM_PORTS=1)." >&2
    exit 1
fi

# ---------- 시나리오별 재고와 예상 시간 ----------
BIG=100000000
SPREAD_COUNT=${SPREAD_COUNT:-1000}
SPREAD_STOCK=${SPREAD_STOCK:-10000000}
case "$SCENARIO" in
    SMOKE) hot=10;                  spread=0;               k6_seconds=60 ;;
    A)     hot=${HOT_STOCK:-$BIG};  spread=0;               k6_seconds=$(( $(to_seconds "${WARMUP:-30s}") + $(to_seconds "${DURATION:-2m}") + 40 )) ;;
    B)     hot=0;                   spread=$SPREAD_COUNT;   k6_seconds=$(( $(to_seconds "${WARMUP:-30s}") + $(to_seconds "${DURATION:-2m}") + 40 )) ;;
    C)     hot=0;                   spread=0;               k6_seconds=$(( $(to_seconds "${WARMUP:-30s}") + $(to_seconds "${DURATION:-2m}") + 40 )) ;;
    S)     hot=${HOT_STOCK:?S는 HOT_STOCK이 필요합니다}; spread=$SPREAD_COUNT; k6_seconds=$(( 50 + 40 )) ;;
    D)     hot=${HOT_STOCK:-$BIG};  spread=0;               k6_seconds=$(( $(to_seconds "${D_DURATION:-120s}") + 40 ))
           : "${STALL_SECONDS:?D는 STALL_SECONDS가 필요합니다}" ;;
    *) echo "알 수 없는 시나리오: $SCENARIO (smoke|A|B|C|S|D)" >&2; exit 1 ;;
esac
# 수집 시간: k6 최대 시간 + 컨테이너 기동 여유 + 끝난 뒤 hub가 남은 요청을 처리하는 구간 관찰
collect_seconds=$(( k6_seconds + 60 ))

mkdir -p "$OUT"
echo "[1/6] 재고 초기화 (집중 상품 ${hot}, 다른 상품 ${spread}개)"
psql_file sql/seed.sql -v hot_stock="$hot" -v spread_count="$spread" -v spread_stock="$SPREAD_STOCK" >"$OUT/seed.txt"
# 앞 회차의 변경분을 디스크에 미리 써서, 이번 회차 도중에 체크포인트 쓰기가 몰리지 않게 한다
psql_cmd "CHECKPOINT" >/dev/null

echo "[2/6] 표본 수집 시작 (최대 ${collect_seconds}초)"
psql_file sql/sample-locks.sql -v interval=0.2 -v count=$(( collect_seconds * 5 )) >"$OUT/locks.csv" 2>"$OUT/locks.err" &
locks_pid=$!
stats_end=$(( $(date +%s) + collect_seconds ))
(
    echo "ts_ms,name,cpu_percent,mem_usage"
    while [ "$(date +%s)" -lt "$stats_end" ] && [ ! -e "$OUT/.stop" ]; do
        ts=$(now_ms)
        docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' 2>/dev/null | sed "s/^/${ts},/" || true
    done
) >"$OUT/docker-stats.csv" &
stats_pid=$!
if command -v typeperf >/dev/null 2>&1; then
    # % Processor Time: PC 전체 사용률(포화 확인), % Processor Performance: 기준 클럭 대비 성능(100 넘으면 부스트)
    typeperf "\\Processor Information(_Total)\\% Processor Time" "\\Processor Information(_Total)\\% Processor Performance" \
        -si 1 -sc "$collect_seconds" -f CSV -o "$(cygpath -w "$PWD/$OUT/pc-cpu.csv")" -y >/dev/null 2>&1 &
    cpu_pid=$!
else
    cpu_pid=
fi

echo "[3/6] k6 실행 (시나리오 ${SCENARIO})"
k6_env=()
for name in VUS WARMUP DURATION PEAK_RATE BG_RATE BG_MAX_VUS RATE D_DURATION MAX_VUS SPREAD_COUNT; do
    if [ -n "${!name:-}" ]; then k6_env+=(-e "$name=${!name}"); fi
done
started_epoch=$(date +%s)
started_iso=$(date -Iseconds)
set +e
"${COMPOSE[@]}" run --rm --name hub-perf-k6 -e K6_CSV_TIME_FORMAT=unix_milli k6 run -q \
    -e SCENARIO="$SCENARIO" "${k6_env[@]}" \
    --out "csv=/results/$LABEL/k6.csv" --summary-export "/results/$LABEL/k6-summary.json" \
    /scripts/k6/order-like-decrease.js >"$OUT/k6-stdout.txt" 2>&1 &
k6_pid=$!
set -e

stall_pid=
if [ "$SCENARIO" = D ]; then
    # k6가 결과 파일을 만든 시점(시나리오 시작 직전)부터 STALL_AFTER초 뒤에 지연을 넣는다
    for _ in $(seq 1 100); do [ -s "$OUT/k6.csv" ] && break; sleep 0.2; done
    (
        sleep "${STALL_AFTER:-30}"
        psql_file sql/stall-row.sql -v stall_seconds="$STALL_SECONDS" >"$OUT/stall.csv"
    ) &
    stall_pid=$!
    echo "      D: k6 시작 ${STALL_AFTER:-30}초 뒤 집중 상품 행을 ${STALL_SECONDS}초 잠금"
fi

set +e
wait "$k6_pid"
k6_exit=$?
set -e
k6_end_epoch=$(date +%s)
[ -n "$stall_pid" ] && wait "$stall_pid"

echo "[4/6] hub 열린 트랜잭션 0 대기 (최대 120초)"
open_tx_wait=-1
for i in $(seq 0 120); do
    if [ "$(psql_file sql/open-tx.sql)" = 0 ]; then open_tx_wait=$i; break; fi
    sleep 1
done
# 끝난 뒤 잠깐 더 관찰하고 수집기를 멈춘다
sleep "${OBSERVE_AFTER:-5}"
ended_epoch=$(date +%s)
touch "$OUT/.stop"
psql_cmd "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'perf-monitor'" >/dev/null
if [ -n "$cpu_pid" ]; then taskkill /F /IM typeperf.exe >/dev/null 2>&1 || true; fi

echo "[5/6] 정합성 검증"
psql_file sql/verify.sql >"$OUT/verify.txt"
verify_overall=$(grep -E '^\s*overall' "$OUT/verify.txt" | awk -F'|' '{gsub(/ /, "", $3); print $3}')
cat "$OUT/verify.txt"

docker logs hub-perf-hub --since "$started_epoch" --until "$ended_epoch" 2>&1 | grep 'Pool stats' >"$OUT/hikari.log" || true

pc_after=$(bash scripts/pc-state.sh)
standby=$(bash scripts/standby-events.sh "$started_epoch" "$ended_epoch")

echo "[6/6] 결과 저장"
wait "$locks_pid" "$stats_pid" ${cpu_pid:+"$cpu_pid"} 2>/dev/null || true
rm -f "$OUT/.stop"
# 잠금 표본 세션을 끝낼 때 나는 연결 종료 메시지는 정상이라 지운다. 다른 오류가 있으면 남긴다
grep -v -i -e 'terminat' -e 'connection to server' -e 'server closed' -e 'connection.*lost' -e 'before or while processing' -e 'abnormally' -e '^[[:space:]]*$' \
    "$OUT/locks.err" >"$OUT/locks.err.tmp" || true
mv "$OUT/locks.err.tmp" "$OUT/locks.err"
[ -s "$OUT/locks.err" ] || rm -f "$OUT/locks.err"

# ---------- 유효 여부 ----------
reasons=()
[ "$verify_overall" = PASS ] || reasons+=("정합성 검증 ${verify_overall:-결과 없음}")
[ "$open_tx_wait" -ge 0 ] || reasons+=("열린 트랜잭션이 120초 안에 0이 되지 않음")
[ "$k6_exit" = 0 ] || reasons+=("k6 종료 코드 ${k6_exit}")
# 409(재고 부족)·시간 초과·복원은 측정 대상이라 두고, 그 밖의 4xx는 잘못된 시드·요청이라 무효로 본다
# (k6에 thresholds가 없어 HTTP 오류만으로는 k6 종료 코드가 바뀌지 않는다)
client_errors=$(grep -c "^orders,.*result=client_error" "$OUT/k6.csv" || true)
[ "${client_errors:-0}" = 0 ] || reasons+=("주문 결과 client_error ${client_errors}건")
power_part() { echo "$1" | grep -o '"powerMode": "[^"]*", "charger": "[^"]*"' || true; }
[ "$(power_part "$pc_before")" = "$(power_part "$pc_after")" ] || reasons+=("측정 중 전원 모드·충전기 변경")
case "$standby" in
    0|null) ;;
    error) reasons+=("대기 모드 진입 여부를 확인하지 못함") ;;
    *) reasons+=("측정 중 대기 모드 진입 ${standby}번") ;;
esac
valid=true
if [ ${#reasons[@]} -gt 0 ]; then
    valid=false
    printf '%s\n' "${reasons[@]}" >"$OUT/INVALID"
fi

# ---------- 측정 조건 ----------
commit=$(git rev-parse --short HEAD)
# 측정한 hub 코드가 커밋과 같은지 (perf 폴더는 빼고 hub 소스·빌드 설정만 본다)
dirty=$( [ -z "$(git status --porcelain -- ../src ../build.gradle 2>/dev/null)" ] && echo false || echo true )
jvm_opts=$(docker inspect hub-perf-hub --format '{{range .Config.Env}}{{println .}}{{end}}' | grep '^JAVA_TOOL_OPTIONS=' | cut -d= -f2- | tr -s ' ')
hikari_level=$(docker inspect hub-perf-hub --format '{{range .Config.Env}}{{println .}}{{end}}' | grep '^LOGGING_LEVEL_COM_ZAXXER_HIKARI=' | cut -d= -f2-)
docker_res=$(docker info --format '{"cpus": {{.NCPU}}, "memoryBytes": {{.MemTotal}}, "serverVersion": "{{.ServerVersion}}"}')
other_containers=$(docker ps --format '{{.Names}}' | grep -v '^hub-perf-' | paste -sd, - || true)
env_json=""
for name in VUS WARMUP DURATION PEAK_RATE BG_RATE BG_MAX_VUS RATE D_DURATION MAX_VUS SPREAD_COUNT STALL_SECONDS STALL_AFTER; do
    if [ -n "${!name:-}" ]; then env_json+="${env_json:+, }$(json_str "$name"): $(json_str "${!name}")"; fi
done
reasons_json=""
for r in "${reasons[@]+"${reasons[@]}"}"; do reasons_json+="${reasons_json:+, }$(json_str "$r")"; done

cat >"$OUT/meta.json" <<EOF
{
  "label": $(json_str "$LABEL"),
  "scenario": $(json_str "$SCENARIO"),
  "variables": { $env_json },
  "seed": { "hotStock": $hot, "spreadCount": $spread, "spreadStock": $SPREAD_STOCK },
  "startedAt": $(json_str "$started_iso"),
  "startedEpoch": $started_epoch,
  "k6EndEpoch": $k6_end_epoch,
  "endedEpoch": $ended_epoch,
  "k6Exit": $k6_exit,
  "openTxWaitSeconds": $open_tx_wait,
  "verify": $(json_str "${verify_overall:-}"),
  "valid": $valid,
  "invalidReasons": [ $reasons_json ],
  "conditions": {
    "commit": $(json_str "$commit"),
    "hubSourceDirty": $dirty,
    "jvmOptions": $(json_str "$jvm_opts"),
    "hikariLogLevel": $(json_str "$hikari_level"),
    "docker": $docker_res,
    "otherContainers": $(json_str "$other_containers"),
    "pcBefore": $pc_before,
    "pcAfter": $pc_after,
    "standbyEvents": $(json_str "$standby")
  }
}
EOF

echo
echo "결과: $OUT (유효: $valid)"
grep -E 'orders\.|order_duration|http_reqs|dropped_iterations' "$OUT/k6-stdout.txt" || true
if [ "$valid" != true ]; then
    echo "무효 이유:" >&2
    sed 's/^/  - /' "$OUT/INVALID" >&2
    exit 2
fi
