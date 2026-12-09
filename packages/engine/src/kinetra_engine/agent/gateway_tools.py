"""Agent-facing gateway tool-call translation and error-body helpers (G-01a).

Provides the structured OpenAI/OpenRouter tool-call translation types and helpers alongside conversation
message builders (`assistant_tool_call_message`, `tool_result_message`, `decode_tool_arguments`) used when
driving `Gateway.chat(..., tools=..., tool_choice=...)` with tool-calling turns.
"""

from __future__ import annotations

import json
from typing import Any, Mapping, Sequence

from ..gateway.tools import (
    MAX_ERROR_CODE_LEN,
    MAX_ERROR_MESSAGE_LEN,
    VALID_TOOL_CHOICE_STRINGS,
    ProviderError,
    ToolCall,
    extract_choice_payload,
    format_upstream_error,
    normalize_tool_choice,
    normalize_tools,
    parse_provider_error,
    parse_tool_calls,
)


def decode_tool_arguments(call: ToolCall) -> dict[str, Any]:
    """Parse a `ToolCall.arguments` JSON string into a JSON object dict.

    Raises `ValueError` if `arguments` is not valid JSON or does not decode to an object.
    """
    try:
        parsed = json.loads(call.arguments)
    except json.JSONDecodeError as e:
        raise ValueError(f"tool call {call.name!r} has invalid JSON arguments: {e.msg}") from None
    if not isinstance(parsed, dict):
        raise ValueError(f"tool call {call.name!r} arguments must decode to a JSON object")
    return parsed


def assistant_tool_call_message(
    tool_calls: Sequence[ToolCall],
    *,
    content: str | None = None,
) -> dict[str, Any]:
    """Build an OpenAI/OpenRouter assistant message carrying `tool_calls` for follow-up turns."""
    serialized = [
        {
            "id": tc.id,
            "type": "function",
            "function": {"name": tc.name, "arguments": tc.arguments},
        }
        for tc in tool_calls
    ]
    return {"role": "assistant", "content": content, "tool_calls": serialized}


def tool_result_message(
    tool_call_id: str,
    content: str | Mapping[str, Any],
    *,
    name: str | None = None,
) -> dict[str, Any]:
    """Build an OpenAI/OpenRouter `role="tool"` message referencing a prior `ToolCall.id`."""
    body = content if isinstance(content, str) else json.dumps(dict(content), ensure_ascii=False)
    msg: dict[str, Any] = {"role": "tool", "tool_call_id": tool_call_id, "content": body}
    if name is not None:
        msg["name"] = name
    return msg


__all__ = [
    "MAX_ERROR_CODE_LEN",
    "MAX_ERROR_MESSAGE_LEN",
    "VALID_TOOL_CHOICE_STRINGS",
    "ProviderError",
    "ToolCall",
    "assistant_tool_call_message",
    "decode_tool_arguments",
    "extract_choice_payload",
    "format_upstream_error",
    "normalize_tool_choice",
    "normalize_tools",
    "parse_provider_error",
    "parse_tool_calls",
    "tool_result_message",
]
