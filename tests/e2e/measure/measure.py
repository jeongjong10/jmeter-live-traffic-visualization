#!/usr/bin/env python3
"""TASK-4 측정: 화면 반영 지연(latency)과 테스트 간섭(interference).

모든 호출은 loopback이다. 모의 API(tests/e2e/btoc-like/server.py, 127.0.0.1:18082)와
격리 collector(기본 127.0.0.1:8775, 임시 데이터 디렉토리)를 이 스크립트가 띄우고 끝나면 내린다.

  latency       VU 수준별로 JMeter를 돌리고, 화면을 연 headless Chromium(browser-probe.mjs)이
                SSE `batch`로 받은 시각 - 샘플 종료 시각(startTime+elapsed)의 분포를 낸다.
                상단 KPI 처리량 표시(#jlt-kpi-throughput-value)도 250ms마다 기록해 0.0 순간을 분류한다.
  interference  같은 jmx·같은 부하로 Backend Listener 켬/끔을 번갈아 돌려 JTL 처리량·평균·p95를 비교한다.

필요: JMETER_BIN, 리스너 JAR(src/listener/target), src/web/dist(npm run build),
latency는 node와 PLAYWRIGHT_MODULE(playwright 패키지 경로, 없으면 node 기본 해석).
결과(JTL·로그·요약 JSON)는 logs/e2e/measure/에 남는다.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
JMX = HERE / "measure.jmx"
JAR = ROOT / "src/listener/target/jmeter-backend-listener-0.1.0-SNAPSHOT.jar"
MOCK = ROOT / "tests/e2e/btoc-like/server.py"
OUT = ROOT / "logs/e2e/measure"
JMETER = os.environ.get("JMETER_BIN", "/opt/apache-jmeter-5.6.3/bin/jmeter")
LIVE_DELAY_MS = 1500  # src/web/src/components/PlanFlowView.tsx LIVE_DELAY_MS
NICE_BUCKETS = [250, 500, 1000, 2000, 5000, 10000, 30000, 60000]  # flowModel.ts timeSeries


def pct(values: list[float], q: float) -> float:
    """flowModel.ts와 같은 nearest-rank 백분위."""
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, math.ceil(len(ordered) * q) - 1))] if ordered else 0.0


def wait_http(url: str, seconds: float = 10) -> None:
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            urllib.request.urlopen(url, timeout=1).read()
            return
        except OSError:
            time.sleep(0.2)
    raise SystemExit(f"응답 없음: {url}")


class Services:
    """모의 API와 격리 collector를 띄우고 내린다."""

    def __init__(self, port: int):
        self.port = port
        self.tmp = Path(tempfile.mkdtemp(prefix="jlt-measure-"))
        self.procs: list[subprocess.Popen] = []

    def __enter__(self):
        OUT.mkdir(parents=True, exist_ok=True)
        env = {**os.environ, "FAIL_RESULTS_CALL": "0"}  # 계획된 500 오류를 끄고 정상 응답만 비교
        self.procs.append(subprocess.Popen([sys.executable, str(MOCK)], env=env,
                                           stdout=open(OUT / "mock-api.log", "w"), stderr=subprocess.STDOUT))
        wait_http("http://127.0.0.1:18082/health")
        env = {**os.environ, "COLLECTOR_PORT": str(self.port), "COLLECTOR_DATA_DIR": str(self.tmp / "data"),
               "COLLECTOR_WEB_DIR": str(ROOT / "src/web/dist"), "COLLECTOR_LOG_DIR": str(self.tmp / "logs")}
        self.procs.append(subprocess.Popen([sys.executable, str(ROOT / "src/collector/server.py")], env=env,
                                           stdout=open(OUT / "collector.log", "w"), stderr=subprocess.STDOUT))
        wait_http(f"http://127.0.0.1:{self.port}/api/snapshot")
        return self

    def __exit__(self, *_):
        for proc in reversed(self.procs):
            proc.terminate()
            proc.wait(10)
        shutil.rmtree(self.tmp, ignore_errors=True)


class ClockWatch:
    """측정 중 벽시계(time.time)가 단조 시계보다 200ms 넘게 건너뛴 순간을 기록한다.
    JMeter는 기본으로 샘플 시각을 단조 시계 + 5초마다 갱신하는 오프셋으로 계산하므로(sampleresult.useNanoTime),
    벽시계가 건너뛰면 갱신 전까지 샘플 시각이 벽시계와 어긋난다."""

    def __init__(self):
        self.steps: list[tuple[int, int]] = []
        self.stop = threading.Event()

    def __enter__(self):
        threading.Thread(target=self.watch, daemon=True).start()
        return self

    def watch(self):
        previous = time.time() - time.monotonic()
        while not self.stop.wait(0.05):
            current = time.time() - time.monotonic()
            if abs(current - previous) > 0.2:
                self.steps.append((int(time.time() * 1000), round((current - previous) * 1000)))
            previous = current

    def __exit__(self, *_):
        self.stop.set()


def run_jmeter(jmx: Path, name: str, users: int, ramp: int, duration: int, port: int, props: list[str]) -> Path:
    jtl = OUT / f"{name}.jtl"
    jtl.unlink(missing_ok=True)
    subprocess.run([JMETER, "-n", "-t", str(jmx), f"-Juser.classpath={JAR}", f"-Jusers={users}", f"-JrampUp={ramp}",
                    f"-Jduration={duration}", f"-JcollectorUrl=http://127.0.0.1:{port}/events",
                    *props, "-l", str(jtl), "-j", str(OUT / f"{name}-jmeter.log")], check=True, stdout=subprocess.DEVNULL)
    return jtl


def read_jtl(jtl: Path) -> list[dict]:
    with open(jtl, encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def jtl_summary(rows: list[dict]) -> dict:
    """JMeter Aggregate Report와 같은 정의: 처리량 = 건수 / (마지막 종료 - 첫 시작)."""
    start = min(int(r["timeStamp"]) for r in rows)
    end = max(int(r["timeStamp"]) + int(r["elapsed"]) for r in rows)
    elapsed = [int(r["elapsed"]) for r in rows]
    return {"samples": len(rows), "errors": sum(r["success"] != "true" for r in rows),
            "throughput": len(rows) / ((end - start) / 1000), "avgMs": statistics.fmean(elapsed), "p95Ms": pct(elapsed, .95)}


def classify_zero_kpi(probe: dict, rows: list[dict]) -> dict:
    """실행 중 KPI 처리량이 0.0으로 보인 순간을 화면 계산(timeSeries 버킷)을 재현해 분류한다(근사)."""
    ends = sorted(int(r["timeStamp"]) + int(r["elapsed"]) for r in rows)
    first_start = min(int(r["timeStamp"]) for r in rows)
    end_received = sorted((record[0], record[1]) for record in probe["records"])
    running = [k for k in probe["kpi"] if k[2] == "테스트 실행 중"]
    zeros = [k for k in running if k[1].startswith("0.0")]
    kinds = {"beforeFirstSample": 0, "emptyBucket": 0, "notYetArrived": 0, "other": 0}
    buckets: dict[int, int] = {}
    for t, _, _ in zeros:
        cursor = t - LIVE_DELAY_MS
        if cursor < first_start:
            kinds["beforeFirstSample"] += 1
            continue
        latest = max((e for e, r in end_received if r <= t), default=cursor)
        span = max(1, max(latest, cursor) - first_start)
        size = next((b for b in NICE_BUCKETS if span / b <= 150), 60000)
        buckets[size] = buckets.get(size, 0) + 1
        lo = first_start + (cursor - first_start) // size * size
        truth = sum(lo <= e < lo + size for e in ends)
        arrived = sum(lo <= e < lo + size and r <= t for e, r in end_received)
        kinds["emptyBucket" if truth == 0 else "notYetArrived" if arrived == 0 else "other"] += 1
    return {"runningSamples": len(running), "zeroSamples": len(zeros), "kinds": kinds, "bucketMsOfZeros": buckets}


def latency(args) -> None:
    results = []
    with Services(args.port) as services:
        for users in args.users:
            name = f"latency-{users}vu{args.suffix}"
            probe_file = OUT / f"{name}-probe.json"
            probe_file.unlink(missing_ok=True)
            browser = subprocess.Popen(["node", str(HERE / "browser-probe.mjs"), f"http://127.0.0.1:{services.port}/", str(probe_file)],
                                       stdout=subprocess.PIPE, text=True)
            assert browser.stdout and browser.stdout.readline().strip() == "probe-ready"
            time.sleep(2)  # SSE 연결과 최초 recording 로딩
            with ClockWatch() as clock:
                rows = read_jtl(run_jmeter(JMX, name, users, args.ramp, args.duration, services.port, args.props))
                browser.wait(60)
            probe = json.loads(probe_file.read_text())
            lags = [received - end for end, received, _ in probe["records"]]
            # 종료 표시와 함께 온 마지막 전송(teardown flush)은 실행 중 지연과 따로 본다.
            teardown_from = probe["state"]["endedAt"] - 200
            steady = [received - end for end, received, _ in probe["records"] if received < teardown_from]
            # 벽시계가 건너뛴 순간(감지 주기 여유 1초)부터 JMeter 오프셋이 갱신될 때까지(최대 5초, 여유 2초)를 뺀 실행 중 지연.
            clean = [received - end for end, received, _ in probe["records"]
                     if received < teardown_from and not any(at - 1000 <= received <= at + 7000 for at, _ in clock.steps)]
            stats = lambda values: {"n": len(values), "p50": pct(values, .5), "p95": pct(values, .95), "p99": pct(values, .99), "max": max(values, default=0),
                                    "over1500": sum(v > LIVE_DELAY_MS for v in values), "over2000": sum(v > 2000 for v in values)}
            gaps = [b[0] - a[0] for a, b in zip(probe["batches"], probe["batches"][1:])]
            summary = {"users": users, "jtl": jtl_summary(rows), "received": len(lags), "lagMs": stats(lags), "runningLagMs": stats(steady), "runningLagExclClockStepMs": stats(clean), "clockSteps": clock.steps,
                       "sseBatches": len(probe["batches"]), "sseBatchGapMs": {"p50": pct(gaps, .5), "max": max(gaps, default=0)},
                       "zeroKpi": classify_zero_kpi(probe, rows)}
            results.append(summary)
            print(json.dumps(summary, ensure_ascii=False))
            time.sleep(3)
    (OUT / f"latency{args.suffix}-summary.json").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n")


def interference(args) -> None:
    off = Path(tempfile.mkdtemp(prefix="jlt-measure-")) / "measure-off.jmx"
    off.write_text(JMX.read_text(encoding="utf-8").replace('testname="Backend Listener" enabled="true"', 'testname="Backend Listener" enabled="false"'), encoding="utf-8")
    assert 'testname="Backend Listener" enabled="false"' in off.read_text(encoding="utf-8")
    order = []
    for pair in range(args.pairs):
        order += ["on", "off"] if pair % 2 == 0 else ["off", "on"]
    results = []
    try:
        with Services(args.port) as services:
            for index, mode in enumerate(order, 1):
                name = f"interference-{args.users[0]}vu{args.suffix}-{index:02d}-{mode}"
                with ClockWatch() as clock:
                    rows = read_jtl(run_jmeter(JMX if mode == "on" else off, name, args.users[0], args.ramp, args.duration, services.port, args.props))
                # 벽시계 건너뜀이 처리량 분모(JTL 시각)를 흔들 수 있어 건수 ÷ 지속 시간도 함께 낸다.
                summary = {"run": index, "listener": mode, **jtl_summary(rows), "samplesPerConfiguredSecond": len(rows) / args.duration, "clockSteps": clock.steps}
                results.append(summary)
                print(json.dumps(summary, ensure_ascii=False))
                time.sleep(3)
    finally:
        shutil.rmtree(off.parent, ignore_errors=True)
    (OUT / f"interference-{args.users[0]}vu{args.suffix}-summary.json").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=["latency", "interference"])
    parser.add_argument("--users", type=int, nargs="+", default=[10, 50], help="VU 수준(interference는 첫 값만 사용)")
    parser.add_argument("--duration", type=int, default=30, help="Thread Group 지속 시간(초)")
    parser.add_argument("--ramp", type=int, default=5, help="Ramp-up(초)")
    parser.add_argument("--pairs", type=int, default=3, help="interference 켬/끔 쌍 수")
    parser.add_argument("--port", type=int, default=8775, help="격리 collector 포트(8765 사용 금지)")
    parser.add_argument("--wall-clock", action="store_true", help="JMeter 샘플 시각을 벽시계로 기록(-Jsampleresult.useNanoTime=false)")
    args = parser.parse_args()
    args.props = ["-Jsampleresult.useNanoTime=false"] if args.wall_clock else []
    args.suffix = "-wallclock" if args.wall_clock else ""
    if args.port == 8765:
        raise SystemExit("8765는 사용자 collector 포트다. 다른 포트를 쓴다.")
    latency(args) if args.mode == "latency" else interference(args)


if __name__ == "__main__":
    main()
