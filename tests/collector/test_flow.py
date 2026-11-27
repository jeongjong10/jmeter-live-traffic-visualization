"""Unit tests for jmx plan parsing and listener-only journey reconstruction."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src" / "collector"))

from flow_tracker import FlowTracker  # noqa: E402
from jmx_plan import listener_status, parse_jmx, parse_test_tree  # noqa: E402
from run_store import RunStore  # noqa: E402


def sampler(name, path="/x", enabled="true"):
    return (f'<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="{name}" enabled="{enabled}">'
            f'<stringProp name="HTTPSampler.path">{path}</stringProp>'
            f'<stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy><hashTree/>')


def jmx(on_error="continue", loops="1"):
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan><hashTree>
<TestPlan testclass="TestPlan" testname="plan"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="Journey TG">
  <intProp name="ThreadGroup.num_threads">2</intProp><intProp name="ThreadGroup.ramp_time">1</intProp>
  <stringProp name="ThreadGroup.on_sample_error">{on_error}</stringProp>
  <elementProp name="ThreadGroup.main_controller" elementType="LoopController">
    <stringProp name="LoopController.loops">{loops}</stringProp></elementProp>
</ThreadGroup><hashTree>
  {sampler("login")}
  {sampler("info")}
  <LoopController testclass="LoopController" testname="answers"><intProp name="LoopController.loops">-1</intProp></LoopController><hashTree>
    <IfController testclass="IfController" testname="eof"/><hashTree>
      <TestAction testclass="TestAction" testname="break"/><hashTree/>
    </hashTree>
    {sampler("answer")}
  </hashTree>
  {sampler("info")}
  {sampler("disabled", enabled="false")}
  {sampler("report")}
</hashTree>
<ThreadGroup testclass="ThreadGroup" testname="Off TG" enabled="false"/><hashTree>{sampler("x")}</hashTree>
</hashTree></hashTree></jmeterTestPlan>"""


def jmx_nested_loops():
    """btoc shape: a per-examinee ForEach around a two-step answer loop."""
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan><hashTree>
<TestPlan testclass="TestPlan" testname="plan"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="Journey TG">
  <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
  <elementProp name="ThreadGroup.main_controller" elementType="LoopController">
    <stringProp name="LoopController.loops">1</stringProp></elementProp>
</ThreadGroup><hashTree>
  {sampler("login")}
  <ForeachController testclass="ForeachController" testname="examinees"/><hashTree>
    {sampler("confirm")}
    <LoopController testclass="LoopController" testname="answers"><intProp name="LoopController.loops">3</intProp></LoopController><hashTree>
      {sampler("question")}
      {sampler("answer")}
    </hashTree>
    {sampler("result")}
  </hashTree>
  {sampler("delete")}
</hashTree>
</hashTree></hashTree></jmeterTestPlan>"""


def sample(label, start, elapsed=100, success=True, thread="Journey TG 1-1"):
    return {"threadName": thread, "label": label, "startTime": start, "timestamp": start + elapsed,
            "elapsed": elapsed, "success": success, "responseCode": "200" if success else "500"}


class JmxPlanTest(unittest.TestCase):
    def test_keeps_enabled_samplers_in_tree_order_and_marks_loops(self):
        plan = parse_jmx(jmx())
        self.assertEqual(1, len(plan["threadGroups"]))
        group = plan["threadGroups"][0]
        self.assertEqual(["login", "info", "answer", "info", "report"], [s["label"] for s in group["steps"]])
        self.assertEqual([False, False, True, False, False], [s["repeat"] for s in group["steps"]])
        self.assertEqual("tg1-s4", group["steps"][3]["id"])
        self.assertEqual((2, 1, 1, "continue"), (group["threads"], group["rampUpSeconds"], group["loops"], group["onSampleError"]))
        self.assertEqual((False, None, None, True, False), (group["scheduler"], group["durationSeconds"], group["startDelaySeconds"],
                                                            group["sameUserOnNextIteration"], group["delayedStart"]))
        self.assertEqual([], plan["warnings"])

    def test_records_enclosing_loops_outermost_first(self):
        group = parse_jmx(jmx_nested_loops())["threadGroups"][0]
        self.assertEqual([[], ["l1"], ["l1", "l2"], ["l1", "l2"], ["l1"], []], [s["loopScopes"] for s in group["steps"]])
        self.assertEqual([False, True, True, True, True, False], [s["repeat"] for s in group["steps"]])

    def test_reads_scheduler_and_thread_lifecycle_settings(self):
        source = jmx().replace('<stringProp name="ThreadGroup.on_sample_error">',
                               '<boolProp name="ThreadGroup.scheduler">true</boolProp><longProp name="ThreadGroup.duration">60</longProp>'
                               '<longProp name="ThreadGroup.delay">5</longProp><boolProp name="ThreadGroup.same_user_on_next_iteration">false</boolProp>'
                               '<boolProp name="ThreadGroup.delayedStart">true</boolProp><stringProp name="ThreadGroup.on_sample_error">')
        group = parse_jmx(source)["threadGroups"][0]
        self.assertEqual((True, 60, 5, False, True), (group["scheduler"], group["durationSeconds"], group["startDelaySeconds"],
                                                      group["sameUserOnNextIteration"], group["delayedStart"]))

    def test_warns_about_unsupported_elements(self):
        source = jmx().replace('<LoopController testclass="LoopController" testname="answers">',
                               '<SwitchController testclass="SwitchController" testname="sw">').replace(
            '</LoopController><hashTree>', '</SwitchController><hashTree>')
        self.assertEqual(1, len(parse_jmx(source)["warnings"]))


class FlowTrackerTest(unittest.TestCase):
    def setUp(self):
        self.tracker = FlowTracker()

    def run_samples(self, samples, on_error="continue", loops="1"):
        self.tracker.set_plan(parse_jmx(jmx(on_error, loops)))
        return [event for raw in samples for event in self.tracker.sample(raw)]

    def test_separates_duplicate_labels_and_repeats_by_position(self):
        events = self.run_samples([sample("login", 0), sample("info", 100), sample("answer", 200),
                                   sample("answer", 300), sample("info", 400), sample("report", 500)])
        done = [e for e in events if e["phase"] == "completed"]
        self.assertEqual(["tg1-s1", "tg1-s2", "tg1-s3", "tg1-s3", "tg1-s4", "tg1-s5"], [e["stepId"] for e in done])
        self.assertEqual({"Journey TG 1-1#1"}, {e["correlationId"] for e in done})

    def test_estimates_the_next_step_and_confirms_it_with_the_real_sample(self):
        events = self.run_samples([sample("login", 0, 100), sample("info", 105, 50)])
        started = [e for e in events if e["phase"] == "started"]
        self.assertEqual("tg1-s2", started[0]["stepId"])
        self.assertTrue(started[0]["estimated"])
        self.assertEqual(100, started[0]["startedAt"])
        confirmed = [e for e in events if e["phase"] == "completed" and e["stepId"] == "tg1-s2"][0]
        self.assertEqual(started[0]["requestId"], confirmed["requestId"])
        self.assertEqual(105, confirmed["startedAt"])
        self.assertFalse(confirmed["estimated"])

    def test_cancels_a_repeat_estimate_when_the_loop_ends(self):
        events = self.run_samples([sample("login", 0), sample("info", 100), sample("answer", 200), sample("info", 300)])
        cancelled = [e for e in events if e["phase"] == "cancelled"]
        self.assertEqual(["tg1-s3"], [e["stepId"] for e in cancelled])

    def test_keeps_the_failure_message_of_a_failed_sample(self):
        events = self.run_samples([{**sample("login", 0, success=False), "failureMessage": "Assertion: code != 0000"}])
        self.assertEqual("Assertion: code != 0000", events[0]["failureMessage"])

    def test_stop_policy_halts_without_estimating(self):
        events = self.run_samples([sample("login", 0), sample("info", 100, success=False)], on_error="stoptest")
        self.assertEqual(["started", "aborted", "halted"], [e["phase"] for e in events[1:]])

    def test_continue_policy_keeps_estimating_after_an_error(self):
        events = self.run_samples([sample("login", 0, success=False)])
        self.assertEqual(["aborted", "started"], [e["phase"] for e in events])

    def test_a_repeated_first_step_starts_the_next_iteration(self):
        events = self.run_samples([sample("login", 0), sample("report", 100), sample("login", 200)], loops="2")
        done = [e for e in events if e["phase"] == "completed"]
        self.assertEqual(["Journey TG 1-1#1", "Journey TG 1-1#1", "Journey TG 1-1#2"], [e["correlationId"] for e in done])

    def test_a_multi_step_loop_body_stays_in_the_same_iteration(self):
        self.tracker.set_plan(parse_jmx(jmx_nested_loops()))
        labels = ["login", "confirm", "question", "answer", "question", "answer", "result",
                  "confirm", "question", "answer", "result", "delete"]
        events = [e for i, label in enumerate(labels) for e in self.tracker.sample(sample(label, i * 100))]
        done = [e for e in events if e["phase"] == "completed"]
        self.assertEqual(["tg1-s1", "tg1-s2", "tg1-s3", "tg1-s4", "tg1-s3", "tg1-s4", "tg1-s5",
                          "tg1-s2", "tg1-s3", "tg1-s4", "tg1-s5", "tg1-s6"], [e["stepId"] for e in done])
        self.assertEqual({"Journey TG 1-1#1"}, {e["correlationId"] for e in events})

    def test_the_last_step_of_a_loop_estimates_the_loop_start(self):
        self.tracker.set_plan(parse_jmx(jmx_nested_loops()))
        events = [e for i, label in enumerate(["login", "confirm", "question", "answer", "result"])
                  for e in self.tracker.sample(sample(label, i * 100))]
        started = [e["stepId"] for e in events if e["phase"] == "started"]
        cancelled = [e["stepId"] for e in events if e["phase"] == "cancelled"]
        self.assertEqual(["tg1-s2", "tg1-s3", "tg1-s4", "tg1-s3", "tg1-s2"], started)
        self.assertEqual(["tg1-s3"], cancelled)

    def test_test_end_cancels_open_estimates(self):
        self.run_samples([sample("login", 0)])
        self.assertEqual(["cancelled"], [e["phase"] for e in self.tracker.end_test(500)])

    def test_ignores_threads_outside_the_plan(self):
        self.tracker.set_plan(parse_jmx(jmx()))
        self.assertFalse(self.tracker.handles(sample("login", 0, thread="Other TG 1-1")))
        self.assertFalse(self.tracker.handles({**sample("login", 0), "stepId": "auth"}))


class RunStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "runs"

    def tearDown(self):
        self.tmp.cleanup()

    def test_keeps_the_five_newest_runs_with_their_plan(self):
        store = RunStore(self.root, keep=5)
        for start in range(1, 8):
            store.start(start * 1000, {"testPlan": f"plan {start}"})
            store.append({"phase": "completed", "timestamp": start * 1000 + 1}, None)
            store.append({"phase": "aborted", "timestamp": start * 1000 + 2}, None)
            store.end(start * 1000 + 3)
        summaries = store.summaries()
        self.assertEqual([7000, 6000, 5000, 4000, 3000], [row["startedAt"] for row in summaries])
        self.assertEqual((2, 1, "plan 7", True), (summaries[0]["samples"], summaries[0]["errors"], summaries[0]["testPlan"], summaries[0]["live"]))
        self.assertEqual("plan 3", store.meta(summaries[-1]["id"])["plan"]["testPlan"])

    def test_detach_keeps_the_run_and_resume_reopens_the_newest(self):
        store = RunStore(self.root)
        store.start(1000, None)
        store.append({"phase": "completed", "timestamp": 1001}, None)
        store.detach()
        store.append({"phase": "completed", "timestamp": 2000}, None)
        self.assertEqual(2, len(store.ids()))
        reopened = RunStore(self.root)
        self.assertEqual([{"phase": "completed", "timestamp": 2000}], reopened.resume_latest())
        self.assertEqual(2000, reopened.current["startedAt"])



class TestTreeTest(unittest.TestCase):
    def test_parses_the_live_listener_tree_like_a_jmx(self):
        tree = [
            {"tag": "TestPlan", "name": "plan", "enabled": True, "props": {}}, [
                {"tag": "ThreadGroup", "name": "Journey TG", "enabled": True, "props": {
                    "ThreadGroup.num_threads": "2",
                    "ThreadGroup.on_sample_error": "continue",
                    "ThreadGroup.main_controller": '{"tag": "LoopController", "name": "lc", "enabled": true, '
                        '"props": {"LoopController.loops": "1"}}'}}, [
                    {"tag": "HTTPSamplerProxy", "name": "login", "enabled": True,
                     "props": {"HTTPSampler.path": "/in", "HTTPSampler.method": "POST"}}, [],
                    {"tag": "LoopController", "name": "answers", "enabled": True,
                     "props": {"LoopController.loops": "-1"}}, [
                        {"tag": "CSVDataSet", "name": "csv", "enabled": True, "props": {}}, [],
                        {"tag": "HTTPSamplerProxy", "name": "answer", "enabled": True, "props": {}}, [],
                    ],
                    {"tag": "HTTPSamplerProxy", "name": "off", "enabled": False, "props": {}}, [],
                    {"tag": "HTTPSamplerProxy", "name": "report", "enabled": True, "props": {}}, [],
                ],
            ],
        ]
        group = parse_test_tree(tree)["threadGroups"][0]
        self.assertEqual(["login", "answer", "report"], [s["label"] for s in group["steps"]])
        self.assertEqual([False, True, False], [s["repeat"] for s in group["steps"]])
        self.assertEqual((2, 1, "continue"), (group["threads"], group["loops"], group["onSampleError"]))


if __name__ == "__main__":
    unittest.main()


def plan_with(body, plan_children=""):
    """One-thread-group plan whose thread group holds `body`; `plan_children` sit beside it under the Test Plan."""
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan><hashTree>
<TestPlan testclass="TestPlan" testname="plan"/><hashTree>
{plan_children}
<ThreadGroup testclass="ThreadGroup" testname="Journey TG">
  <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
  <elementProp name="ThreadGroup.main_controller" elementType="LoopController">
    <stringProp name="LoopController.loops">2</stringProp></elementProp>
</ThreadGroup><hashTree>{body}</hashTree>
</hashTree></hashTree></jmeterTestPlan>"""


def backend_listener(enabled="true", url="http://127.0.0.1:8765/events"):
    return (f'<BackendListener testclass="BackendListener" testname="bl" enabled="{enabled}">'
            '<elementProp name="arguments" elementType="Arguments"><collectionProp name="Arguments.arguments">'
            '<elementProp name="collectorUrl" elementType="Argument">'
            '<stringProp name="Argument.name">collectorUrl</stringProp>'
            f'<stringProp name="Argument.value">{url}</stringProp></elementProp>'
            '</collectionProp></elementProp>'
            '<stringProp name="classname">io.axtutorlog.jmeter.backend.EventCollectorBackendListener</stringProp>'
            '</BackendListener><hashTree/>')


def transaction(name, parent, body):
    return (f'<TransactionController testclass="TransactionController" testname="{name}">'
            f'<boolProp name="TransactionController.parent">{parent}</boolProp></TransactionController>'
            f'<hashTree>{body}</hashTree>')


SCRIPT = ('<JSR223Sampler testclass="JSR223Sampler" testname="prepare">'
          '<stringProp name="scriptLanguage">groovy</stringProp></JSR223Sampler><hashTree/>')


class ListenerStatusTest(unittest.TestCase):
    def test_reports_a_missing_listener(self):
        self.assertEqual({"found": False, "collectorUrl": None}, listener_status(plan_with(sampler("login"))))

    def test_reports_the_listener_and_its_collector_url(self):
        source = plan_with(sampler("login"), backend_listener(url="http://127.0.0.1:9000/events"))
        self.assertEqual({"found": True, "collectorUrl": "http://127.0.0.1:9000/events"}, listener_status(source))

    def test_a_disabled_listener_does_not_count(self):
        self.assertFalse(listener_status(plan_with(sampler("login"), backend_listener(enabled="false")))["found"])

    def test_a_listener_under_a_disabled_controller_does_not_count(self):
        body = '<GenericController testclass="GenericController" testname="off" enabled="false"/>' \
               f'<hashTree>{backend_listener()}</hashTree>{sampler("login")}'
        self.assertFalse(listener_status(plan_with(body))["found"])


class JmxCoverageTest(unittest.TestCase):
    def test_a_transaction_without_parent_sample_keeps_its_children_and_ignores_its_summary(self):
        plan = parse_jmx(plan_with(transaction("buy", "false", sampler("cart") + sampler("pay"))))
        group = plan["threadGroups"][0]
        self.assertEqual(["cart", "pay"], [step["label"] for step in group["steps"]])
        self.assertEqual(["buy"], group["ignoredLabels"])
        self.assertEqual([], plan["warnings"])

    def test_a_transaction_with_parent_sample_is_one_step(self):
        plan = parse_jmx(plan_with(transaction("buy", "true", sampler("cart") + sampler("pay"))))
        steps = plan["threadGroups"][0]["steps"]
        self.assertEqual([("buy", "TransactionController", False)], [(s["label"], s["sampler"], s["script"]) for s in steps])

    def test_a_non_http_sampler_is_a_script_step_reported_as_a_notice(self):
        plan = parse_jmx(plan_with(SCRIPT + sampler("login")))
        self.assertEqual([True, False], [step["script"] for step in plan["threadGroups"][0]["steps"]])
        self.assertEqual([], plan["warnings"])
        self.assertEqual(1, len(plan["notices"]))

    def test_a_request_sampler_other_than_http_counts_like_http(self):
        jdbc = ('<JDBCSampler testclass="JDBCSampler" testname="query">'
                '<stringProp name="query">select 1</stringProp></JDBCSampler><hashTree/>')
        plan = parse_jmx(plan_with(jdbc + SCRIPT))
        self.assertEqual([("query", False), ("prepare", True)], [(s["label"], s["script"]) for s in plan["threadGroups"][0]["steps"]])
        self.assertEqual(1, len(plan["notices"]))

    def test_a_plugin_sampler_that_only_simulates_is_a_script_step(self):
        dummy = '<kg.apc.jmeter.samplers.DummySampler testclass="kg.apc.jmeter.samplers.DummySampler" testname="fake"/><hashTree/>'
        plan = parse_jmx(plan_with(dummy + sampler("login")))
        self.assertEqual([True, False], [s["script"] for s in plan["threadGroups"][0]["steps"]])

    def test_warns_about_plugin_thread_groups_instead_of_dropping_them_silently(self):
        plugin = ('<com.blazemeter.jmeter.threads.concurrency.ConcurrencyThreadGroup testclass="com.blazemeter.jmeter.threads.concurrency.ConcurrencyThreadGroup" testname="ramp"/>'
                  f'<hashTree>{sampler("x")}</hashTree>')
        plan = parse_jmx(plan_with(sampler("login"), plugin))
        self.assertEqual(["Journey TG"], [group["name"] for group in plan["threadGroups"]])
        self.assertEqual(1, len(plan["warnings"]))
        self.assertIn("ConcurrencyThreadGroup", plan["warnings"][0])


class JmxCoverageTrackerTest(unittest.TestCase):
    def setUp(self):
        self.tracker = FlowTracker()

    def correlations(self, body, labels):
        self.tracker.set_plan(parse_jmx(plan_with(body)))
        events = [e for i, label in enumerate(labels) for e in self.tracker.sample(sample(label, i * 100))]
        return events, [e["correlationId"] for e in events if e.get("phase") == "completed"]

    def test_a_transaction_summary_sample_leaves_the_flow_alone(self):
        # Real JMeter order without "Generate parent sample": children, then the summary.
        events, done = self.correlations(transaction("buy", "false", sampler("cart") + sampler("pay")),
                                         ["cart", "pay", "buy", "cart", "pay", "buy"])
        self.assertFalse([e for e in events if e.get("unmatched")])
        self.assertEqual(["Journey TG 1-1#1"] * 2 + ["Journey TG 1-1#2"] * 2, done)

    def test_a_sample_outside_the_plan_does_not_start_a_new_iteration(self):
        events, done = self.correlations(sampler("login") + sampler("report"), ["login", "stray", "report"])
        self.assertEqual(1, len([e for e in events if e.get("unmatched")]))
        self.assertEqual(["Journey TG 1-1#1", "Journey TG 1-1#1"], done)


def simple(name, body, enabled="true"):
    return (f'<GenericController testclass="GenericController" testname="{name}" enabled="{enabled}"/>'
            f'<hashTree>{body}</hashTree>')


def if_controller(name, body):
    return (f'<IfController testclass="IfController" testname="{name}">'
            '<stringProp name="IfController.condition">true</stringProp></IfController>'
            f'<hashTree>{body}</hashTree>')


class StepGroupsTest(unittest.TestCase):
    """btoc 실패 케이스 TG 모양: 최상위 Simple 묶음과 If 안의 Simple."""

    BODY = (sampler("ready")
            + simple("토큰 발급", sampler("t1") + sampler("t2"))
            + if_controller("범위 2", simple("자체 응시자", sampler("r1")
                                            + simple("예약건 삭제", sampler("d1"))
                                            + simple("선택", sampler("off"), enabled="false")))
            + simple("반복 안", '<LoopController testclass="LoopController" testname="lc">'
                     '<intProp name="LoopController.loops">3</intProp></LoopController>'
                     f'<hashTree>{sampler("q")}</hashTree>'))

    def test_records_enclosing_simple_and_if_controllers_outermost_first(self):
        steps = parse_jmx(plan_with(self.BODY))["threadGroups"][0]["steps"]
        self.assertEqual(["ready", "t1", "t2", "r1", "d1", "q"], [s["label"] for s in steps])
        self.assertEqual([[], ["토큰 발급"], ["토큰 발급"], ["범위 2", "자체 응시자"], ["범위 2", "자체 응시자", "예약건 삭제"], ["반복 안"]],
                         [[g["name"] for g in s["groups"]] for s in steps])
        # 같은 컨트롤러 아래 단계는 같은 구간 id를 갖고, 구간 id는 Thread Group 안에서 트리 순서로 매긴다(비활성 컨트롤러는 건너뜀).
        self.assertEqual([[], ["g1"], ["g1"], ["g2", "g3"], ["g2", "g3", "g4"], ["g5"]],
                         [[g["id"] for g in s["groups"]] for s in steps])

    def test_a_loop_inside_a_section_keeps_both_its_loop_scope_and_its_section(self):
        step = parse_jmx(plan_with(self.BODY))["threadGroups"][0]["steps"][-1]
        self.assertEqual((["l1"], True, ["g5"]), (step["loopScopes"], step["repeat"], [g["id"] for g in step["groups"]]))

    def test_the_live_test_tree_records_the_same_sections(self):
        def node(tag, name, children):
            return [{"tag": tag, "name": name, "enabled": True, "props": {}}, children]
        tree = node("TestPlan", "plan", node("ThreadGroup", "Journey TG",
                    node("HTTPSamplerProxy", "ready", [])
                    + node("GenericController", "토큰 발급", node("HTTPSamplerProxy", "t1", []))
                    + node("IfController", "범위 2", node("GenericController", "자체 응시자", node("HTTPSamplerProxy", "r1", [])))))
        steps = parse_test_tree(tree)["threadGroups"][0]["steps"]
        self.assertEqual([[], [{"id": "g1", "name": "토큰 발급"}], [{"id": "g2", "name": "범위 2"}, {"id": "g3", "name": "자체 응시자"}]],
                         [s["groups"] for s in steps])
