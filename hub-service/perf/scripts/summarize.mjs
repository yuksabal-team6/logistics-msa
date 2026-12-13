// 측정 결과 계산 (#287)
// run.sh가 남긴 회차 폴더(k6.csv, locks.csv, hikari.log, docker-stats.csv, pc-cpu.csv, stall.csv, verify.txt, meta.json)로
// 이슈 "기록" 항목의 지표를 계산한다. 외부 라이브러리 없이 Node 18 이상으로 실행한다.
//
// 사용법 (hub-service/perf에서)
//   node scripts/summarize.mjs <측정 이름>        예) node scripts/summarize.mjs base
//     → results/<이름>-p*-*-r*/ 회차마다 summary.json·timeseries.csv를 만들고 (예열 회차 -w는 뺌)
//       results/<이름>-summary.md에 조건별 중앙값 표를 쓴다
//   node scripts/summarize.mjs --run <결과 폴더>  한 회차만 계산 (summary.json·timeseries.csv)
//
// 시각 기준
//   - k6 지표 시각은 요청·주문이 끝난 시각(유닉스 ms). 시작 시각 = 끝난 시각 − 걸린 시간
//   - locks.csv·stall.csv(DB 세션 시간대)와 pc-cpu.csv(PC 시간)는 시간대 표기가 없어 KST(+09:00)로 읽는다
//     (측정 DB 컨테이너 TZ=Asia/Seoul, 측정 PC도 KST)
// 정의
//   - 시간 초과: k6 요청 오류 코드 1050 (5초 제한). 기록된 시간은 5초보다 약간 짧을 수 있어 시간 값으로 세지 않는다
//   - 연결 오류: 상태 0이면서 시간 초과가 아닌 요청
//   - 1단계(A·B·C) 지표는 측정 구간(k6 시나리오 measure)만 쓴다. 처리 능력은 capacity.sh와 같은 방식
//   - 품절 시각(S): 품귀 상품 차감이 마지막으로 200을 받은 시각 (hub 커밋 시각이 아니라 k6가 응답을 받은 시각)
//   - 선착순 역전(S): 재고를 받은 주문 중, 시간 초과로 실패한 주문 가운데 가장 먼저 온 주문보다 늦게 도착한 주문 수
//     도착 순서 = k6가 주문을 시작한 순서(seq). hub가 줄을 선 순서와 조금 다를 수 있어 근사값
//   - D 정상화 시간: 지연이 끝난 초부터, "평소 수준"인 초가 10초 연속 이어지기 시작한 초까지
//     평소 수준 = 그 초에 끝난 요청이 있고, 시간 초과 0, 그 초의 응답 p95 ≤ 평소 구간 초별 p95의 최대치,
//     잠금 대기 세션 ≤ 평소 최대치 (이슈의 "평소 p95 × 2"는 잡음에 흔들려 바꿈, scenarioD 주석)
//     평소 = 지연 시작 전 25초 (k6 시작 직후 몇 초는 VU 생성으로 PC CPU가 튀어서 뺀다)
//   - D 줄 해소 시간: 지연이 끝난 초부터 커넥션 풀 대기(Hikari waiting)가 평소 최대치로 돌아온 초까지

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const TZ = '+09:00';
const TIMEOUT_CODE = '1050';

// ---------- 공통 도구 ----------
// 요청 수만 개 배열에 Math.min(...배열)을 쓰면 호출 스택을 넘으므로 반복문으로 구한다
function minOf(values) { let m = Infinity; for (const v of values) if (v < m) m = v; return m; }
function maxOf(values) { let m = -Infinity; for (const v of values) if (v > m) m = v; return m; }
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
function stats(values) {
  const s = Float64Array.from(values).sort();
  return {
    count: s.length,
    p50: round(percentile(s, 50)),
    p95: round(percentile(s, 95)),
    p99: round(percentile(s, 99)),
    max: round(s.length ? s[s.length - 1] : null),
  };
}
function round(v, digits = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
function median(values) {
  const v = values.filter((x) => x !== null && x !== undefined && !Number.isNaN(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
function parseTags(s) {
  const out = {};
  if (!s) return out;
  for (const part of s.split('&')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}
// 따옴표가 있는 줄만 정식으로 나눈다 (k6 CSV는 쉼표가 든 값만 따옴표로 감싼다)
function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
const localMs = (s) => Date.parse(s.replace(' ', 'T') + TZ);
function readLines(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '') : [];
}

// ---------- 회차 하나 읽기 ----------
async function loadK6(file) {
  const requests = []; // { start, end, dur, status, timeout, connError, kind, product, scenario }
  const orders = []; // { start, end, dur, result, product, seq, scenario }
  const dropped = {};
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let header = true;
  for await (const line of rl) {
    if (header) { header = false; continue; }
    const name = line.slice(0, line.indexOf(','));
    if (name !== 'http_req_duration' && name !== 'order_duration' && name !== 'dropped_iterations') continue;
    const c = splitCsv(line);
    const end = Number(c[1]);
    const value = Number(c[2]);
    const scenario = c[11];
    if (name === 'dropped_iterations') {
      dropped[scenario] = (dropped[scenario] || 0) + value;
      continue;
    }
    const tags = parseTags(c[17]);
    if (name === 'http_req_duration') {
      const status = Number(c[13] || 0);
      const timeout = c[5] === TIMEOUT_CODE;
      requests.push({
        start: end - value, end, dur: value, status, timeout,
        connError: status === 0 && !timeout,
        kind: tags.kind, product: tags.product, scenario,
      });
    } else {
      const meta = parseTags(c[18]);
      orders.push({
        start: end - value, end, dur: value, result: tags.result, product: tags.product,
        seq: Number(meta.seq), scenario,
      });
    }
  }
  return { requests, orders, dropped };
}

function loadLocks(dir) {
  return readLines(path.join(dir, 'locks.csv')).slice(1).map((l) => {
    const c = l.split(',');
    return { t: localMs(c[0]), active: +c[1], lockWait: +c[3], openTx: +c[5] };
  }).filter((x) => !Number.isNaN(x.t));
}
function loadHikari(dir) {
  return readLines(path.join(dir, 'hikari.log')).map((l) => {
    const m = l.match(/^(\S+)\s.*total=(\d+), active=(\d+), idle=(\d+), waiting=(\d+)/);
    return m ? { t: Date.parse(m[1]), active: +m[3], waiting: +m[5] } : null;
  }).filter(Boolean);
}
function loadDockerStats(dir) {
  return readLines(path.join(dir, 'docker-stats.csv')).slice(1).map((l) => {
    const c = l.split(',');
    return { t: Number(c[0]), name: c[1], cpu: parseFloat(c[2]) };
  }).filter((x) => !Number.isNaN(x.cpu));
}
function loadPcCpu(dir) {
  return readLines(path.join(dir, 'pc-cpu.csv')).slice(1).map((l) => {
    const c = splitCsv(l);
    const [md, time] = c[0].split(' ');
    const [mo, d, y] = md.split('/');
    return { t: localMs(`${y}-${mo}-${d}T${time}`), cpu: parseFloat(c[1]), perf: parseFloat(c[2]) };
  }).filter((x) => !Number.isNaN(x.cpu));
}
function loadStall(dir) {
  const out = {};
  for (const l of readLines(path.join(dir, 'stall.csv'))) {
    const [k, v] = l.split(',');
    out[k] = localMs(v);
  }
  return out.locked ? out : null;
}
function loadVerify(dir) {
  const out = {};
  for (const l of readLines(path.join(dir, 'verify.txt'))) {
    const c = l.split('|').map((x) => x.trim());
    if (c.length === 3 && c[0] && c[0] !== 'check_name' && !c[0].startsWith('-')) out[c[0]] = { value: Number(c[1]), result: c[2] };
  }
  return out;
}

// ---------- 지표 ----------
const SUCCESS = new Set(['success_first', 'success_retry']);
const TIMEOUT_FAIL = new Set(['timeout_restored', 'restore_failed']);

function requestStats(reqs) {
  const byStatus = {};
  for (const st of [200, 409]) {
    const r = reqs.filter((x) => x.status === st);
    if (r.length) byStatus[st] = stats(r.map((x) => x.dur));
  }
  return {
    count: reqs.length,
    all: stats(reqs.filter((x) => !x.timeout && !x.connError).map((x) => x.dur)),
    byStatus,
    timeouts: reqs.filter((x) => x.timeout).length,
    connErrors: reqs.filter((x) => x.connError).length,
    otherStatus: reqs.filter((x) => x.status !== 0 && x.status !== 200 && x.status !== 409).length,
  };
}
function orderStats(orders) {
  const results = {};
  for (const o of orders) results[o.result] = (results[o.result] || 0) + 1;
  return { count: orders.length, results, duration: stats(orders.map((o) => o.dur)) };
}
function kindCounts(reqs) {
  const k = {};
  for (const r of reqs) k[r.kind] = (k[r.kind] || 0) + 1;
  return k;
}
function cpuSummary(docker, pc, from, to) {
  const inRange = (x) => x.t >= from && x.t <= to;
  const out = {};
  for (const name of ['hub-perf-hub', 'hub-perf-postgres', 'hub-perf-k6']) {
    const v = docker.filter((x) => x.name === name && inRange(x)).map((x) => x.cpu);
    if (v.length) out[name] = { avg: round(v.reduce((a, b) => a + b, 0) / v.length), max: round(maxOf(v)) };
  }
  const p = pc.filter(inRange).map((x) => x.cpu);
  if (p.length) out.pc = { avg: round(p.reduce((a, b) => a + b, 0) / p.length), max: round(maxOf(p)), samples: p.length };
  return out;
}
function sampleSummary(samples, key, from, to) {
  const v = samples.filter((x) => x.t >= from && x.t <= to).map((x) => x[key]);
  if (!v.length) return null;
  return { avg: round(v.reduce((a, b) => a + b, 0) / v.length), max: maxOf(v), samples: v.length };
}

// 1초 단위 시계열. 요청 수는 시작한 초, 결과·시간 초과·응답 시간은 끝난 초에 센다
function buildTimeseries(t0, reqs, orders, locks, hikari, docker, pc) {
  const rows = new Map();
  const row = (t) => {
    const s = Math.floor((t - t0) / 1000);
    if (!rows.has(s)) rows.set(s, { s, kinds: {}, results: {}, timeouts: 0, durs: [], hotDurs: [], otherDurs: [], lockWait: null, hikariWaiting: null, hubCpu: null, pcCpu: null });
    return rows.get(s);
  };
  for (const r of reqs) {
    row(r.start).kinds[r.kind] = (row(r.start).kinds[r.kind] || 0) + 1;
    const e = row(r.end);
    if (r.timeout) e.timeouts++;
    else if (!r.connError) {
      e.durs.push(r.dur);
      (r.product === 'hot' ? e.hotDurs : e.otherDurs).push(r.dur);
    }
  }
  for (const o of orders) {
    const e = row(o.end);
    const key = `${o.product}_${o.result}`;
    e.results[key] = (e.results[key] || 0) + 1;
  }
  const maxInto = (samples, key, field) => {
    for (const x of samples) {
      if (x.t < t0) continue;
      const e = row(x.t);
      e[field] = Math.max(e[field] ?? 0, x[key]);
    }
  };
  maxInto(locks, 'lockWait', 'lockWait');
  maxInto(hikari, 'waiting', 'hikariWaiting');
  maxInto(docker.filter((x) => x.name === 'hub-perf-hub'), 'cpu', 'hubCpu');
  maxInto(pc, 'cpu', 'pcCpu');
  return [...rows.values()].sort((a, b) => a.s - b.s);
}
function timeseriesCsv(series) {
  const kinds = ['decrease_first', 'decrease_retry', 'restore'];
  const results = ['hot_success_first', 'hot_success_retry', 'hot_insufficient', 'hot_timeout_restored', 'hot_restore_failed', 'other_success_first', 'other_success_retry', 'other_timeout_restored'];
  const head = ['second', ...kinds.map((k) => `req_${k}`), ...results.map((r) => `order_${r}`), 'timeouts', 'p95_ms', 'hot_p95_ms', 'other_p95_ms', 'lock_wait', 'hikari_waiting', 'hub_cpu', 'pc_cpu'];
  const p95 = (v) => (v.length ? round(percentile(Float64Array.from(v).sort(), 95)) : '');
  const lines = [head.join(',')];
  for (const r of series) {
    lines.push([
      r.s, ...kinds.map((k) => r.kinds[k] || 0), ...results.map((k) => r.results[k] || 0), r.timeouts,
      p95(r.durs), p95(r.hotDurs), p95(r.otherDurs),
      r.lockWait ?? '', r.hikariWaiting ?? '', r.hubCpu ?? '', r.pcCpu ?? '',
    ].join(','));
  }
  return lines.join('\n') + '\n';
}

function phaseOneMetrics(meta, k6) {
  const reqs = k6.requests.filter((r) => r.scenario === 'measure');
  const orders = k6.orders.filter((o) => o.scenario === 'measure');
  const secs = toSeconds(meta.variables.DURATION || '2m');
  const first = minOf(orders.map((o) => o.end));
  const inWindow = orders.filter((o) => o.end < first + secs * 1000);
  return {
    window: { from: first, to: first + secs * 1000 },
    capacity: round(inWindow.length / secs),
    successPerSecond: round(inWindow.filter((o) => SUCCESS.has(o.result)).length / secs),
    requests: requestStats(reqs),
    orders: orderStats(orders),
    requestKinds: kindCounts(reqs),
    amplification: round(reqs.length / orders.length, 3),
  };
}

function phaseTwoThreeCommon(k6) {
  const { requests: reqs, orders } = k6;
  const from = minOf(reqs.map((r) => r.start));
  const to = maxOf(orders.map((o) => o.end));
  const secs = (to - from) / 1000;
  const byProduct = {};
  for (const p of ['hot', 'other']) {
    const r = reqs.filter((x) => x.product === p);
    const o = orders.filter((x) => x.product === p);
    if (!o.length) continue;
    byProduct[p] = {
      requests: requestStats(r),
      orders: orderStats(o),
      requestKinds: kindCounts(r),
      amplification: round(r.length / o.length, 3),
    };
  }
  return {
    window: { from, to },
    totalSeconds: round(secs),
    throughput: round(orders.length / secs),
    successThroughput: round(orders.filter((o) => SUCCESS.has(o.result)).length / secs),
    requests: requestStats(reqs),
    orders: orderStats(orders),
    requestKinds: kindCounts(reqs),
    amplification: round(reqs.length / orders.length, 3),
    dropped: k6.dropped,
    byProduct,
  };
}

function scenarioS(k6) {
  const hotReq = k6.requests.filter((r) => r.product === 'hot');
  const hotOrders = k6.orders.filter((o) => o.product === 'hot');
  const okDecrease = hotReq.filter((r) => r.status === 200 && r.kind !== 'restore');
  const t0 = minOf(k6.requests.map((r) => r.start));
  const soldOut = okDecrease.length ? maxOf(okDecrease.map((r) => r.end)) : null;
  const before = soldOut === null ? hotReq : hotReq.filter((r) => r.start < soldOut);
  const after = soldOut === null ? [] : hotReq.filter((r) => r.start >= soldOut);
  const timeoutFailed = hotOrders.filter((o) => TIMEOUT_FAIL.has(o.result));
  const failedWhileStock = soldOut === null ? timeoutFailed : timeoutFailed.filter((o) => o.start < soldOut);
  const firstFailedSeq = timeoutFailed.length ? minOf(timeoutFailed.map((o) => o.seq)) : null;
  const reversal = firstFailedSeq === null ? 0 : hotOrders.filter((o) => SUCCESS.has(o.result) && o.seq > firstFailedSeq).length;
  return {
    soldOutSecond: soldOut === null ? null : round((soldOut - t0) / 1000),
    beforeSoldOut: { ...requestStats(before) },
    afterSoldOut: { ...requestStats(after) },
    insufficientWaitAfterSoldOut: stats(after.filter((r) => r.status === 409).map((r) => r.dur)),
    timeoutFailedWhileStockLeft: failedWhileStock.length,
    reversal,
  };
}

function scenarioD(k6, stall, series, t0) {
  if (!stall) return null;
  const lockSec = Math.floor((stall.locked - t0) / 1000);
  const releaseSec = Math.floor((stall.released - t0) / 1000);
  const baseRows = series.filter((r) => r.s >= lockSec - 25 && r.s < lockSec);
  const baseDurs = Float64Array.from(baseRows.flatMap((r) => r.durs)).sort();
  const baseP95 = percentile(baseDurs, 95);
  const secP95 = (r) => percentile(Float64Array.from(r.durs).sort(), 95);
  // 평소에도 초 단위 p95는 크게 흔들린다 (base 측정: 초별 중앙값 6~15ms, 최대 43~231ms).
  // 이슈에 적은 "평소 p95의 2배"로 판정하면 정상화 시간이 같은 조건에서 2~66초로 흔들려,
  // 평소 구간에서 가장 나빴던 초의 p95를 기준으로 쓴다 (평소에도 나오는 값이면 정상)
  const baseSecP95Max = maxOf([0, ...baseRows.filter((r) => r.durs.length).map(secP95)]);
  const baseLock = maxOf([0, ...baseRows.map((r) => r.lockWait ?? 0)]);
  const baseHikari = maxOf([0, ...baseRows.map((r) => r.hikariWaiting ?? 0)]);
  const normal = (r) => {
    if (!r || r.durs.length === 0 || r.timeouts > 0) return false;
    return secP95(r) <= baseSecP95Max && (r.lockWait ?? 0) <= baseLock;
  };
  const bySec = new Map(series.map((r) => [r.s, r]));
  const lastSec = series.length ? series[series.length - 1].s : releaseSec;
  let recovered = null;
  for (let s = releaseSec; s + 9 <= lastSec; s++) {
    let ok = true;
    for (let i = 0; i < 10; i++) if (!normal(bySec.get(s + i))) { ok = false; break; }
    if (ok) { recovered = s; break; }
  }
  // 줄 해소: 지연이 풀린 뒤 커넥션 풀 대기(Hikari waiting, 1초 표본)가 평소 최대치 이하로 처음 돌아온 초
  const drained = series.find((r) => r.s >= releaseSec && r.hikariWaiting !== null && r.hikariWaiting <= baseHikari);
  const afterRelease = k6.requests.filter((r) => r.start >= stall.released);
  return {
    stallSeconds: round((stall.released - stall.locked) / 1000, 2),
    lockSecond: lockSec,
    releaseSecond: releaseSec,
    baseline: { p95: round(baseP95), secP95Max: round(baseSecP95Max), lockWaitMax: baseLock, hikariWaitingMax: baseHikari, seconds: baseRows.length },
    queueDrainSeconds: drained ? drained.s - releaseSec : null,
    recoverySeconds: recovered === null ? null : recovered - releaseSec,
    timeoutsAfterRelease: afterRelease.filter((r) => r.timeout).length,
    retryAndRestoreAfterRelease: afterRelease.filter((r) => r.kind !== 'decrease_first').length,
    timeoutsTotal: k6.requests.filter((r) => r.timeout).length,
  };
}

function toSeconds(v) {
  const s = String(v);
  if (s.endsWith('m')) return Number(s.slice(0, -1)) * 60;
  if (s.endsWith('s')) return Number(s.slice(0, -1));
  return Number(s);
}

async function summarizeRun(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const k6 = await loadK6(path.join(dir, 'k6.csv'));
  const locks = loadLocks(dir);
  const hikari = loadHikari(dir);
  const docker = loadDockerStats(dir);
  const pc = loadPcCpu(dir);
  const verify = loadVerify(dir);
  const scenario = meta.scenario;

  const summary = { label: meta.label, scenario, variables: meta.variables, seed: meta.seed, valid: meta.valid, verify: verify.overall?.result ?? null };
  let window;
  if (['A', 'B', 'C'].includes(scenario)) {
    Object.assign(summary, phaseOneMetrics(meta, k6));
    window = summary.window;
  } else {
    Object.assign(summary, phaseTwoThreeCommon(k6));
    window = summary.window;
  }
  summary.hikariWaiting = sampleSummary(hikari, 'waiting', window.from, window.to);
  summary.lockWait = sampleSummary(locks, 'lockWait', window.from, window.to);
  summary.cpu = cpuSummary(docker, pc, window.from, window.to);
  summary.consistency = Object.fromEntries(Object.entries(verify).map(([k, v]) => [k, v.value]));

  const t0 = minOf(k6.requests.map((r) => r.start));
  const series = buildTimeseries(t0, k6.requests, k6.orders, locks, hikari, docker, pc);
  if (scenario === 'S') summary.s = scenarioS(k6);
  if (scenario === 'D') summary.d = scenarioD(k6, loadStall(dir), series, t0);

  // 정합성 교차 확인: k6가 복원까지 실패로 본 주문 수 = DB에서 차감만 남고 복원이 없는 주문 중 k6가 실패로 본 수여야 함.
  // DB 로그는 회차마다 지워지므로 여기서는 k6 쪽 수만 남긴다 (verify.sql이 DB 쪽 불변식을 이미 확인)
  summary.restoreFailedOrders = k6.orders.filter((o) => o.result === 'restore_failed').length;

  // window 시각은 표에 쓰지 않으므로 사람이 읽는 형태로 바꾼다
  summary.window = { from: new Date(window.from).toISOString(), to: new Date(window.to).toISOString() };
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(dir, 'timeseries.csv'), timeseriesCsv(series));
  return summary;
}

// ---------- 조건별 표 ----------
function conditionOf(label, name) {
  // <이름>-p2-S-x2-cap600-r1 → p2-S-x2-cap600
  return label.slice(name.length + 1).replace(/-r\d+$/, '');
}
function fmt(v, unit = '') {
  if (v === null || v === undefined) return '-';
  return `${Number.isInteger(v) ? v : v.toFixed(1)}${unit}`;
}
function rangeCell(values, unit = '') {
  const v = values.filter((x) => x !== null && x !== undefined);
  if (!v.length) return '-';
  const med = median(v);
  if (v.length === 1) return fmt(med, unit);
  return `${fmt(med, unit)} (${fmt(minOf(v))}~${fmt(maxOf(v))})`;
}
function table(head, rows) {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function writeReport(name, summaries) {
  const groups = new Map();
  for (const s of summaries) {
    const c = conditionOf(s.label, name);
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(s);
  }
  const col = (list, f) => list.map((s) => { try { return f(s); } catch { return null; } });
  const out = [];
  out.push(`# 측정 결과 요약: ${name}`);
  out.push('');
  out.push(`scripts/summarize.mjs가 만든 표. 칸은 "중앙값 (최소~최대)", 회차 ${summaries.length}개 (예열 회차 제외). 응답 시간 단위 ms.`);
  out.push(`무효 회차: ${summaries.filter((s) => !s.valid).length}개, 정합성 FAIL: ${summaries.filter((s) => s.verify !== 'PASS').length}개`);

  const p1 = [...groups.entries()].filter(([c]) => c.startsWith('p1-'));
  if (p1.length) {
    out.push('', '## 1단계: 처리 능력', '');
    out.push(table(
      ['조건', '회차', '처리 능력(건/초)', '성공(건/초)', '응답 p50', 'p95', 'p99', '최대', '시간 초과', '풀 대기 최대', '잠금 대기 최대', 'hub CPU 평균(%)', 'PC CPU 평균(%)'],
      p1.map(([c, l]) => [c, l.length,
        rangeCell(col(l, (s) => s.capacity)), rangeCell(col(l, (s) => s.successPerSecond)),
        rangeCell(col(l, (s) => s.requests.all.p50)), rangeCell(col(l, (s) => s.requests.all.p95)),
        rangeCell(col(l, (s) => s.requests.all.p99)), rangeCell(col(l, (s) => s.requests.all.max)),
        rangeCell(col(l, (s) => s.requests.timeouts)), rangeCell(col(l, (s) => s.hikariWaiting?.max)),
        rangeCell(col(l, (s) => s.lockWait?.max)), rangeCell(col(l, (s) => s.cpu['hub-perf-hub']?.avg)),
        rangeCell(col(l, (s) => s.cpu.pc?.avg))]),
    ));
  }

  const p2 = [...groups.entries()].filter(([c]) => c.startsWith('p2-'));
  if (p2.length) {
    out.push('', '## 2단계: 품귀 몰림 (S)', '');
    out.push('### 품귀 상품', '');
    out.push(table(
      ['조건', '회차', '성공 주문', '재고 부족', '시간 초과 실패', '재고 남았는데 실패', '선착순 역전', '품절(초)', '품절 전 p95', '품절 후 409 대기 p95', '최대 응답', '시간 초과 요청', '증폭(요청/주문)', '못 보낸 주문'],
      p2.map(([c, l]) => [c, l.length,
        rangeCell(col(l, (s) => (s.byProduct.hot.orders.results.success_first || 0) + (s.byProduct.hot.orders.results.success_retry || 0))),
        rangeCell(col(l, (s) => s.byProduct.hot.orders.results.insufficient || 0)),
        rangeCell(col(l, (s) => (s.byProduct.hot.orders.results.timeout_restored || 0) + (s.byProduct.hot.orders.results.restore_failed || 0))),
        rangeCell(col(l, (s) => s.s.timeoutFailedWhileStockLeft)), rangeCell(col(l, (s) => s.s.reversal)),
        rangeCell(col(l, (s) => s.s.soldOutSecond)), rangeCell(col(l, (s) => s.s.beforeSoldOut.all.p95)),
        rangeCell(col(l, (s) => s.s.insufficientWaitAfterSoldOut.p95)), rangeCell(col(l, (s) => s.byProduct.hot.requests.all.max)),
        rangeCell(col(l, (s) => s.byProduct.hot.requests.timeouts)), rangeCell(col(l, (s) => s.byProduct.hot.amplification)),
        rangeCell(col(l, (s) => s.dropped.rush || 0))]),
    ));
    out.push('', '### 다른 상품 (배경 부하) 과 자원', '');
    out.push(table(
      ['조건', '회차', '다른 상품 주문', '못 보낸 다른 상품 주문', '다른 상품 p50', 'p95', 'p99', '시간 초과', '풀 대기 최대', '잠금 대기 최대', 'hub CPU 평균(%)', 'PC CPU 평균(%)', 'PC CPU 최대(%)'],
      p2.map(([c, l]) => [c, l.length,
        rangeCell(col(l, (s) => s.byProduct.other.orders.count)), rangeCell(col(l, (s) => s.dropped.background || 0)),
        rangeCell(col(l, (s) => s.byProduct.other.requests.all.p50)), rangeCell(col(l, (s) => s.byProduct.other.requests.all.p95)),
        rangeCell(col(l, (s) => s.byProduct.other.requests.all.p99)), rangeCell(col(l, (s) => s.byProduct.other.requests.timeouts)),
        rangeCell(col(l, (s) => s.hikariWaiting?.max)), rangeCell(col(l, (s) => s.lockWait?.max)),
        rangeCell(col(l, (s) => s.cpu['hub-perf-hub']?.avg)), rangeCell(col(l, (s) => s.cpu.pc?.avg)), rangeCell(col(l, (s) => s.cpu.pc?.max))]),
    ));
  }

  const p3 = [...groups.entries()].filter(([c]) => c.startsWith('p3-'));
  if (p3.length) {
    out.push('', '## 3단계: 일시 지연 후 회복 (D)', '');
    out.push(table(
      ['조건', '회차', '실제 지연(초)', '줄 해소(초)', '정상화(초)', '평소 p95', '첫 시도 성공', '재시도 후 성공', '시간 초과→복원', '복원 실패', '시간 초과 요청', '해제 후 시간 초과', '해제 후 재시도·복원 요청', '증폭(요청/주문)', '못 보낸 주문', '최대 응답', '주문 소요 p95', '풀 대기 최대', 'PC CPU 최대(%)'],
      p3.map(([c, l]) => [c, l.length,
        rangeCell(col(l, (s) => s.d.stallSeconds)), rangeCell(col(l, (s) => s.d.queueDrainSeconds)),
        rangeCell(col(l, (s) => s.d.recoverySeconds)),
        rangeCell(col(l, (s) => s.d.baseline.p95)),
        rangeCell(col(l, (s) => s.orders.results.success_first || 0)), rangeCell(col(l, (s) => s.orders.results.success_retry || 0)),
        rangeCell(col(l, (s) => s.orders.results.timeout_restored || 0)), rangeCell(col(l, (s) => s.orders.results.restore_failed || 0)),
        rangeCell(col(l, (s) => s.d.timeoutsTotal)), rangeCell(col(l, (s) => s.d.timeoutsAfterRelease)),
        rangeCell(col(l, (s) => s.d.retryAndRestoreAfterRelease)), rangeCell(col(l, (s) => s.amplification)),
        rangeCell(col(l, (s) => s.dropped.steady || 0)), rangeCell(col(l, (s) => s.requests.all.max)),
        rangeCell(col(l, (s) => s.orders.duration.p95)), rangeCell(col(l, (s) => s.hikariWaiting?.max)),
        rangeCell(col(l, (s) => s.cpu.pc?.max))]),
    ));
  }

  out.push('', '## 정합성', '');
  out.push(table(
    ['조건', '회차', '정합성', '음수 재고', '재고 불일치', '중복 로그', '복원 수량 불일치', '품귀 판매 불일치', '차감 후 복원된 주문', 'k6 복원 실패 주문'],
    [...groups.entries()].map(([c, l]) => [c, l.length,
      l.every((s) => s.verify === 'PASS') ? 'PASS' : 'FAIL',
      rangeCell(col(l, (s) => s.consistency.negative_stock)), rangeCell(col(l, (s) => s.consistency.stock_mismatch)),
      rangeCell(col(l, (s) => s.consistency.duplicate_logs)), rangeCell(col(l, (s) => s.consistency.restore_mismatch)),
      rangeCell(col(l, (s) => s.consistency.hot_sold_mismatch)), rangeCell(col(l, (s) => s.consistency.orders_decreased_restored)),
      rangeCell(col(l, (s) => s.restoreFailedOrders))]),
  ));
  return out.join('\n') + '\n';
}

// ---------- 실행 ----------
const args = process.argv.slice(2);
// fileURLToPath: 경로에 공백이 있어도 %20 같은 인코딩 없이 실제 경로로 바꾼다
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'results');
if (args[0] === '--run') {
  const s = await summarizeRun(path.resolve(args[1]));
  console.log(JSON.stringify(s, null, 2));
} else if (args[0]) {
  const name = args[0];
  const dirs = fs.readdirSync(root)
    .filter((d) => d.startsWith(`${name}-p`) && /-r\d+$/.test(d) && fs.existsSync(path.join(root, d, 'meta.json')))
    .sort();
  if (!dirs.length) {
    console.error(`결과 폴더가 없습니다: ${root}/${name}-p*-r*`);
    process.exit(1);
  }
  const summaries = [];
  for (const d of dirs) {
    process.stdout.write(`${d} ... `);
    const t = Date.now();
    summaries.push(await summarizeRun(path.join(root, d)));
    console.log(`${((Date.now() - t) / 1000).toFixed(1)}s`);
  }
  const report = path.join(root, `${name}-summary.md`);
  fs.writeFileSync(report, writeReport(name, summaries));
  console.log(`\n${report}`);
} else {
  console.error('사용법: node scripts/summarize.mjs <측정 이름> | --run <결과 폴더>');
  process.exit(1);
}
