#!/usr/bin/env bash
# 1단계(A·B·C) 결과 폴더들에서 처리 능력(초당 주문 수)을 계산해 중앙값을 출력합니다 (#287)
# 사용법: bash capacity.sh <측정 시간(초)> <결과 폴더> [결과 폴더 ...]
#
# 처리 능력 = 측정 구간(k6 시나리오 measure)의 첫 주문 완료 시각부터 <측정 시간>초 안에 끝난 주문 수 ÷ 측정 시간
#   - 예열 구간(warmup)은 빼고, 측정이 끝난 뒤 gracefulStop 동안 마저 끝난 주문도 뺀다
#   - 주문 결과는 가리지 않는다. A·B는 모두 성공, C는 모두 재고 부족(409)이라 각 경로의 처리 능력이 된다
# 무효 회차(INVALID 파일이 있는 폴더)는 빼고 계산한다.
# 출력: 첫 줄에 중앙값(소수 첫째 자리), 이어서 회차별 값 (폴더 이름 \t 값)
set -euo pipefail
SECONDS_MEASURED=${1:?측정 시간(초)을 주세요}
shift

values=()
for dir in "$@"; do
    if [ -e "$dir/INVALID" ]; then
        echo "무효 회차라 뺍니다: $dir" >&2
        continue
    fi
    # k6.csv 열: 1 metric_name, 2 timestamp(ms), 12 scenario
    v=$(awk -F, -v secs="$SECONDS_MEASURED" '
        $1 == "orders" && $12 == "measure" { ts[n++] = $2 }
        END {
            if (n == 0) { print "none"; exit }
            first = ts[0]; for (i = 1; i < n; i++) if (ts[i] < first) first = ts[i]
            limit = first + secs * 1000; c = 0
            for (i = 0; i < n; i++) if (ts[i] < limit) c++
            printf "%.1f", c / secs
        }' "$dir/k6.csv")
    if [ "$v" = none ]; then
        echo "측정 구간 주문이 없습니다: $dir" >&2
        continue
    fi
    values+=("$v")
    per_run+="$(basename "$dir")	$v"$'\n'
done

if [ ${#values[@]} -eq 0 ]; then
    echo "계산할 유효 회차가 없습니다" >&2
    exit 1
fi
# 중앙값 (짝수 개면 가운데 두 값의 평균)
printf '%s\n' "${values[@]}" | sort -n | awk '{ a[n++] = $1 } END { if (n % 2) printf "%.1f\n", a[int(n/2)]; else printf "%.1f\n", (a[n/2-1] + a[n/2]) / 2 }'
printf '%s' "$per_run"
