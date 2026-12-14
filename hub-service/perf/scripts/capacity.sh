#!/usr/bin/env bash
# 1단계(A·B·C) 결과 폴더들에서 처리 능력(초당 주문 수)을 계산해 중앙값을 출력합니다 (#287)
# 사용법: bash capacity.sh <결과 폴더> [결과 폴더 ...]
#
# 처리 능력 = 측정 구간(k6 시나리오 measure)의 첫 주문 완료 시각부터 <측정 시간>초 안에 끝난 주문 수 ÷ 측정 시간
#   - 측정 시간은 그 회차의 meta.json variables.DURATION을 쓴다 (단계를 나눠 다른 DURATION으로 다시 실행해도 맞게)
#     run.sh를 DURATION 없이 실행하면 k6 스크립트 기본값(2m)으로 돌았으므로 2m으로 본다
#   - 예열 구간(warmup)은 빼고, 측정이 끝난 뒤 gracefulStop 동안 마저 끝난 주문도 뺀다
#   - 주문 결과는 가리지 않는다. A·B는 모두 성공, C는 모두 재고 부족(409)이라 각 경로의 처리 능력이 된다
# meta.json이 있고 valid가 true인 회차만 계산한다 (검증 전에 끝난 회차, 무효 회차는 뺀다).
# 출력: 첫 줄에 중앙값(소수 첫째 자리), 이어서 회차별 값 (폴더 이름 \t 값)
set -euo pipefail
[ $# -gt 0 ] || { echo "사용법: bash capacity.sh <결과 폴더> [결과 폴더 ...]" >&2; exit 1; }

# meta.json에서 "유효 여부 측정초"를 읽는다. meta.json이 없으면 빈 값
read_meta() {
    [ -f "$1/meta.json" ] || return 0
    node -e '
        const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        // DURATION이 없으면 k6 스크립트 기본값 (order-like-decrease.js: __ENV.DURATION || "2m")
        const d = String((m.variables || {}).DURATION || "2m");
        const n = parseFloat(d);
        const secs = d.endsWith("m") ? n * 60 : n;
        process.stdout.write(`${m.valid === true} ${Number.isFinite(secs) ? secs : ""}`);
    ' "$1/meta.json"
}

values=()
per_run=""
for dir in "$@"; do
    read -r valid secs <<<"$(read_meta "$dir")"
    if [ "${valid:-}" != true ]; then
        echo "meta.json이 없거나 무효 회차라 뺍니다: $dir" >&2
        continue
    fi
    if [ -z "${secs:-}" ]; then
        echo "meta.json에 측정 시간(DURATION)이 없어 뺍니다: $dir" >&2
        continue
    fi
    # k6.csv 열: 1 metric_name, 2 timestamp(ms), 12 scenario
    v=$(awk -F, -v secs="$secs" '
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
