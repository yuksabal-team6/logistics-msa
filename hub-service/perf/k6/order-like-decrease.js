// order-service처럼 hub 재고 차감을 호출하는 k6 스크립트 (#287)
// 한 반복 = 주문 1건(수량 1). order의 응답 대기·재시도·복원 규칙을 그대로 흉내 낸다. order 코드는 바꾸지 않는다.
//
// 흉내 낸 order 동작과 근거 코드
//   - 응답 대기 5초: order-service/src/main/resources/application.yml (openfeign default read-timeout 5000)
//       k6 timeout은 연결+응답 전체에 걸린다. order는 연결 대기 3초가 따로 있지만, 로컬 측정에서 연결은 즉시 되거나
//       즉시 거절되므로 차이가 없다고 보고 하나로 둔다
//   - 재시도 2번(총 3번), 대기 300ms → 450ms: common CommonFeignAutoConfiguration 기본값(max-retries 2, interval 200, max-interval 1000)
//       + FeignRetryer(Retryer.Default). feign-core 13.5의 Retryer.Default는 시도 횟수를 먼저 올린 뒤 대기를 계산해
//       대기 = interval × 1.5^(시도 횟수 - 1) = 200 × 1.5 = 300ms, 200 × 1.5² = 450ms. order는 retry-on-read-timeout을 덮어쓰지 않아 응답 지연도 재시도
//       (기준선 base 측정은 200ms → 300ms로 했다. 지연 조건 3·10·20초가 재시도 경계(약 15.5~15.75초)와 멀어 결과는 같다)
//   - 재시도 대상: 5xx·응답 지연·연결 실패 / 4xx는 재시도 없음: common FeignRetryer 주석
//   - 차감 결과별 처리: order-service OrderCreateService 4단계
//       200 → 주문 성공 / 4xx → 주문 실패, 복원 안 함 / 재시도 후에도 5xx·응답 지연 → 주문 실패 + 같은 orderId로 복원
//   - 복원도 같은 Feign 클라이언트라 같은 대기·재시도. 복원까지 실패하면 수동 처리 대상: order-service OrderCompensator
//
// 실행: run.sh가 시나리오별 환경 변수를 넘긴다. 직접 실행 예
//   docker compose -f hub-service/perf/docker-compose.perf.yml run --rm k6 run \
//     -e SCENARIO=smoke /scripts/k6/order-like-decrease.js
//
// 환경 변수
//   SCENARIO      smoke | A | B | C | S | D
//   VUS           A·B·C 동시 사용자 수 (기본 200 = order 한 대의 Tomcat 스레드)
//   WARMUP        A·B·C 예열 시간 (기본 30s, 이 구간은 scenario=warmup 태그로 분리)
//   DURATION      A·B·C 측정 시간 (기본 2m)
//   PEAK_RATE     S 정점 초당 주문 수 (필수)
//   BG_RATE       S 배경 부하 초당 주문 수 (기본 0 = 끔)
//   RATE          D 초당 주문 수 (필수)
//   D_DURATION    D 부하 시간 (기본 120s)
//   MAX_VUS       S·D 동시 진행 주문 상한 (기본 200 = order 1대, 600 = order 3대). S는 배경 부하 몫(BG_MAX_VUS)을 뺀 나머지
//   BG_MAX_VUS    S 배경 부하의 동시 상한 (기본 20). 몰림과 배경이 같은 order 스레드를 나눠 쓴다고 보고 MAX_VUS 안에서 나눈다
//   SPREAD_COUNT  다른 상품 수 (seed.sql의 spread_count와 같아야 함, 기본 1000)
//
// S·D는 VU를 상한만큼 미리 만들어 둔다(preAllocatedVUs = maxVUs). 모자랄 때 k6가 VU를 새로 만드는 속도가 늦어,
// 상한에 닿기 전에도 주문을 못 보내는(dropped_iterations) 일이 시험 실행에서 생겼다 (D, 초당 20건, 미리 50개 → 37건 누락).
// 미리 다 만들어 두면 dropped_iterations는 "동시 상한(order 스레드) 때문에 못 보낸 주문"만 뜻한다
//
// 결과 기록
//   - 모든 요청에 kind(decrease_first·decrease_retry·restore)와 product(hot·other) 태그
//   - orders 카운터: 주문 결과별 개수 (result 태그)
//   - order_duration: 주문 하나가 끝날 때까지 걸린 시간 (재시도·복원 포함)
//   - 이 반복의 모든 지표에 메타데이터 order_id·seq를 붙여 CSV에 남긴다 (summarize가 재고 로그와 맞춰 선착순을 계산)

import http from 'k6/http';
import exec from 'k6/execution';
import { sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://perf-hub:8082';
const SCENARIO = (__ENV.SCENARIO || 'smoke').toUpperCase();

// seed.sql과 같은 값
const HUB_ID = '00000000-0000-0000-0000-000000000011';
const HOT_PRODUCT_ID = 'aaaaaaaa-0000-0000-0000-000000000001';
const SPREAD_COUNT = Number(__ENV.SPREAD_COUNT || 1000);
// order가 넘기는 요청자 헤더 (hub Auditing용, 차감 로직은 보지 않음)
const USER_ID = '10000000-0000-4000-8000-000000000001';

const REQUEST_TIMEOUT = '5s';
const MAX_ATTEMPTS = 3;
const RETRY_WAITS_SECONDS = [0.3, 0.45];

// k6 시나리오 이름별 orderId 앞자리. 회차마다 seed.sql이 로그를 비우므로 회차 안에서만 겹치지 않으면 된다
const ORDER_ID_PREFIX = {
  smoke: 'e0000000',
  warmup: 'e0000001',
  measure: 'e0000002',
  rush: 'e0000003',
  background: 'e0000004',
  steady: 'e0000005',
};

const orders = new Counter('orders');
const orderDuration = new Trend('order_duration', true);

export const options = {
  scenarios: buildScenarios(),
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(95)', 'p(99)', 'max', 'count'],
  // 차감 409(재고 부족)는 정상 응답으로 본다. http_req_failed는 5xx·연결 오류·시간 초과만 센다
  setupTimeout: '10s',
};

http.setResponseCallback(http.expectedStatuses(200, 409));

function buildScenarios() {
  const vus = Number(__ENV.VUS || 200);
  const warmup = __ENV.WARMUP || '30s';
  const duration = __ENV.DURATION || '2m';
  const maxVus = Number(__ENV.MAX_VUS || 200);

  switch (SCENARIO) {
    case 'SMOKE':
      return {
        smoke: { executor: 'shared-iterations', vus: 5, iterations: 20, exec: 'hotOrder', maxDuration: '1m' },
      };

    // 1단계: 처리 능력. VU가 응답을 받자마자 다음 주문을 보내 hub가 쉬지 않게 한다
    // 예열이 끝날 때 진행 중인 반복은 끊어(gracefulStop 0) 측정 구간과 겹치지 않게 한다
    case 'A':
    case 'C':
    case 'B': {
      const fn = SCENARIO === 'B' ? 'spreadOrder' : 'hotOrder';
      return {
        warmup: { executor: 'constant-vus', vus, duration: warmup, gracefulStop: '0s', exec: fn },
        measure: { executor: 'constant-vus', vus, duration, startTime: warmup, gracefulStop: '40s', exec: fn },
      };
    }

    // 2단계: 품귀 상품 입고 직후 몰림. 5초 상승 → 30초 정점 → 15초 감소.
    // 끝난 뒤 진행 중인 주문(최대 약 31초: 차감 3번 + 복원 3번)이 끝날 때까지 40초 기다린다
    case 'S': {
      const peak = requiredNumber('PEAK_RATE');
      const bgRate = Number(__ENV.BG_RATE || 0);
      const bgMaxVus = bgRate > 0 ? Number(__ENV.BG_MAX_VUS || 20) : 0;
      const scenarios = {
        rush: {
          executor: 'ramping-arrival-rate',
          startRate: 0,
          timeUnit: '1s',
          stages: [
            { duration: '5s', target: peak },
            { duration: '30s', target: peak },
            { duration: '15s', target: 0 },
          ],
          preAllocatedVUs: maxVus - bgMaxVus,
          maxVUs: maxVus - bgMaxVus,
          gracefulStop: '40s',
          exec: 'hotOrder',
        },
      };
      if (bgRate > 0) {
        scenarios.background = {
          executor: 'constant-arrival-rate',
          rate: bgRate,
          timeUnit: '1s',
          duration: '50s',
          preAllocatedVUs: bgMaxVus,
          maxVUs: bgMaxVus,
          gracefulStop: '40s',
          exec: 'spreadOrder',
        };
      }
      return scenarios;
    }

    // 3단계: 일시 지연 후 회복. 지연(stall-row.sql)은 run.sh가 시작 30초 뒤에 넣는다
    case 'D':
      return {
        steady: {
          executor: 'constant-arrival-rate',
          rate: requiredNumber('RATE'),
          timeUnit: '1s',
          duration: __ENV.D_DURATION || '120s',
          preAllocatedVUs: maxVus,
          maxVUs: maxVus,
          gracefulStop: '40s',
          exec: 'hotOrder',
        },
      };

    default:
      throw new Error(`알 수 없는 SCENARIO: ${SCENARIO} (smoke|A|B|C|S|D)`);
  }
}

function requiredNumber(name) {
  const value = Number(__ENV[name]);
  if (!value || value <= 0) {
    throw new Error(`${name} 환경 변수가 필요합니다 (SCENARIO=${SCENARIO})`);
  }
  return value;
}

export function hotOrder() {
  placeOrder(HOT_PRODUCT_ID, 'hot');
}

export function spreadOrder() {
  const index = Math.floor(Math.random() * SPREAD_COUNT) + 1;
  placeOrder(`bbbbbbbb-0000-0000-0000-${hex12(index)}`, 'other');
}

// order의 주문 생성 4단계(재고 차감)와 실패 시 보상(재고 복원)
function placeOrder(productId, product) {
  // 도착 순번: 시나리오 안에서 반복이 시작된 순서. orderId에 담아 재고 로그와 맞춘다
  const seq = exec.scenario.iterationInTest;
  const orderId = `${ORDER_ID_PREFIX[exec.scenario.name]}-0000-4000-8000-${hex12(seq)}`;
  exec.vu.metrics.metadata.order_id = orderId;
  exec.vu.metrics.metadata.seq = String(seq);

  const body = JSON.stringify({ hubId: HUB_ID, productId, quantity: 1, orderId });
  const startedAt = Date.now();

  const decrease = callWithRetry('/internal/stocks/decrease', body, product, 'decrease_first', 'decrease_retry');
  let result;
  if (decrease.outcome === 'ok') {
    result = decrease.attempts === 1 ? 'success_first' : 'success_retry';
  } else if (decrease.outcome === 'client_error') {
    // 4xx는 order가 복원하지 않는다. 409 외의 4xx(404 등)는 시드 오류이므로 따로 센다
    result = decrease.status === 409 ? 'insufficient' : 'client_error';
  } else {
    // 결과를 알 수 없음 → order는 주문을 실패 처리하고 같은 orderId로 복원한다
    const restore = callWithRetry('/internal/stocks/restore', body, product, 'restore', 'restore');
    result = restore.outcome === 'ok' ? 'timeout_restored' : 'restore_failed';
  }

  const tags = { result, product };
  orders.add(1, tags);
  orderDuration.add(Date.now() - startedAt, tags);
}

// Feign + FeignRetryer 흉내: 4xx는 바로 끝, 5xx·응답 지연·연결 실패는 300ms → 450ms 쉬고 다시 (총 3번)
function callWithRetry(path, body, product, firstKind, retryKind) {
  let res;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    res = http.post(`${BASE_URL}${path}`, body, {
      headers: { 'Content-Type': 'application/json', 'X-User-Id': USER_ID },
      timeout: REQUEST_TIMEOUT,
      tags: { kind: attempt === 1 ? firstKind : retryKind, product, name: path },
    });
    if (res.status >= 200 && res.status < 300) {
      return { outcome: 'ok', status: res.status, attempts: attempt };
    }
    if (res.status >= 400 && res.status < 500) {
      return { outcome: 'client_error', status: res.status, attempts: attempt };
    }
    // status 0(응답 지연·연결 실패) 또는 5xx
    if (attempt < MAX_ATTEMPTS) {
      sleep(RETRY_WAITS_SECONDS[attempt - 1]);
    }
  }
  return { outcome: 'retry_exhausted', status: res.status, attempts: MAX_ATTEMPTS };
}

function hex12(n) {
  return n.toString(16).padStart(12, '0');
}
