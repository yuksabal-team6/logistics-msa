// 측정 결과 그래프 (#287)
// summarize.mjs가 만든 회차별 summary.json·timeseries.csv로 SVG 그래프를 만든다. 외부 라이브러리 없이 Node 18 이상.
// 개선 후 재측정 때도 같은 스크립트로 같은 모양·같은 축 범위의 그래프를 만든다 (--compare로 축을 맞출 측정 이름을 준다).
//
// 사용법 (hub-service/perf에서, summarize를 먼저 실행)
//   node scripts/plot.mjs <측정 이름> [--compare <다른 측정 이름>]
//   → results/<이름>-plots/*.svg
//
// 그래프
//   capacity.svg              1단계 처리 능력 (A·B·C 중앙값)
//   s-timeline-<조건>.svg     S 초별: 끝난 주문(품귀 성공·재고 부족·다른 상품) / 응답 p95(품귀·다른 상품) / 커넥션 풀 대기
//   s-other-p95.svg           S 다른 상품 응답 p95 (배수 × 상한)
//   d-timeline-cap<N>.svg     D 초별 hub 요청(첫 차감·재시도·복원) + 시간 초과, 지연 3·10·20초를 위아래로
// 대표 회차: 조건마다 회차 중 핵심 지표가 중앙값인 회차 (S: 다른 상품 p95, D: 줄 해소 시간). 그래프 제목에 회차를 적는다
// 그래프 문구의 조건(예열·측정 시간, 회차 수, 배경 부하)은 summary.json에서 읽는다. 결과 해석은 README에 둔다
//
// 색 (데이터 시각화 기준 팔레트, 색각 이상 구분 검증 통과)
//   계열 1 파랑 #257de0, 2 주황 #f47230, 3 청록 #00b894. 시간 초과는 상태색(위험) #dc3c3d에 이름표를 함께 단다
//   주황·청록은 흰 바탕 대비가 3:1 아래라 범례를 항상 두고, 수치는 README 표로도 남긴다
//   축이 둘인 그래프는 만들지 않는다. 단위가 다른 값은 패널을 나눠 x축(초)만 같이 쓴다

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const C = {
  s1: '#257de0', s2: '#f47230', s3: '#00b894', critical: '#dc3c3d',
  ink: '#191919', ink2: '#666666', grid: '#e7e7e7', axis: '#c2c2c2', surface: '#ffffff', band: '#f2f2f2',
};
const FONT = 'system-ui, -apple-system, "Segoe UI", "Malgun Gothic", sans-serif';
const W = 960;
const M = { left: 64, right: 24 };

// ---------- 데이터 ----------
const args = process.argv.slice(2);
const NAME = args[0];
const COMPARE = args.includes('--compare') ? args[args.indexOf('--compare') + 1] : null;
if (!NAME) {
  console.error('사용법: node scripts/plot.mjs <측정 이름> [--compare <다른 측정 이름>]');
  process.exit(1);
}
// fileURLToPath: 경로에 공백이 있어도 %20 같은 인코딩 없이 실제 경로로 바꾼다
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'results');

function loadRuns(name) {
  return fs.readdirSync(root)
    .filter((d) => d.startsWith(`${name}-p`) && /-r\d+$/.test(d) && fs.existsSync(path.join(root, d, 'summary.json')))
    .sort()
    .map((d) => ({
      dir: d,
      cond: d.slice(name.length + 1).replace(/-r\d+$/, ''),
      run: d.match(/-(r\d+)$/)[1],
      s: JSON.parse(fs.readFileSync(path.join(root, d, 'summary.json'), 'utf8')),
    }));
}
function loadSeries(dir) {
  const lines = fs.readFileSync(path.join(root, dir, 'timeseries.csv'), 'utf8').trim().split(/\r?\n/);
  const head = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const c = l.split(',');
    const o = {};
    head.forEach((h, i) => { o[h] = c[i] === '' ? null : Number(c[i]); });
    return o;
  });
}
function groupBy(runs) {
  const g = new Map();
  for (const r of runs) {
    if (!g.has(r.cond)) g.set(r.cond, []);
    g.get(r.cond).push(r);
  }
  return g;
}
function median(v) {
  const a = v.filter((x) => x !== null && x !== undefined).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
// 핵심 지표가 중앙값인 회차 (같으면 회차 번호가 앞선 것)
// 지표가 없는 회차(null, 예: 관측 구간 안에 줄이 해소되지 않음)는 0으로 보지 않고 고르는 대상에서 뺀다.
// 모든 회차가 null이면 회차 번호가 앞선 것을 쓰고, 그래프에 미관측으로 표시한다
function representative(list, metric) {
  const observed = list.filter((r) => Number.isFinite(metric(r.s)));
  const pool = observed.length ? observed : list;
  const sorted = [...pool].sort((a, b) => (metric(a.s) ?? 0) - (metric(b.s) ?? 0) || a.run.localeCompare(b.run));
  return sorted[Math.floor((sorted.length - 1) / 2)];
}
// k6 시간 값(30s, 2m)을 그래프 문구로
const durText = (v) => String(v ?? '?').replace(/^(\d+(?:\.\d+)?)m$/, '$1분').replace(/^(\d+(?:\.\d+)?)s$/, '$1초');
// 조건마다 회차 수: 같으면 "3회", 다르면 "2~3회"
const runsText = (lists) => {
  const ns = lists.map((l) => l.length);
  const lo = Math.min(...ns);
  const hi = Math.max(...ns);
  return lo === hi ? `${lo}회` : `${lo}~${hi}회`;
};

// ---------- SVG 도구 ----------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmtNum = (v) => {
  if (v === null || v === undefined) return '-';
  const a = Math.abs(v);
  if (a >= 10000) return `${Math.round(v / 1000)}K`;
  if (a >= 1000) return Math.round(v).toLocaleString('en-US');
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(a < 10 ? 1 : 0);
};
function niceMax(v) {
  if (!v || v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
function ticks(max, n = 4) {
  const step = niceMax(max / n);
  const out = [];
  for (let v = 0; v <= max + 1e-9; v += step) out.push(Math.round(v * 1000) / 1000);
  return out;
}
const text = (x, y, s, { size = 12, fill = C.ink2, anchor = 'start', weight = 400, baseline = 'auto' } = {}) =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" font-weight="${weight}" dominant-baseline="${baseline}">${esc(s)}</text>`;
function svgDoc(height, body, title) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" font-family='${FONT}' role="img" aria-label="${esc(title)}">\n<title>${esc(title)}</title>\n<rect width="${W}" height="${height}" fill="${C.surface}"/>\n${body}\n</svg>\n`;
}
// 글자 폭 추정 (12px 기준: 한글 약 12px, 그 밖 약 7px). 범례 간격과 줄바꿈에 쓴다
function textWidth(s, size = 12) {
  let w = 0;
  for (const ch of s) w += /[ㄱ-힝]/.test(ch) ? 12 : 7;
  return (w * size) / 12;
}
function header(title, subtitle) {
  return text(M.left, 28, title, { size: 16, fill: C.ink, weight: 600 }) + (subtitle ? text(M.left, 48, subtitle, { size: 12 }) : '');
}
// 범례: 색 표식 + 이름 (글자는 항상 본문 색)
function legend(x, y, items) {
  let cx = x;
  let out = '';
  for (const it of items) {
    out += it.line
      ? `<line x1="${cx}" y1="${y - 4}" x2="${cx + 16}" y2="${y - 4}" stroke="${it.color}" stroke-width="2" stroke-linecap="round"/>`
      : `<rect x="${cx}" y="${y - 10}" width="12" height="12" rx="2" fill="${it.color}"/>`;
    out += text(cx + 20, y, it.label, { size: 12, fill: C.ink });
    cx += 20 + textWidth(it.label) + 24;
  }
  return out;
}

// 패널: x(초)를 함께 쓰는 시계열 칸 하나
function panel({ top, height, xMax, yMax, yLabel, title }) {
  const x0 = M.left;
  const x1 = W - M.right;
  const ymax = niceMax(yMax);
  const sx = (v) => x0 + (v / xMax) * (x1 - x0);
  const sy = (v) => top + height - (Math.min(v, ymax) / ymax) * height;
  let g = '';
  if (title) g += text(x0, top - 10, title, { size: 13, fill: C.ink, weight: 600 });
  for (const t of ticks(ymax)) {
    g += `<line x1="${x0}" y1="${sy(t)}" x2="${x1}" y2="${sy(t)}" stroke="${t === 0 ? C.axis : C.grid}" stroke-width="1"/>`;
    g += text(x0 - 8, sy(t) + 4, fmtNum(t), { size: 11, anchor: 'end' });
  }
  if (yLabel) g += text(x0 - 8, top - 10, yLabel, { size: 11, anchor: 'end' });
  return { g, sx, sy, x0, x1, top, height, ymax };
}
function xAxis(p, xMax, label) {
  let g = '';
  const step = xMax > 150 ? 30 : xMax > 60 ? 20 : 10;
  for (let t = 0; t <= xMax; t += step) g += text(p.sx(t), p.top + p.height + 16, String(t), { size: 11, anchor: 'middle' });
  g += text(p.x1, p.top + p.height + 34, label, { size: 11, anchor: 'end' });
  return g;
}
// 세로 표식 (몰림 시작·품절 등). 글자는 겹치지 않게 칸 위쪽에 둔다
function marker(p, x, label, opts = {}) {
  const X = p.sx(x);
  return `<line x1="${X}" y1="${p.top}" x2="${X}" y2="${p.top + p.height}" stroke="${C.ink2}" stroke-width="1" stroke-dasharray="${opts.dash ? '3 3' : ''}"/>` +
    (label ? text(X + 4, p.top + 12 + (opts.row || 0) * 14, label, { size: 11, fill: C.ink }) : '');
}
// 초별 쌓은 막대. 막대 사이 1px 바탕색 틈 (초 단위 막대가 좁아 2px이면 막대가 사라짐)
function stackedColumns(p, rows, xMax, keys) {
  const bw = Math.max(1, (p.x1 - p.x0) / xMax - 1);
  let g = '';
  for (const r of rows) {
    if (r.second < 0 || r.second >= xMax) continue;
    let acc = 0;
    const tip = [`${r.second}초`];
    for (const k of keys) {
      const v = k.value(r) || 0;
      if (v <= 0) continue;
      const yTop = p.sy(acc + v);
      const yBot = p.sy(acc);
      g += `<rect x="${p.sx(r.second).toFixed(1)}" y="${yTop.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, yBot - yTop).toFixed(1)}" fill="${k.color}"/>`;
      acc += v;
      tip.push(`${k.label} ${v}`);
    }
    if (acc > 0) g += `<rect x="${p.sx(r.second).toFixed(1)}" y="${p.top}" width="${(bw + 1).toFixed(1)}" height="${p.height}" fill="transparent"><title>${esc(tip.join(', '))}</title></rect>`;
  }
  return g;
}
function lineSeries(p, rows, xMax, value, color, width = 2) {
  let d = '';
  let pen = false;
  for (const r of rows) {
    const v = value(r);
    if (r.second < 0 || r.second > xMax || v === null || v === undefined) { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${p.sx(r.second + 0.5).toFixed(1)},${p.sy(v).toFixed(1)}`;
    pen = true;
  }
  return d ? `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"/>` : '';
}

// ---------- 그래프 ----------
function capacityChart(runs) {
  const g = groupBy(runs.filter((r) => r.cond.startsWith('p1-')));
  const items = [
    ['p1-A', 'A 한 행 집중 (재고 충분)'],
    ['p1-B', 'B 상품 1000개 분산'],
    ['p1-C', 'C 한 행, 재고 0 (재고 부족 응답)'],
  ].filter(([c]) => g.has(c)).map(([c, label]) => {
    const l = g.get(c);
    return {
      label,
      v: median(l.map((r) => r.s.capacity)),
      min: Math.min(...l.map((r) => r.s.capacity)),
      max: Math.max(...l.map((r) => r.s.capacity)),
      hubCpu: median(l.map((r) => r.s.cpu['hub-perf-hub']?.avg)),
      pcCpu: median(l.map((r) => r.s.cpu.pc?.avg)),
      n: l.length,
      variables: l[0].s.variables,
    };
  });
  if (!items.length) return null;
  const a = items.find((it) => it.label.startsWith('A '));
  const b = items.find((it) => it.label.startsWith('B '));
  const ratio = a && b ? ` (A는 B의 ${Math.round((a.v / b.v) * 100)}%)` : '';
  const pcBound = items.filter((it) => it.pcCpu >= 90).map((it) => `${it.label.split(' ')[0]}(PC 평균 ${Math.round(it.pcCpu)}%)`);
  const top = 80;
  const rowH = 56;
  const labelW = 230;
  const x0 = M.left + labelW;
  const x1 = W - M.right - 160;
  const max = niceMax(Math.max(...items.map((i) => i.max)));
  const sx = (v) => x0 + (v / max) * (x1 - x0);
  const v0 = items[0].variables;
  let body = header(`1단계 처리 능력${ratio}`, `초당 처리한 주문 수, 예열 ${durText(v0.WARMUP)} 뒤 ${durText(v0.DURATION)} 측정, ${runsText(items.map((it) => ({ length: it.n })))} 중앙값 (가는 선: 최소~최대). 동시 사용자 200, 로컬 PC 한 대`);
  for (const t of ticks(max, 5)) {
    body += `<line x1="${sx(t)}" y1="${top - 8}" x2="${sx(t)}" y2="${top + rowH * items.length}" stroke="${t === 0 ? C.axis : C.grid}"/>`;
    body += text(sx(t), top + rowH * items.length + 16, fmtNum(t), { size: 11, anchor: 'middle' });
  }
  items.forEach((it, i) => {
    const cy = top + i * rowH + rowH / 2;
    const h = 24;
    body += text(M.left, cy + 4, it.label, { size: 13, fill: C.ink });
    const w = sx(it.v) - x0;
    // 끝만 둥근 막대 (기준선 쪽은 각지게)
    body += `<path d="M${x0},${cy - h / 2} h${w - 4} a4,4 0 0 1 4,4 v${h - 8} a4,4 0 0 1 -4,4 h${-(w - 4)} z" fill="${C.s1}"><title>${esc(`${it.label}: 초당 ${it.v}건 (최소 ${it.min} ~ 최대 ${it.max})`)}</title></path>`;
    body += `<line x1="${sx(it.min)}" y1="${cy}" x2="${sx(it.max)}" y2="${cy}" stroke="${C.ink}" stroke-width="1"/>`;
    body += text(sx(it.max) + 8, cy + 4, `${fmtNum(it.v)}건/초`, { size: 13, fill: C.ink, weight: 600 });
    body += text(sx(it.max) + 8, cy + 20, `hub CPU ${Math.round(it.hubCpu)}% · PC ${Math.round(it.pcCpu)}%`, { size: 11 });
  });
  const y = top + rowH * items.length + 40;
  body += text(M.left, y, 'hub CPU 100% = 코어 1개 분량. 해석은 README 참고.', { size: 11 });
  if (pcBound.length) body += text(M.left, y + 16, `PC CPU 평균 90% 이상: ${pcBound.join(', ')} → PC가 한계라 hub 한계보다 낮게 나왔을 수 있음.`, { size: 11 });
  return svgDoc(y + (pcBound.length ? 32 : 16), body, '1단계 처리 능력');
}

function sTimeline(rep, runCount, xMaxFixed, yFixed) {
  const rows = loadSeries(rep.dir);
  const s = rep.s;
  const v = s.variables;
  const xMax = xMaxFixed;
  const hotOk = (r) => (r.order_hot_success_first || 0) + (r.order_hot_success_retry || 0);
  const keys = [
    { label: '품귀 상품 성공', color: C.s1, value: hotOk },
    { label: '품귀 상품 재고 부족', color: C.s2, value: (r) => r.order_hot_insufficient },
    { label: '다른 상품 성공', color: C.s3, value: (r) => (r.order_other_success_first || 0) + (r.order_other_success_retry || 0) },
  ];
  const sold = s.s.soldOutSecond;
  let y = 96;
  let body = header(
    `품귀 몰림 S: 정점 = 처리 능력 × ${rep.cond.match(/x(\d+)/)[1]}, 동시 상한 ${v.MAX_VUS}`,
    `정점 초당 ${v.PEAK_RATE}건 · 품귀 재고 ${s.seed.hotStock}개 · 다른 상품 배경 초당 ${v.BG_RATE}건 · ${rep.dir} (${runCount}회 중 다른 상품 p95 중앙값 회차)`,
  );
  body += legend(M.left, 72, keys.map((k) => ({ label: k.label, color: k.color })));
  const marks = (p, labels) =>
    marker(p, 5, labels ? '정점 시작' : '', { dash: true }) + marker(p, 35, labels ? '감소 시작' : '', { dash: true }) +
    (sold !== null ? marker(p, sold, labels ? `품절 ${sold}초` : '', { row: 1 }) : '');

  const p1 = panel({ top: y + 20, height: 170, xMax, yMax: yFixed.orders, yLabel: '건/초', title: '초마다 끝난 주문' });
  body += p1.g + stackedColumns(p1, rows, xMax, keys) + marks(p1, true);
  y = p1.top + p1.height + 50;

  const p2 = panel({ top: y + 20, height: 150, xMax, yMax: yFixed.p95, yLabel: 'ms', title: '초별 응답 시간 p95 (시간 초과 요청 제외, 5초 제한)' });
  body += p2.g + lineSeries(p2, rows, xMax, (r) => r.hot_p95_ms, C.s1) + lineSeries(p2, rows, xMax, (r) => r.other_p95_ms, C.s3) + marks(p2, false);
  body += legend(W - M.right - 300, p2.top - 10, [{ label: '품귀 상품', color: C.s1, line: true }, { label: '다른 상품', color: C.s3, line: true }]);
  y = p2.top + p2.height + 50;

  const p3 = panel({ top: y + 20, height: 110, xMax, yMax: 200, yLabel: '요청', title: 'hub 커넥션 풀 대기 (Hikari waiting, 1초 표본). 200 근처 = Tomcat 스레드 200개가 모두 대기' });
  body += p3.g + lineSeries(p3, rows, xMax, (r) => r.hikari_waiting, C.s1) + marks(p3, false);
  body += xAxis(p3, xMax, '몰림 시작 후 초');
  y = p3.top + p3.height + 62;
  const sum = s.byProduct;
  body += text(M.left, y, `시간 초과 ${s.requests.timeouts}건 · 품절 후 재고 부족 응답 대기 p95 ${fmtNum(s.s.insufficientWaitAfterSoldOut.p95)}ms · 다른 상품 p95 ${fmtNum(sum.other.requests.all.p95)}ms`, { size: 12, fill: C.ink });
  body += text(M.left, y + 18, `동시 상한 때문에 보내지 못한 주문: 품귀 상품 ${s.dropped.rush || 0}건, 다른 상품 ${s.dropped.background || 0}건 (order 앞에서 막힌 주문)`, { size: 12, fill: C.ink });
  return svgDoc(y + 36, body, `품귀 몰림 S ${rep.cond}`);
}

function sOtherP95(runs, yMaxFixed) {
  const g = groupBy(runs.filter((r) => r.cond.startsWith('p2-')));
  const mults = [...new Set([...g.keys()].map((c) => Number(c.match(/x(\d+)/)[1])))].sort((a, b) => a - b);
  const caps = [...new Set([...g.keys()].map((c) => Number(c.match(/cap(\d+)/)[1])))].sort((a, b) => a - b);
  if (!mults.length) return null;
  const colors = [C.s1, C.s2];
  const top = 100;
  const h = 260;
  const x0 = M.left;
  const x1 = W - M.right;
  const max = niceMax(yMaxFixed);
  const sy = (v) => top + h - (v / max) * h;
  const lists = [...g.values()];
  const bgRates = [...new Set(lists.flat().map((r) => r.s.variables.BG_RATE))].join('·');
  let body = header('품귀 몰림 중 다른 상품 응답 시간', `품귀 상품과 무관한 상품 주문의 응답 시간 p95 (ms), 조건마다 ${runsText(lists)} 중앙값 (가는 선: 최소~최대). 배경 부하 초당 ${bgRates}건, 로컬 PC 한 대`);
  body += legend(M.left, 72, caps.map((c, i) => ({ label: `동시 상한 ${c} (order ${c / 200}대)`, color: colors[i] })));
  for (const t of ticks(max, 4)) {
    body += `<line x1="${x0}" y1="${sy(t)}" x2="${x1}" y2="${sy(t)}" stroke="${t === 0 ? C.axis : C.grid}"/>`;
    body += text(x0 - 8, sy(t) + 4, fmtNum(t), { size: 11, anchor: 'end' });
  }
  const groupW = (x1 - x0) / mults.length;
  const bw = 24;
  mults.forEach((m, gi) => {
    const cx = x0 + groupW * (gi + 0.5);
    body += text(cx, top + h + 20, `정점 = 처리 능력 × ${m}`, { size: 12, fill: C.ink, anchor: 'middle' });
    caps.forEach((c, ci) => {
      const l = g.get(`p2-S-x${m}-cap${c}`);
      if (!l) return;
      const vals = l.map((r) => r.s.byProduct.other.requests.all.p95);
      const v = median(vals);
      const dropped = median(l.map((r) => r.s.dropped.background || 0));
      const x = cx + (ci - caps.length / 2) * (bw + 2);
      const yTop = sy(v);
      body += `<path d="M${x},${top + h} v${-(top + h - yTop - 4)} a4,4 0 0 1 4,-4 h${bw - 8} a4,4 0 0 1 4,4 v${top + h - yTop - 4} z" fill="${colors[ci]}"><title>${esc(`× ${m}, 상한 ${c}: p95 ${v}ms (회차 ${vals.join(' / ')}), 못 보낸 다른 상품 주문 ${dropped}건`)}</title></path>`;
      body += `<line x1="${x + bw / 2}" y1="${sy(Math.min(...vals))}" x2="${x + bw / 2}" y2="${sy(Math.max(...vals))}" stroke="${C.ink}" stroke-width="1"/>`;
      body += text(x + bw / 2, sy(Math.max(...vals)) - 6, fmtNum(v), { size: 12, fill: C.ink, anchor: 'middle', weight: 600 });
    });
  });
  const y = top + h + 48;
  const all = lists.flat();
  const otherTimeouts = all.reduce((acc, r) => acc + (r.s.byProduct.other.requests.timeouts || 0), 0);
  const otherMax = Math.max(...all.map((r) => r.s.byProduct.other.requests.all.max || 0));
  body += text(M.left, y, `전체 ${all.length}회 합계: 다른 상품 요청 시간 초과 ${otherTimeouts}건, 다른 상품 최대 응답 ${fmtNum(otherMax)}ms. 해석은 README 참고.`, { size: 11 });
  return svgDoc(y + 20, body, '품귀 몰림 중 다른 상품 응답 p95');
}

function dTimeline(runs, cap, yFixed) {
  const g = groupBy(runs.filter((r) => r.cond.startsWith('p3-') && r.cond.endsWith(`cap${cap}`)));
  const stalls = [...new Set([...g.keys()].map((c) => Number(c.match(/stall(\d+)/)[1])))].sort((a, b) => a - b);
  if (!stalls.length) return null;
  const keys = [
    { label: '첫 차감', color: C.s1, value: (r) => r.req_decrease_first },
    { label: '차감 재시도', color: C.s2, value: (r) => r.req_decrease_retry },
    { label: '복원', color: C.s3, value: (r) => r.req_restore },
  ];
  const first = g.get(`p3-D-stall${stalls[0]}-cap${cap}`)[0].s;
  let body = header(
    `일시 지연 D: 품귀 상품 재고 행이 N초 막힐 때 (동시 상한 ${cap})`,
    `초마다 hub에 보낸 요청(시작 시각 기준)과 시간 초과(끝난 시각 기준). 초당 ${first.variables.RATE}건 고정 도착, 조건마다 ${runsText([...g.values()])} 중 줄 해소 시간이 중앙값인 회차`,
  );
  body += legend(M.left, 72, [...keys.map((k) => ({ label: k.label, color: k.color })), { label: '시간 초과 (5초)', color: C.critical, line: true }]);
  let y = 96;
  const xMax = 120;
  let last;
  for (const st of stalls) {
    const rep = representative(g.get(`p3-D-stall${st}-cap${cap}`), (s) => s.d.queueDrainSeconds);
    const rows = loadSeries(rep.dir);
    const d = rep.s.d;
    const p = panel({ top: y + 24, height: 120, xMax, yMax: yFixed, yLabel: '요청/초', title: `행 잠금 ${st}초 · ${rep.dir}` });
    // 잠금 구간 음영 (패널 바탕)
    body += `<rect x="${p.sx(d.lockSecond)}" y="${p.top}" width="${p.sx(d.releaseSecond) - p.sx(d.lockSecond)}" height="${p.height}" fill="${C.band}"/>`;
    body += p.g + stackedColumns(p, rows, xMax, keys) + lineSeries(p, rows, xMax, (r) => r.timeouts, C.critical);
    body += text(p.sx(d.lockSecond) + 4, p.top + 12, `잠금 ${st}초`, { size: 11, fill: C.ink });
    const res = rep.s.orders.results;
    body += text(p.x1, p.top - 10, `시간 초과 → 복원 ${res.timeout_restored || 0}건 · 재시도로 성공 ${res.success_retry || 0}건 · 줄 해소 ${Number.isFinite(d.queueDrainSeconds) ? `${d.queueDrainSeconds}초` : '관측 구간 안에 안 됨'} · 못 보낸 주문 ${rep.s.dropped.steady || 0}건`, { size: 11, fill: C.ink, anchor: 'end' });
    last = p;
    y = p.top + p.height + 30;
  }
  body += xAxis(last, xMax, 'k6 시작 후 초');
  y += 30;
  body += text(M.left, y, '음영 = 별도 세션이 재고 행을 잠근 구간. 해석은 README 참고.', { size: 11 });
  return svgDoc(y + 20, body, `일시 지연 D 상한 ${cap}`);
}

// ---------- 실행 ----------
const runs = loadRuns(NAME);
if (!runs.length) {
  console.error(`summary.json이 있는 결과 폴더가 없습니다 (${root}/${NAME}-p*-r*). summarize.mjs를 먼저 실행합니다.`);
  process.exit(1);
}
// 축 범위: 비교할 측정이 있으면 둘 중 큰 값으로 맞춘다 (개선 전/후 같은 축)
const axisRuns = COMPARE ? runs.concat(loadRuns(COMPARE)) : runs;
const sRuns = axisRuns.filter((r) => r.cond.startsWith('p2-'));
const yS = {
  orders: Math.max(1, ...sRuns.map((r) => {
    const rows = loadSeries(r.dir);
    return Math.max(...rows.map((x) => Object.keys(x).filter((k) => k.startsWith('order_')).reduce((a, k) => a + (x[k] || 0), 0)));
  })),
  p95: Math.max(1, ...sRuns.map((r) => Math.max(...loadSeries(r.dir).map((x) => Math.max(x.hot_p95_ms || 0, x.other_p95_ms || 0))))),
  // 주문이 끝난 마지막 초 + 여유, 10초 단위 (몰림 50초 + 진행 중 주문이 끝나는 시간)
  xMax: Math.ceil((Math.max(50, ...sRuns.map((r) => Math.max(...loadSeries(r.dir).filter((x) => Object.keys(x).some((k) => k.startsWith('order_') && x[k] > 0)).map((x) => x.second)))) + 5) / 10) * 10,
};
const otherP95Max = Math.max(1, ...sRuns.map((r) => r.s.byProduct.other.requests.all.p95));
const dRuns = axisRuns.filter((r) => r.cond.startsWith('p3-'));
const yD = Math.max(1, ...dRuns.map((r) => Math.max(...loadSeries(r.dir).map((x) => (x.req_decrease_first || 0) + (x.req_decrease_retry || 0) + (x.req_restore || 0)))));

const outDir = path.join(root, `${NAME}-plots`);
fs.mkdirSync(outDir, { recursive: true });
const written = [];
const save = (file, svg) => { if (svg) { fs.writeFileSync(path.join(outDir, file), svg); written.push(file); } };

save('capacity.svg', capacityChart(runs));
const gS = groupBy(runs.filter((r) => r.cond.startsWith('p2-')));
for (const [cond, list] of gS) {
  const rep = representative(list, (s) => s.byProduct.other.requests.all.p95);
  save(`s-timeline-${cond.replace('p2-S-', '')}.svg`, sTimeline(rep, list.length, yS.xMax, yS));
}
save('s-other-p95.svg', sOtherP95(runs, otherP95Max));
for (const cap of [...new Set(runs.filter((r) => r.cond.startsWith('p3-')).map((r) => Number(r.cond.match(/cap(\d+)/)[1])))]) {
  save(`d-timeline-cap${cap}.svg`, dTimeline(runs, cap, yD));
}
console.log(`${outDir}\n  ${written.join('\n  ')}`);
