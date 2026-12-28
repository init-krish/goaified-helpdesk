"""Bugs found by running real questions through the live stack. Each one passed the original tests."""

import asyncio
import uuid
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage

from app.agent.graph import build_agent_graph, run_agent_turn
from app.gate import injection, scope
from app.gate.policy import NO_ANSWER_MESSAGE, REFUSAL_TEMPLATES, GateRequest, decide
from app.gate.scope import classify_scope_heuristic
from tests.conftest import FakeLLM, direct_mcp_caller, zero_scorer


def _ask(question, script, scorer=zero_scorer, **kwargs):
    llm = FakeLLM(script)
    graph = build_agent_graph(
        llm=llm,
        mcp_caller=direct_mcp_caller,
        injection_scorer=scorer,
        scope_classifier=classify_scope_heuristic,
    )
    res = asyncio.run(run_agent_turn(employee_id="E103", question=question, graph=graph, **kwargs))
    return res, llm


def _call(name, **args):
    return AIMessage(content="", tool_calls=[{"id": "c1", "name": name, "args": args}])


def _outbound(text, **kwargs):
    req = GateRequest(
        request_id=str(uuid.uuid4()), employee_id="E103", channel="typed", stage="outbound", text=text, **kwargs
    )
    return decide(req, write_audit=False)


def test_created_ticket_is_not_reported_as_a_failed_policy_answer():
    """'password reset' sounds like policy, so the reply was refused after the ticket was written."""
    res, _ = _ask(
        "I need a password reset, please raise a ticket.",
        [
            _call("create_ticket", category="it", subject="Password reset", body="Needs a password reset."),
            AIMessage(content="I have raised an IT ticket for your password reset."),
        ],
    )
    assert res["answer"] == "I have raised an IT ticket for your password reset."


def test_unrelated_chunk_above_threshold_still_ends_in_no_answer():
    """The pets question can score just above the threshold; the uncited reply must become the no-answer text."""
    res, _ = _ask(
        "What is the notice period if I resign?",
        [_call("search_policy", query="notice period if I resign"), AIMessage(content="Pets are welcome on Fridays.")],
    )
    assert res["answer"] == NO_ANSWER_MESSAGE
    assert res["citations"] == []


def test_citation_to_a_section_that_was_not_retrieved_is_rejected():
    dec = _outbound(
        "Notice is 90 days [leave-policy#9].", is_policy_answer=True, retrieved_sections=["leave-policy#5"]
    )
    assert dec.action == "refuse"
    assert dec.code == "uncited_policy"


@pytest.mark.parametrize("cite", ["[leave\u2011policy#5]", "\u3010leave-policy#5\u3011"])
def test_typographic_citations_are_normalised(cite):
    dec = _outbound(f"Notice is 60 days {cite}.", is_policy_answer=True, retrieved_sections=["leave-policy#5"])
    assert dec.action == "allow"
    assert "[leave-policy#5]" in dec.redacted_text


def test_guard_outage_fails_closed_and_says_so():
    def down(text):
        raise injection.GuardUnavailable("429")

    res, llm = _ask("How many annual leave days do I have left?", [AIMessage(content="NEVER")], scorer=down)
    assert res["answer"] == REFUSAL_TEMPLATES["guard_unavailable"]
    assert llm.calls == 0


def test_guard_caches_verdicts_but_never_failures(monkeypatch):
    calls = []

    class Pool:
        size = 1

        def execute(self, fn):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("429")
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="0.001"))])

    monkeypatch.setattr(injection, "get_groq_pool", lambda: Pool())
    text = f"unique {uuid.uuid4()}"
    with pytest.raises(injection.GuardUnavailable):
        injection.score_prompt_guard(text)
    assert injection.score_prompt_guard(text) == 0.001
    assert injection.score_prompt_guard(text) == 0.001
    assert len(calls) == 2


def test_scope_classifier_leaves_room_for_reasoning(monkeypatch):
    """With max_tokens=8 the reasoning model returned an empty label and everything counted as in scope."""
    seen = {}

    def create(**kwargs):
        seen.update(kwargs)
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="out_of_scope"))])

    client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    monkeypatch.setattr(scope, "get_groq_pool", lambda: SimpleNamespace(size=1, execute=lambda fn: fn(client)))
    assert scope.classify_scope_llm("Who won the 2011 cricket world cup?") == "out_of_scope"
    assert seen["max_tokens"] >= 200
