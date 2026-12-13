# 후보 B(상대 서비스 장애 시 빠른 실패) 측정 도우미. 게이트웨이(localhost:8080) 경유, MASTER는 docker-compose.it.yml의 itmaster.
# 상태(state.json)·결과(measure.log)는 실행한 폴더에 쓴다. 저장소 밖 폴더에서 실행할 것.
# 사용: python bm.py <명령> [인자]
#   setup N        : 업체 1곳 + 비활성 상품 N개를 만들어 state.json에 붙인다
#   delete K [tag] : state의 상품 K개를 순서대로 삭제하며 시간·상태 기록 (502면 상품을 남겨 재사용)
#   par K [tag]    : 상품 K개 동시 삭제 + 그동안 상품 단건 조회를 반복해 시간 기록
#   get K [tag]    : 상품 단건 조회 K회
import json, sys, time, random, string, urllib.request, urllib.error, threading, os, datetime
sys.stdout.reconfigure(encoding="utf-8")
BASE = "http://localhost:8080"
HERE = os.getcwd()
STATE = os.path.join(HERE, "state.json")
LOG = os.path.join(HERE, "measure.log")
SEOUL = "00000000-0000-0000-0000-000000000001"

def call(method, path, token=None, body=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read(); st = r.status
    except urllib.error.HTTPError as e:
        raw = e.read(); st = e.code
    ms = (time.perf_counter() - t0) * 1000
    try:
        js = json.loads(raw) if raw else None
    except Exception:
        js = None
    return st, ms, js

def record(line):
    stamp = datetime.datetime.now().strftime("%H:%M:%S.%f")[:-3]
    line = f"{stamp} {line}"
    print(line)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")

def master():
    st, _, js = call("POST", "/api/v1/auth/login", body={"username": "itmaster", "password": "ItMaster1!"})
    assert st == 200, (st, js)
    return js["data"]["accessToken"]

def load():
    return json.load(open(STATE, encoding="utf-8")) if os.path.exists(STATE) else {"products": []}

def save(s):
    json.dump(s, open(STATE, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

def setup(n):
    tok = master(); s = load()
    sfx = "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))
    user = "b" + sfx
    st, _, js = call("POST", "/api/v1/auth/register", body={"username": user, "password": "ItUser12!",
        "slackId": "U" + user.upper() + "00000000", "email": user + "@it.test"})
    assert st == 201, (st, js)
    uid = js["data"]["userId"]
    st, _, js = call("PATCH", f"/api/v1/users/{uid}/role", tok, {"role": "COMPANY"}); assert st == 200, (st, js)
    st, _, js = call("POST", "/api/v1/companies", tok, {"companyName": "[B] 빠른 실패 " + sfx, "hubId": SEOUL,
        "ownerId": uid, "address": "측정 주소"}); assert st == 201, (st, js)
    cid = js["data"]["companyId"]
    for i in range(n):
        st, _, js = call("POST", f"/api/v1/companies/{cid}/products", tok,
                         {"productName": f"[B] 상품 {sfx}-{i}", "description": "측정", "unitPrice": 1000})
        assert st == 201, (st, js)
        pid = js["data"]["productId"]
        st, _, js = call("PATCH", f"/api/v1/products/{pid}/status", tok, {"active": False}); assert st == 200, (st, js)
        s["products"].append(pid)
    s["company"] = cid; save(s)
    print("ready", len(s["products"]))

def delete(k, tag):
    tok = master(); s = load()
    for i in range(k):
        pid = s["products"][0]
        st, ms, js = call("DELETE", f"/api/v1/products/{pid}", tok)
        code = (js or {}).get("error", {}) or {}
        record(f"[{tag}] 삭제 {i+1}/{k}: {st} {ms:.1f}ms {code.get('code','')}")
        if st == 200:
            s["products"].pop(0); save(s)

def get(k, tag):
    tok = master(); s = load()
    for i in range(k):
        st, ms, _ = call("GET", f"/api/v1/products/{s['products'][-1]}", tok)
        record(f"[{tag}] 조회 {i+1}/{k}: {st} {ms:.1f}ms")

def par(k, tag):
    tok = master(); s = load()
    pids = s["products"][:k]
    probe = s["products"][-1]
    results = [None] * k
    def one(i):
        results[i] = call("DELETE", f"/api/v1/products/{pids[i]}", tok, timeout=120)[:2]
    ths = [threading.Thread(target=one, args=(i,)) for i in range(k)]
    t0 = time.perf_counter()
    for t in ths: t.start()
    gets = []
    while any(t.is_alive() for t in ths) or time.perf_counter() - t0 < 12:
        st, ms, _ = call("GET", f"/api/v1/products/{probe}", tok)
        gets.append((round((time.perf_counter() - t0) * 1000), st, round(ms, 1)))
        time.sleep(0.2)
    for t in ths: t.join()
    total = (time.perf_counter() - t0) * 1000
    times = sorted(r[1] for r in results)
    codes = {}
    for r in results: codes[r[0]] = codes.get(r[0], 0) + 1
    record(f"[{tag}] 동시 삭제 {k}건 전체 {total:.1f}ms, 상태 {codes}, 개별 최소 {times[0]:.1f} / 중앙 {times[k//2]:.1f} / 최대 {times[-1]:.1f}ms")
    record(f"[{tag}] 그동안 조회 {len(gets)}회: " + ", ".join(f"{g[2]}ms({g[1]})" for g in gets))

if __name__ == "__main__":
    cmd = sys.argv[1]
    tag = sys.argv[3] if len(sys.argv) > 3 else cmd
    {"setup": lambda: setup(int(sys.argv[2])), "delete": lambda: delete(int(sys.argv[2]), tag),
     "get": lambda: get(int(sys.argv[2]), tag), "par": lambda: par(int(sys.argv[2]), tag)}[cmd]()
