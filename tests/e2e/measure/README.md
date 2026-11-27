# 화면 반영 지연·테스트 간섭 측정 (TASK-4)

`measure.py`가 loopback 모의 API(`tests/e2e/btoc-like/server.py`, `127.0.0.1:18082`)와 격리 collector(`127.0.0.1:8775`, 임시 데이터 디렉토리)를 띄워 `measure.jmx`(5단계 HTTP, 지속 시간 방식)를 돌린다. 결과(JTL·JMeter 로그·요약 JSON)는 `logs/e2e/measure/`에 남고, 결과 해석은 `.ai/spec/latency-interference-evidence.md`에 있다.

```sh
(cd src/web && npm run build)   # collector가 제공할 화면 빌드본
export JMETER_BIN=/opt/apache-jmeter-5.6.3/bin/jmeter PLAYWRIGHT_MODULE=<playwright 패키지 경로>
python3 tests/e2e/measure/measure.py latency --users 1 10 50 100 --duration 60               # 화면 반영 지연 + KPI 0.0 분류
python3 tests/e2e/measure/measure.py interference --users 50 --duration 60 --pairs 3          # 리스너 켬/끔 번갈아 각 3회 (100 VU도 같은 방식)
```
