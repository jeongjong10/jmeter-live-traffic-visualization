"""Reads a JMeter .jmx into the step plan the flow visualizer draws.

Only enabled elements are kept. Each sampler becomes one step in tree order, so
two samplers with the same label stay two distinct steps. Samplers inside a
loop are marked ``repeat`` and list their enclosing loops, outermost first, in
``loopScopes`` so a multi-step loop body can be followed back to its start. The enclosing Simple and
If Controllers are listed the same way in ``groups`` ({id, name}) so a long flow can be folded into
sections. Elements outside the supported set are reported as
warnings instead of being guessed at; how a supported element is shown is
reported as a notice.

A Transaction Controller follows what JMeter reports to listeners: with
"Generate parent sample" only the transaction sample arrives, so it becomes one
step; without it the children arrive as usual plus a summary sample under the
transaction's name, which is listed in ``ignoredLabels`` and kept out of the flow.
Samplers that never call a server (JSR223, BeanShell, Debug, Dummy) are steps marked
``script`` (kept out of the overall KPIs); request samplers such as JDBC or TCP count like HTTP.
"""
from __future__ import annotations

import itertools
import json
import xml.etree.ElementTree as ET

THREAD_GROUPS = {"ThreadGroup", "SetupThreadGroup", "PostThreadGroup"}
LOOP_CONTROLLERS = {"LoopController", "WhileController", "ForeachController"}
# Controllers whose children run in order exactly once per pass.
TRANSPARENT_CONTROLLERS = {"GenericController", "IfController"}
LISTENER_CLASS = "io.axtutorlog.jmeter.backend.EventCollectorBackendListener"
# Samplers that compute locally instead of calling a server; kept out of the overall KPIs.
SCRIPT_SAMPLERS = {"JSR223Sampler", "BeanShellSampler", "DebugSampler", "DummySampler"}
# Elements that never produce a sample and do not change the step order.
NON_SAMPLE_TAGS = {
    "TestAction", "HeaderManager", "CookieManager", "CacheManager", "AuthManager", "DNSCacheManager",
    "Arguments", "ConfigTestElement", "CSVDataSet", "ResultCollector", "BackendListener",
    "JSONPostProcessor", "RegexExtractor", "BoundaryExtractor", "XPath2Extractor", "HtmlExtractor",
    "DebugPostProcessor", "JSR223PreProcessor", "JSR223PostProcessor", "BeanShellPreProcessor",
    "BeanShellPostProcessor", "UserParameters", "JSONPathAssertion", "JSR223Assertion",
    "ResponseAssertion", "DurationAssertion", "SizeAssertion", "ConstantTimer", "UniformRandomTimer",
    "GaussianRandomTimer", "ConstantThroughputTimer", "PreciseThroughputTimer", "SyncTimer",
    "CounterConfig", "RandomVariableConfig", "Summariser", "kg.apc.jmeter.timers.VariableThroughputTimer",
}


def _props(element: ET.Element) -> dict[str, str]:
    """Direct child properties of any type (stringProp, intProp, longProp, boolProp)."""
    return {child.get("name", ""): (child.text or "").strip() for child in element if child.get("name")}


def _number(value: str | None) -> int | None:
    try:
        return int(float(value)) if value not in (None, "") else None
    except ValueError:
        return None  # e.g. "${__P(threads,10)}": resolved only at run time


def _enabled(element: ET.Element) -> bool:
    return element.get("enabled", "true") != "false"


def _pairs(hash_tree: ET.Element):
    children = list(hash_tree)
    index = 0
    while index < len(children):
        element = children[index]
        subtree = children[index + 1] if index + 1 < len(children) and children[index + 1].tag == "hashTree" else None
        yield element, subtree
        index += 2 if subtree is not None else 1


def _thread_group(element: ET.Element) -> dict:
    props = _props(element)
    main = element.find("elementProp[@name='ThreadGroup.main_controller']")
    main_props = _props(main) if main is not None else {}
    loops = _number(main_props.get("LoopController.loops"))
    if main_props.get("LoopController.continue_forever") == "true" and loops is None:
        loops = -1
    scheduler = props.get("ThreadGroup.scheduler") == "true"
    return {
        "name": element.get("testname", ""),
        "threads": _number(props.get("ThreadGroup.num_threads")),
        "rampUpSeconds": _number(props.get("ThreadGroup.ramp_time")),
        "loops": loops,
        "durationSeconds": _number(props.get("ThreadGroup.duration")) if scheduler else None,
        "startDelaySeconds": _number(props.get("ThreadGroup.delay")) if scheduler else None,
        "scheduler": scheduler,
        # Absent properties take JMeter's defaults (same user: true, delayed start: false).
        "sameUserOnNextIteration": props.get("ThreadGroup.same_user_on_next_iteration", "true") == "true",
        "delayedStart": props.get("ThreadGroup.delayedStart") == "true",
        "onSampleError": props.get("ThreadGroup.on_sample_error") or "continue",
        "steps": [],
        "ignoredLabels": [],
    }


def _sampler_step(element: ET.Element, scopes: tuple[str, ...], groups: tuple[dict, ...]) -> dict:
    props = _props(element)
    return {
        "label": element.get("testname", ""),
        "method": props.get("HTTPSampler.method", "") if element.tag == "HTTPSamplerProxy" else "",
        "path": props.get("HTTPSampler.path", "") if element.tag == "HTTPSamplerProxy" else "",
        "sampler": element.tag,
        # No server call (e.g. a JSR223 setup script): shown as a step, kept out of the overall KPIs.
        "script": element.tag.rsplit(".", 1)[-1] in SCRIPT_SAMPLERS,
        "repeat": bool(scopes),
        "loopScopes": list(scopes),
        "groups": [dict(item) for item in groups],
    }


def _collect(hash_tree: ET.Element, group: dict, scopes: tuple[str, ...], messages: dict, loop_ids,
             sections: tuple[dict, ...], section_ids) -> None:
    warnings, notices = messages["warnings"], messages["notices"]
    for element, subtree in _pairs(hash_tree):
        if not _enabled(element):
            continue
        tag = element.tag
        name = element.get("testname", "")
        if tag.endswith("Sampler") or tag.endswith("SamplerProxy"):
            step = _sampler_step(element, scopes, sections)
            group["steps"].append(step)
            if step["script"]:
                notices.append(f"{group['name']}: 서버를 호출하지 않는 Sampler '{name}'({tag})는 '스크립트' 단계로 표시하고 KPI·전체 집계에서는 제외합니다.")
            if "${" in name:
                warnings.append(f"{group['name']}: Sampler 이름에 변수가 있어 실행 결과와 짝지을 수 없습니다: '{name}'")
            continue
        if tag == "TransactionController":
            if _props(element).get("TransactionController.parent") == "true":
                # JMeter reports only the transaction sample; its children never reach the listener.
                group["steps"].append(_sampler_step(element, scopes, sections))
                notices.append(f"{group['name']}: 트랜잭션 '{name}'은 부모 샘플만 전송되므로 하위 요청을 묶어 한 단계로 표시합니다.")
            else:
                group["ignoredLabels"].append(name)
                notices.append(f"{group['name']}: 트랜잭션 '{name}'의 하위 요청을 단계로 표시하고, 합계 샘플은 흐름에서 제외합니다.")
                if subtree is not None:
                    _collect(subtree, group, scopes, messages, loop_ids, sections, section_ids)
            continue
        if tag in LOOP_CONTROLLERS:
            loops = _number(_props(element).get("LoopController.loops"))
            repeats = tag != "LoopController" or loops is None or loops != 1
            nested = scopes + (f"l{next(loop_ids)}",) if repeats else scopes
            if subtree is not None:
                _collect(subtree, group, nested, messages, loop_ids, sections, section_ids)
            continue
        if tag in TRANSPARENT_CONTROLLERS:
            if subtree is not None:
                inner = sections + ({"id": f"g{next(section_ids)}", "name": name},)
                _collect(subtree, group, scopes, messages, loop_ids, inner, section_ids)
            continue
        if tag in NON_SAMPLE_TAGS:
            continue
        warnings.append(f"{group['name']}: 지원하지 않는 요소 '{name}'({tag})는 순서대로 펼쳐 표시합니다.")
        if subtree is not None:
            _collect(subtree, group, scopes, messages, loop_ids, sections, section_ids)


def parse_jmx(data: bytes | str) -> dict:
    """Return {testPlan, threadGroups[], warnings[], notices[]} for the enabled thread groups.

    ``warnings`` change what the screen can show; ``notices`` only say how an element is shown.
    """
    root = ET.fromstring(data)
    top = root.find("hashTree")
    if top is None:
        raise ValueError("jmx 형식이 아닙니다: 최상위 hashTree가 없습니다.")
    messages: dict[str, list[str]] = {"warnings": [], "notices": []}
    groups: list[dict] = []
    test_plan = ""
    for plan, plan_tree in _pairs(top):
        if plan.tag != "TestPlan":
            continue
        test_plan = plan.get("testname", "")
        if plan_tree is None:
            continue
        for element, subtree in _pairs(plan_tree):
            if not _enabled(element):
                continue
            # A .jmx names plugin elements by full class name, the live test tree by simple name.
            kind = element.tag.rsplit(".", 1)[-1]
            if kind not in THREAD_GROUPS:
                if kind.endswith("ThreadGroup"):
                    messages["warnings"].append(f"지원하지 않는 Thread Group '{element.get('testname', '')}'({kind})은 화면에 표시하지 않습니다.")
                continue
            group = _thread_group(element)
            if subtree is not None:
                _collect(subtree, group, (), messages, itertools.count(1), (), itertools.count(1))
            if not group["steps"]:
                continue
            group["id"] = f"tg{len(groups) + 1}"
            for order, step in enumerate(group["steps"], start=1):
                step["id"] = f"{group['id']}-s{order}"
                step["order"] = order
            groups.append(group)
    if not groups:
        raise ValueError("활성화된 Thread Group에 Sampler가 없습니다.")
    return {"testPlan": test_plan, "threadGroups": groups, **messages}


def listener_status(data: bytes | str) -> dict:
    """Whether an enabled EventCollectorBackendListener is in the .jmx, and where it sends results."""
    root = ET.fromstring(data)

    def walk(hash_tree: ET.Element):
        for element, subtree in _pairs(hash_tree):
            if not _enabled(element):
                continue  # a disabled element disables everything under it
            if element.tag == "BackendListener" and _props(element).get("classname") == LISTENER_CLASS:
                for argument in element.iter("elementProp"):
                    if _props(argument).get("Argument.name") == "collectorUrl":
                        return {"found": True, "collectorUrl": _props(argument).get("Argument.value") or None}
                return {"found": True, "collectorUrl": None}
            if subtree is not None:
                found = walk(subtree)
                if found:
                    return found
        return None

    top = root.find("hashTree")
    return (walk(top) if top is not None else None) or {"found": False, "collectorUrl": None}


def _fill_element(element: ET.Element, node: dict) -> None:
    """Copy name/enabled and properties; a nested config element arrives as JSON text."""
    for name, value in node.get("props", {}).items():
        child = ET.SubElement(element, "stringProp", {"name": name})
        nested = None
        if isinstance(value, str) and value.startswith("{"):
            try:
                parsed = json.loads(value)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict) and "tag" in parsed:
                nested = parsed
        if nested is None:
            child.text = str(value)
            continue
        # Keep the .jmx elementProp tag; the nested type rides along as an attribute.
        child.tag = "elementProp"
        child.set("name", name)
        child.set("elementType", nested.get("tag") or "")
        _fill_element(child, nested)


def _nodes_to_hash_tree(parent: ET.Element, nodes: list) -> None:
    # The listener serializes each element followed by its child list, as in a .jmx.
    for index in range(0, len(nodes) - 1, 2):
        node, children = nodes[index], nodes[index + 1]
        element = ET.SubElement(parent, node.get("tag", "Unknown"), {
            "testname": node.get("name", ""),
            "enabled": "true" if node.get("enabled", True) else "false",
        })
        _fill_element(element, node)
        subtree = ET.SubElement(parent, "hashTree")
        if isinstance(children, list):
            _nodes_to_hash_tree(subtree, children)


def parse_test_tree(data) -> dict:
    """Same plan as parse_jmx, from the live test tree the listener captures."""
    nodes = json.loads(data) if isinstance(data, (str, bytes)) else data
    if not isinstance(nodes, list):
        raise ValueError("test tree는 요소 배열이어야 합니다.")
    root = ET.Element("jmeterTestPlan")
    top = ET.SubElement(root, "hashTree")
    _nodes_to_hash_tree(top, nodes)
    return parse_jmx(ET.tostring(root, encoding="unicode"))
