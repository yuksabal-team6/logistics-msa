#!/usr/bin/env bash
# 측정 전체 실행 (#287): 1단계 처리 능력 → 2단계 품귀 몰림(S) → 3단계 일시 지연 후 회복(D)
# 회차마다 run.sh를 부르고, 회차 사이에 COOLDOWN초 쉰다. 1단계 처리 능력으로 2·3단계 부하를 계산한다.
#
# 사용법: bash hub-service/perf/run-all.sh <측정 이름> [단계 목록]
#   예) bash run-all.sh base               # 1·2·3단계 전부 (약 2시간 반)
#       bash run-all.sh base 2,3           # 2·3단계만. 처리 능력은 results/base-p1-*에서 읽거나 CAP_A·CAP_B로 직접 줌
#       TRIAL=1 bash run-all.sh trial      # 시험 실행: 시간을 줄이고 조건을 하나씩만 (약 10분)
#
# 순서 섞기: 같은 PC에서 연달아 재면 시간이 지날수록 조건이 바뀌므로(발열·백그라운드), 회차마다 조건 순서를 한 칸씩 돌린다
#   예) 1단계 3회: A B C → B C A → C A B
# 2·3단계 예열: 조합마다 측정 전에 한 번씩 돌리고 버린다 (결과 이름 끝이 -w). 예열 회차는 처리 능력·결과 계산에 쓰지 않는다
#
# 부하 계산 (1단계 중앙값 기준. CAP_A = A 처리 능력, CAP_B = B 처리 능력, 초당 주문 수)
#   S 정점      = CAP_A × 배수(1, 2, 4)
#   S 재고      = 몰림 구간 예상 주문 수의 10% = 정점 × 40초(상승 5초의 절반 + 정점 30초 + 감소 15초의 절반) × 10% = 정점 × 4
#   S 배경 부하 = CAP_B × 10%
#   D 도착률    = CAP_A × 50%
#
# 바꿀 수 있는 값 (환경 변수)
#   REPEAT       조합마다 측정 횟수 (기본 3)
#   COOLDOWN     회차 사이 쉬는 시간(초) (기본 30)
#   MULTIPLIERS  S 정점 배수 (기본 "1 2 4")
#   CAPS         S·D 동시 상한 (기본 "200 600" = order 1대·3대)
#   STALLS       D 지연 시간(초) (기본 "3 10 20")
#   WARMUP·DURATION  1단계 예열·측정 시간 (기본 30s·2m)
#   CAP_A·CAP_B  처리 능력을 직접 줄 때 (1단계를 건너뛸 때)
#
# 결과: results/<측정 이름>-p<단계>-<조건>-r<회차>/ (run.sh 결과) + results/<측정 이름>-plan.tsv(회차별 상태) + -capacity.txt
set -euo pipefail
export MSYS_NO_PATHCONV=1

cd "$(dirname "$0")"
NAME=${1:?측정 이름을 주세요 (예: base)}
PHASES=${2:-1,2,3}

if [ "${TRIAL:-0}" = 1 ]; then
    : "${REPEAT:=1}" "${COOLDOWN:=5}" "${MULTIPLIERS:=2}" "${CAPS:=200}" "${STALLS:=10}"
    : "${WARMUP:=10s}" "${DURATION:=20s}" "${SKIP_WARMUP_RUNS:=1}"
fi
REPEAT=${REPEAT:-3}
COOLDOWN=${COOLDOWN:-30}
MULTIPLIERS=${MULTIPLIERS:-"1 2 4"}
CAPS=${CAPS:-"200 600"}
STALLS=${STALLS:-"3 10 20"}
WARMUP=${WARMUP:-30s}
DURATION=${DURATION:-2m}
SKIP_WARMUP_RUNS=${SKIP_WARMUP_RUNS:-0}

to_seconds() {
    case "$1" in
        *m) echo $(( ${1%m} * 60 )) ;;
        *s) echo "${1%s}" ;;
        *) echo "$1" ;;
    esac
}
round() { awk -v v="$1" 'BEGIN { printf "%d", v + 0.5 }'; }
times() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%d", a * b + 0.5 }'; }

PLAN=results/$NAME-plan.tsv
mkdir -p results
[ -e "$PLAN" ] || printf 'label\tscenario\tvariables\tstatus\tstarted\n' >"$PLAN"
runs_done=0
invalid=0

# 한 회차 실행. run.sh 종료 코드: 0 유효, 2 무효(결과는 남음, 계속 진행), 그 밖 = 측정 전 확인 실패(전체 중단)
run_one() {
    local label=$1 scenario=$2; shift 2
    if [ -e "results/$label" ]; then
        echo "== 이미 있는 회차라 건너뜁니다: $label"
        return 0
    fi
    if [ "$runs_done" -gt 0 ] && [ "$COOLDOWN" -gt 0 ]; then
        sleep "$COOLDOWN"
    fi
    echo
    echo "== $(date '+%H:%M:%S') $label ($scenario $*)"
    local started status code
    started=$(date -Iseconds)
    set +e
    bash run.sh "$label" "$scenario" "$@"
    code=$?
    set -e
    case $code in
        0) status=valid ;;
        2) status=invalid; invalid=$((invalid + 1)) ;;
        *) printf '%s\t%s\t%s\t%s\t%s\n' "$label" "$scenario" "$*" "error($code)" "$started" >>"$PLAN"
           echo "run.sh가 측정 전에 멈췄습니다 (종료 코드 $code). 전체 실행을 중단합니다." >&2
           exit 1 ;;
    esac
    printf '%s\t%s\t%s\t%s\t%s\n' "$label" "$scenario" "$*" "$status" "$started" >>"$PLAN"
    runs_done=$((runs_done + 1))
}

# 조건 목록을 회차(r)마다 한 칸씩 돌려 출력한다
rotate() {
    local r=$1; shift
    local items=("$@") n=$# i
    for ((i = 0; i < n; i++)); do echo "${items[$(( (i + r - 1) % n ))]}"; done
}

# ---------- 1단계: 처리 능력 (A·B·C) ----------
if [[ ",$PHASES," == *",1,"* ]]; then
    echo "### 1단계: 처리 능력 (A·B·C, 예열 ${WARMUP} + 측정 ${DURATION}, ${REPEAT}회)"
    for r in $(seq 1 "$REPEAT"); do
        for s in $(rotate "$r" A B C); do
            run_one "$NAME-p1-$s-r$r" "$s" WARMUP="$WARMUP" DURATION="$DURATION"
        done
    done
fi

# ---------- 처리 능력 ----------
measure_seconds=$(to_seconds "$DURATION")
capacity_of() {
    local s=$1 dirs
    dirs=$(ls -d results/"$NAME"-p1-"$s"-r* 2>/dev/null || true)
    if [ -z "$dirs" ]; then
        echo "1단계 $s 결과가 없습니다 (results/$NAME-p1-$s-r*). CAP_$s로 직접 주거나 1단계를 먼저 돌립니다." >&2
        exit 1
    fi
    # shellcheck disable=SC2086
    bash scripts/capacity.sh "$measure_seconds" $dirs
}
if [[ ",$PHASES," == *",2,"* || ",$PHASES," == *",3,"* || ",$PHASES," == *",1,"* ]]; then
    {
        echo "# 처리 능력 (초당 주문 수, 측정 구간 ${measure_seconds}초, 유효 회차 중앙값)"
        for s in A B C; do
            if out=$(capacity_of "$s" 2>/dev/null); then
                echo "CAP_$s=$(echo "$out" | head -1)"
                echo "$out" | tail -n +2 | sed 's/^/#   /'
            fi
        done
    } >"results/$NAME-capacity.txt" || true
    CAP_A=${CAP_A:-$(grep '^CAP_A=' "results/$NAME-capacity.txt" | cut -d= -f2 || true)}
    CAP_B=${CAP_B:-$(grep '^CAP_B=' "results/$NAME-capacity.txt" | cut -d= -f2 || true)}
    echo
    cat "results/$NAME-capacity.txt"
fi

# ---------- 2단계: 품귀 몰림 (S) ----------
if [[ ",$PHASES," == *",2,"* ]]; then
    : "${CAP_A:?A 처리 능력(CAP_A)을 알 수 없습니다}" "${CAP_B:?B 처리 능력(CAP_B)을 알 수 없습니다}"
    bg_rate=$(times "$CAP_B" 0.1)
    combos=()
    for m in $MULTIPLIERS; do for c in $CAPS; do combos+=("$m:$c"); done; done
    echo
    echo "### 2단계: 품귀 몰림 (S, 정점 = A 처리 능력 ${CAP_A} × {${MULTIPLIERS}}, 배경 부하 초당 ${bg_rate}, 상한 {${CAPS}})"
    s_run() {
        local combo=$1 suffix=$2 m c peak
        m=${combo%%:*}; c=${combo##*:}
        peak=$(times "$CAP_A" "$m")
        run_one "$NAME-p2-S-x$m-cap$c-$suffix" S \
            PEAK_RATE="$peak" HOT_STOCK=$((peak * 4)) BG_RATE="$bg_rate" MAX_VUS="$c"
    }
    if [ "$SKIP_WARMUP_RUNS" != 1 ]; then
        for combo in "${combos[@]}"; do s_run "$combo" w; done
    fi
    for r in $(seq 1 "$REPEAT"); do
        for combo in $(rotate "$r" "${combos[@]}"); do s_run "$combo" "r$r"; done
    done
fi

# ---------- 3단계: 일시 지연 후 회복 (D) ----------
if [[ ",$PHASES," == *",3,"* ]]; then
    : "${CAP_A:?A 처리 능력(CAP_A)을 알 수 없습니다}"
    d_rate=$(times "$CAP_A" 0.5)
    combos=()
    for st in $STALLS; do for c in $CAPS; do combos+=("$st:$c"); done; done
    echo
    echo "### 3단계: 일시 지연 후 회복 (D, 초당 ${d_rate} = A 처리 능력의 50%, 지연 {${STALLS}}초, 상한 {${CAPS}})"
    d_run() {
        local combo=$1 suffix=$2 st c
        st=${combo%%:*}; c=${combo##*:}
        run_one "$NAME-p3-D-stall$st-cap$c-$suffix" D \
            RATE="$d_rate" MAX_VUS="$c" STALL_SECONDS="$st" ${D_DURATION:+D_DURATION="$D_DURATION"}
    }
    if [ "$SKIP_WARMUP_RUNS" != 1 ]; then
        for combo in "${combos[@]}"; do d_run "$combo" w; done
    fi
    for r in $(seq 1 "$REPEAT"); do
        for combo in $(rotate "$r" "${combos[@]}"); do d_run "$combo" "r$r"; done
    done
fi

echo
echo "끝: 이번 실행 ${runs_done}회, 무효 ${invalid}회. 회차별 상태는 $PLAN"
if [ "$invalid" -gt 0 ]; then
    echo "무효 회차는 결과 폴더를 지우고 같은 명령으로 다시 실행하면 그 회차만 다시 잽니다 (있는 회차는 건너뜀)." >&2
fi
