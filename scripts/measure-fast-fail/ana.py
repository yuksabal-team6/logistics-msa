# company 로그에서 cut 이후 window초 동안의 HubClient 시도·예외·요청별 소요를 센다. 사용: python ana.py 로그 HH:MM:SS [window]
import re,datetime,sys
sys.stdout.reconfigure(encoding='utf-8')
start={};end={};tries={};kinds={};per={}
cut=datetime.datetime.strptime(sys.argv[2],'%H:%M:%S'); win=float(sys.argv[3]) if len(sys.argv)>3 else 30
last={}
for l in open(sys.argv[1],encoding='utf-8',errors='replace'):
    m=re.match(r'\S+T(\d\d:\d\d:\d\d\.\d+).*?\[\s*\S*?(exec-\d+)\]',l)
    if not m: continue
    t=datetime.datetime.strptime(m.group(1),'%H:%M:%S.%f'); th=m.group(2)
    if t<cut or t>cut+datetime.timedelta(seconds=win): continue
    if 'HubClient' in l and '---> GET' in l:
        start.setdefault(th,t); tries[th]=tries.get(th,0)+1; last[th]=t
    e=re.search(r'<--- (?:ERROR (\w+).*\((\d+)ms\)|HTTP/1.1 (\d+) \((\d+)ms\))',l)
    if e and 'HubClient' in l:
        k=e.group(1) or ('HTTP '+e.group(3)); kinds[k]=kinds.get(k,0)+1
        per.setdefault(k,[]).append(int(e.group(2) or e.group(4)))
    if '확인 실패' in l and th in start and th not in end: end[th]=t
d=sorted((end[k]-start[k]).total_seconds() for k in end)
print('요청',len(start),'끝남',len(end),'시도 합계',sum(tries.values()))
for k,v in per.items(): print(' ',k,len(v),'회, 시도별 ms 최소',min(v),'최대',max(v))
if d: print('company 쪽 요청별 소요(초) 최소',round(d[0],3),'최대',round(d[-1],3),'| 처음 시작',min(start.values()).time(),'마지막 끝',max(end.values()).time())
