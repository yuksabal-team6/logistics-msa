# Eureka 서버의 HUB-SERVICE 인스턴스 목록이 바뀔 때마다 시각을 기록한다(1초 간격). 사용: python eureka_watch.py <감시 초>
import json, sys, time, urllib.request, datetime
sys.stdout.reconfigure(encoding="utf-8")
prev = None; end = time.time() + float(sys.argv[1])
while time.time() < end:
    try:
        req = urllib.request.Request("http://localhost:8761/eureka/apps/HUB-SERVICE", headers={"Accept": "application/json"})
        d = json.load(urllib.request.urlopen(req, timeout=2))
        ins = d["application"]["instance"]
        cur = sorted((i["ipAddr"], i["status"]) for i in ins)
    except urllib.error.HTTPError as e:
        cur = f"HTTP {e.code}"
    except Exception as e:
        cur = type(e).__name__
    if cur != prev:
        print(datetime.datetime.now().strftime("%H:%M:%S.%f")[:-3], "Eureka HUB-SERVICE:", cur, flush=True)
        with open("measure.log", "a", encoding="utf-8") as f:
            f.write(datetime.datetime.now().strftime("%H:%M:%S.%f")[:-3] + f" [eureka] HUB-SERVICE: {cur}\n")
        prev = cur
    time.sleep(1)
