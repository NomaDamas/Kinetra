"""G-01a gateway tool_calls and sanitized provider error-body forwarding tests.

Offline: every test uses a fake transport, nothing touches the network.

    uv run pytest packages/engine/tests/test_gateway_tool_calls.py -q
"""

from __future__ import annotations

import json

import pytest
from kinetra_engine.agent.gateway_tools import (
    MAX_ERROR_CODE_LEN,
    MAX_ERROR_MESSAGE_LEN,
    ProviderError,
    ToolCall,
    assistant_tool_call_message,
    decode_tool_arguments,
    normalize_tool_choice,
    normalize_tools,
    parse_provider_error,
    tool_result_message,
)
from kinetra_engine.gateway import (
    Budget,
    BudgetExceeded,
    Gateway,
    HttpRequest,
    HttpResponse,
    LedgerWriteError,
    Reply,
    UpstreamError,
)

KEY = "sk-or-v1-0123456789abcdef0123456789abcdef"
MSG = [{"role": "user", "content": "add a plate on the ground"}]

SAMPLE_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "add_part",
            "description": "Add a part from the library",
            "parameters": {
                "type": "object",
                "properties": {"part": {"type": "string"}},
                "required": ["part"],
            },
        },
    }
]


class FakeTransport:
    def __init__(self, *responses: HttpResponse | BaseException):
        self.requests: list[HttpRequest] = []
        self.responses = list(responses)

    def __call__(self, req: HttpRequest) -> HttpResponse:
        self.requests.append(req)
        r = self.responses.pop(0)
        if isinstance(r, BaseException):
            raise r
        return r


@pytest.fixture(autouse=True)
def core_env(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", KEY)


def make_gw(tmp_path, fake: FakeTransport, budget: Budget | None = None, project: str = "p1") -> Gateway:
    return Gateway(
        default_model="openai/gpt-6.1-sol",
        budgets={project: budget or Budget(max_calls=5)},
        ledger_path=tmp_path / "cost.jsonl",
        transport=fake,
    )


def settled_rows(tmp_path) -> list[dict]:
    rows = [json.loads(line) for line in (tmp_path / "cost.jsonl").read_text(encoding="utf-8").splitlines()]
    return [row for row in rows if row["status"] != "reserved"]


def choice_body(
    *,
    content: str | None = None,
    tool_calls: list | None = None,
    finish_reason: str | None = "stop",
    cost: float | None = 0.015,
    prompt: int = 20,
    completion: int = 12,
    model: str = "openai/gpt-6.1-sol",
) -> bytes:
    message: dict = {"role": "assistant", "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    choice: dict = {"index": 0, "message": message}
    if finish_reason is not None:
        choice["finish_reason"] = finish_reason
    usage: dict = {"prompt_tokens": prompt, "completion_tokens": completion}
    if cost is not None:
        usage["cost"] = cost
    return json.dumps({"model": model, "choices": [choice], "usage": usage}).encode("utf-8")


# ---------------------------------------------------------------- DoD 1: tools & tool_choice in request, tool_calls & finish_reason in Reply


def test_gateway_chat_sends_tools_and_tool_choice_and_returns_structured_tool_calls(tmp_path):
    body = choice_body(
        content=None,
        tool_calls=[
            {
                "id": "call_1",
                "type": "function",
                "function": {"name": "add_part", "arguments": '{"part":"plate"}'},
            },
            {
                "id": "call_2",
                "type": "function",
                "function": {"name": "set_material", "arguments": '{"instance":"plate-1","material":"al6061"}'},
            },
        ],
        finish_reason="tool_calls",
        cost=0.025,
        prompt=42,
        completion=18,
    )
    fake = FakeTransport(HttpResponse(200, body))
    gw = make_gw(tmp_path, fake, Budget(max_cost_usd=1.0, assumed_call_cost_usd=0.02))

    reply = gw.chat("p1", MSG, tools=SAMPLE_TOOLS, tool_choice="required")

    sent = json.loads(fake.requests[0].body)
    assert sent["tools"] == SAMPLE_TOOLS
    assert sent["tool_choice"] == "required"
    assert KEY.encode() not in fake.requests[0].body
    assert isinstance(reply, Reply)
    assert reply.text == ""
    assert reply.finish_reason == "tool_calls"
    assert reply.tool_calls == (
        ToolCall(name="add_part", arguments='{"part":"plate"}', id="call_1"),
        ToolCall(name="set_material", arguments='{"instance":"plate-1","material":"al6061"}', id="call_2"),
    )
    assert reply.prompt_tokens == 42 and reply.completion_tokens == 18
    assert reply.cost_usd == 0.025 and reply.charged_usd == 0.025
    rows = settled_rows(tmp_path)
    assert len(rows) == 1 and rows[0]["status"] == "ok" and rows[0]["charged_micro_usd"] == 25000


def test_gateway_chat_accepts_named_function_tool_choice_and_omits_when_unused(tmp_path):
    named_choice = {"type": "function", "function": {"name": "add_part"}}
    fake = FakeTransport(
        HttpResponse(200, choice_body(content="done", finish_reason="stop")),
        HttpResponse(
            200,
            choice_body(
                content="Calling add_part",
                tool_calls=[{"id": "c1", "type": "function", "function": {"name": "add_part", "arguments": '{"part":"beam"}'}}],
                finish_reason="tool_calls",
            ),
        ),
    )
    gw = make_gw(tmp_path, fake)

    plain = gw.chat("p1", MSG)
    with_tools = gw.chat("p1", MSG, tools=SAMPLE_TOOLS, tool_choice=named_choice)

    req0, req1 = (json.loads(r.body) for r in fake.requests)
    assert "tools" not in req0 and "tool_choice" not in req0
    assert plain.text == "done" and plain.tool_calls == () and plain.finish_reason == "stop"

    assert req1["tools"] == SAMPLE_TOOLS and req1["tool_choice"] == named_choice
    assert with_tools.text == "Calling add_part"
    assert with_tools.finish_reason == "tool_calls"
    assert with_tools.tool_calls == (ToolCall(name="add_part", arguments='{"part":"beam"}', id="c1"),)


def test_gateway_chat_accepts_whitespace_content_when_tool_calls_present(tmp_path):
    body = choice_body(
        content="   \n\t ",
        tool_calls=[{"id": "call_ws", "type": "function", "function": {"name": "add_part", "arguments": "{}"}}],
        finish_reason="tool_calls",
    )
    gw = make_gw(tmp_path, FakeTransport(HttpResponse(200, body)))
    reply = gw.chat("p1", MSG, tools=SAMPLE_TOOLS)
    assert reply.text == ""
    assert reply.tool_calls == (ToolCall(name="add_part", arguments="{}", id="call_ws"),)
    assert reply.finish_reason == "tool_calls"


def test_gateway_chat_accepts_dict_arguments_and_serializes_as_json_string(tmp_path):
    body = choice_body(
        content=None,
        tool_calls=[{"id": "call_dict", "type": "function", "function": {"name": "add_part", "arguments": {"part": "plate"}}}],
        finish_reason="tool_calls",
    )
    gw = make_gw(tmp_path, FakeTransport(HttpResponse(200, body)))
    reply = gw.chat("p1", MSG, tools=SAMPLE_TOOLS)
    assert len(reply.tool_calls) == 1
    assert decode_tool_arguments(reply.tool_calls[0]) == {"part": "plate"}


def test_gateway_chat_supports_followup_tool_result_messages(tmp_path):
    first_tc = ToolCall(name="add_part", arguments='{"part":"plate"}', id="call_7")
    convo = [
        {"role": "user", "content": "add a plate"},
        assistant_tool_call_message([first_tc]),
        tool_result_message("call_7", {"ok": True, "instance": "plate-1"}, name="add_part"),
    ]
    fake = FakeTransport(HttpResponse(200, choice_body(content="Added plate-1.", finish_reason="stop")))
    gw = make_gw(tmp_path, fake)
    reply = gw.chat("p1", convo, tools=SAMPLE_TOOLS, tool_choice="auto")
    sent = json.loads(fake.requests[0].body)
    assert sent["messages"][1]["tool_calls"][0]["id"] == "call_7"
    assert sent["messages"][2] == {"role": "tool", "tool_call_id": "call_7", "content": '{"ok": true, "instance": "plate-1"}', "name": "add_part"}
    assert reply.text == "Added plate-1." and reply.finish_reason == "stop"


def test_gateway_invalid_tools_or_tool_choice_rejected_before_budget_reservation(tmp_path):
    fake = FakeTransport(HttpResponse(200, choice_body(content="ok")))
    gw = make_gw(tmp_path, fake, Budget(max_calls=1))

    with pytest.raises(ValueError, match="tool_choice requires"):
        gw.chat("p1", MSG, tool_choice="required")
    with pytest.raises(ValueError, match="tool_choice string"):
        gw.chat("p1", MSG, tools=SAMPLE_TOOLS, tool_choice="invalid")
    with pytest.raises(ValueError, match="type must be 'function'"):
        gw.chat("p1", MSG, tools=[{"type": "other", "function": {"name": "x"}}])
    with pytest.raises(ValueError, match="name must be a non-empty string"):
        gw.chat("p1", MSG, tools=[{"type": "function", "function": {"name": "  "}}])

    assert fake.requests == []
    assert gw.usage("p1")["calls"] == 0 and gw.usage("p1")["calls_left"] == 1
    assert gw.chat("p1", MSG).text == "ok"


# ---------------------------------------------------------------- DoD 2: empty response (no content and no tool_calls) fails and charges


@pytest.mark.parametrize(
    "body",
    [
        choice_body(content=None, tool_calls=None, finish_reason="stop"),
        choice_body(content="   ", tool_calls=[], finish_reason="stop"),
        choice_body(content="", tool_calls=[], finish_reason="length"),
        # Malformed tool_calls shapes are rejected as malformed and charged.
        json.dumps({"choices": [{"message": {"role": "assistant", "content": None, "tool_calls": "not-a-list"}}]}).encode(),
        json.dumps({"choices": [{"message": {"role": "assistant", "content": None, "tool_calls": [{"type": "function", "function": {"name": "", "arguments": "{}"}}]}}]}).encode(),
        json.dumps({"choices": [{"message": {"role": "assistant", "content": None, "tool_calls": [{"type": "function", "function": {"name": "add_part", "arguments": 123}}]}}]}).encode(),
    ],
)
def test_gateway_empty_or_malformed_tool_call_response_raises_and_charges_budget(tmp_path, body):
    fake = FakeTransport(HttpResponse(200, body))
    gw = make_gw(tmp_path, fake, Budget(max_cost_usd=1.0, assumed_call_cost_usd=0.20))

    with pytest.raises(UpstreamError, match="no message content") as exc_info:
        gw.chat("p1", MSG, tools=SAMPLE_TOOLS)

    assert exc_info.value.status == 200
    assert exc_info.value.error_code is None and exc_info.value.error_message is None
    assert gw.usage("p1")["calls"] == 1
    assert gw.usage("p1")["charged_usd"] == pytest.approx(0.20)
    rows = settled_rows(tmp_path)
    assert len(rows) == 1 and rows[0]["status"] == "malformed" and rows[0]["charged_micro_usd"] == 200000


# ---------------------------------------------------------------- DoD 3: UpstreamError carries status + masked error.code & error.message, never full body


def test_gateway_upstream_error_forwards_structured_masked_code_and_message_without_full_body(tmp_path):
    secret_metadata_marker = "RAW_PROVIDER_METADATA_TRACE_SHOULD_NOT_LEAK"
    err_body = {
        "error": {
            "code": f"rate_limit_{KEY}",
            "message": f"Key {KEY} or Bearer abcdefghijklmnopqrstuvwxyz012345 rejected",
            "metadata": {
                "provider_name": "upstream-x",
                "raw": f"{secret_metadata_marker} {KEY}",
            },
        },
        "usage": {"cost": 0.05, "prompt_tokens": 9, "completion_tokens": 0},
    }
    fake = FakeTransport(HttpResponse(429, json.dumps(err_body).encode("utf-8")))
    gw = make_gw(tmp_path, fake, Budget(max_cost_usd=1.0, assumed_call_cost_usd=0.02))

    with pytest.raises(UpstreamError) as exc_info:
        gw.chat("p1", MSG, tools=SAMPLE_TOOLS)

    err = exc_info.value
    assert err.status == 429
    assert err.error_code == "rate_limit_***"
    assert err.error_message is not None
    assert "rejected" in err.error_message and "***" in err.error_message
    for field in (str(err), repr(err), str(err.error_code), str(err.error_message)):
        assert KEY not in field
        assert "0123456789abcdef" not in field
        assert "abcdefghijklmnopqrstuvwxyz" not in field
        assert secret_metadata_marker not in field
    # Full raw body is never stored as an attribute on UpstreamError.
    assert not hasattr(err, "body")
    assert not hasattr(err, "raw_body")
    assert not hasattr(err, "metadata")
    # Cost and ledger accounting follow G-01 rules.
    assert gw.usage("p1")["calls"] == 1
    assert gw.usage("p1")["charged_usd"] == pytest.approx(0.05)
    rows = settled_rows(tmp_path)
    assert rows[0]["status"] == "http_error" and rows[0]["http_status"] == 429 and rows[0]["cost_usd"] == 0.05


def test_gateway_upstream_error_supports_numeric_error_code_and_truncates_long_fields(tmp_path):
    long_msg = "M" * 600 + f" {KEY}"
    err_body = {"error": {"code": 503, "message": long_msg, "metadata": {"extra": "X" * 1000}}}
    fake = FakeTransport(HttpResponse(503, json.dumps(err_body).encode("utf-8")))
    gw = make_gw(tmp_path, fake)

    with pytest.raises(UpstreamError) as exc_info:
        gw.chat("p1", MSG)

    err = exc_info.value
    assert err.status == 503
    assert err.error_code == 503
    assert err.error_message is not None and len(err.error_message) <= MAX_ERROR_MESSAGE_LEN
    assert "X" * 50 not in str(err)
    assert KEY not in str(err)


def test_gateway_upstream_error_handles_non_json_body_with_redaction_and_bounding(tmp_path):
    raw_html = (f"<html><body>Upstream error with {KEY} and Bearer zzzzzzzzzzzzzzzzzzzzzzzzzzzz " + "A" * 500 + "</body></html>").encode()
    fake = FakeTransport(HttpResponse(502, raw_html))
    gw = make_gw(tmp_path, fake)

    with pytest.raises(UpstreamError) as exc_info:
        gw.chat("p1", MSG)

    err = exc_info.value
    assert err.status == 502
    assert err.error_code is None and err.error_message is None
    assert KEY not in str(err)
    assert "zzzzzzzzzzzzzzzzzzzzzzzzzzzz" not in str(err)
    assert "***" in str(err)
    assert len(str(err)) < 400


def test_gateway_tool_call_reply_masks_exact_key_without_corrupting_hyphenated_identifiers(tmp_path):
    body = choice_body(
        content=f"Check disk-brake-rotor key={KEY}",
        tool_calls=[
            {
                "id": f"call-{KEY}",
                "type": "function",
                "function": {
                    "name": "add_part",
                    "arguments": json.dumps({"part": "disk-brake-rotor", "note": f"secret {KEY}"}),
                },
            }
        ],
        finish_reason="tool_calls",
    )
    gw = make_gw(tmp_path, FakeTransport(HttpResponse(200, body)))
    reply = gw.chat("p1", MSG, tools=SAMPLE_TOOLS)

    assert reply.text == "Check disk-brake-rotor key=***"
    assert len(reply.tool_calls) == 1
    tc = reply.tool_calls[0]
    assert tc.id == "call-***"
    assert decode_tool_arguments(tc) == {"part": "disk-brake-rotor", "note": "secret ***"}
    for text in (reply.text, tc.id, tc.name, tc.arguments, str(reply.finish_reason), (tmp_path / "cost.jsonl").read_text()):
        assert KEY not in text


def test_gateway_budget_and_ledger_write_failure_preserve_tool_call_reply_and_structured_error(tmp_path):
    body = choice_body(
        content=None,
        tool_calls=[{"id": "c_paid", "type": "function", "function": {"name": "add_part", "arguments": '{"part":"wheel"}'}}],
        finish_reason="tool_calls",
        cost=0.04,
    )
    gw = make_gw(tmp_path, FakeTransport(HttpResponse(200, body)), Budget(max_calls=2))

    real_append = gw._ledger.append

    def fail_after_reserve(entry):
        if entry["status"] == "reserved":
            return real_append(entry)
        raise OSError("disk full")

    gw._ledger.append = fail_after_reserve
    with pytest.raises(LedgerWriteError) as exc_info:
        gw.chat("p1", MSG, tools=SAMPLE_TOOLS)

    assert exc_info.value.reply is not None
    assert exc_info.value.reply.tool_calls == (ToolCall(name="add_part", arguments='{"part":"wheel"}', id="c_paid"),)
    assert exc_info.value.reply.finish_reason == "tool_calls"
    assert exc_info.value.charged_usd == pytest.approx(0.04)

    # Error path ledger write failure preserves structured error_code & error_message on upstream.
    gw2 = make_gw(
        tmp_path / "sub",
        FakeTransport(HttpResponse(400, json.dumps({"error": {"code": "invalid_tool", "message": f"bad {KEY}"}}).encode())),
        Budget(max_calls=2),
    )
    real_append2 = gw2._ledger.append

    def fail_after_reserve2(entry):
        if entry["status"] == "reserved":
            return real_append2(entry)
        raise OSError("disk full")

    gw2._ledger.append = fail_after_reserve2
    with pytest.raises(LedgerWriteError) as exc_info2:
        gw2.chat("p1", MSG, tools=SAMPLE_TOOLS)

    upstream = exc_info2.value.upstream
    assert isinstance(upstream, UpstreamError)
    assert upstream.status == 400 and upstream.error_code == "invalid_tool"
    assert upstream.error_message == "bad ***"
    assert KEY not in str(upstream)


def test_gateway_tool_calls_respect_budget_limit(tmp_path):
    body = choice_body(
        content=None,
        tool_calls=[{"id": "c1", "type": "function", "function": {"name": "add_part", "arguments": "{}"}}],
        finish_reason="tool_calls",
        cost=0.06,
    )
    fake = FakeTransport(HttpResponse(200, body), HttpResponse(200, body))
    gw = make_gw(tmp_path, fake, Budget(max_cost_usd=0.10, assumed_call_cost_usd=0.05))
    gw.chat("p1", MSG, tools=SAMPLE_TOOLS)
    with pytest.raises(BudgetExceeded):
        gw.chat("p1", MSG, tools=SAMPLE_TOOLS)
    assert len(fake.requests) == 1


def test_helper_unit_edge_cases():
    assert normalize_tools(None) is None
    assert normalize_tools([]) is None
    assert normalize_tool_choice(None, has_tools=False) is None
    assert normalize_tool_choice("auto", has_tools=True) == "auto"

    parsed = parse_provider_error({"error": {"code": "C" * 300, "message": "M" * 400}}, (KEY,))
    assert isinstance(parsed, ProviderError)
    assert isinstance(parsed.code, str) and len(parsed.code) == MAX_ERROR_CODE_LEN
    assert isinstance(parsed.message, str) and len(parsed.message) == MAX_ERROR_MESSAGE_LEN

    with pytest.raises(ValueError, match="invalid JSON"):
        decode_tool_arguments(ToolCall(name="add_part", arguments="{bad"))
    with pytest.raises(ValueError, match="JSON object"):
        decode_tool_arguments(ToolCall(name="add_part", arguments="[1, 2]"))
