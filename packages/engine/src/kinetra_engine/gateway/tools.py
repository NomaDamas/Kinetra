"""Structured tool-call translation and sanitized provider-error parsing for the LLM gateway (G-01a).

Pure helpers used by `gateway/client.py` (and re-exported with conversation helpers in `agent/gateway_tools.py`):
- Request side: validate and copy OpenAI/OpenRouter `tools` and `tool_choice` payloads before budget reservation.
- Response side: parse `choices[0].message.tool_calls` and `choices[0].finish_reason` with exact-key masking (`mask_exact`).
- Error side: extract a bounded, pattern-redacted `(code, message)` pair (`ProviderError`) from provider HTTP error bodies
  without ever attaching or forwarding the raw response body.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

from .redact import mask_exact, redact

VALID_TOOL_CHOICE_STRINGS = frozenset({"auto", "none", "required"})
MAX_ERROR_CODE_LEN = 128
MAX_ERROR_MESSAGE_LEN = 300
_RAW_BODY_SCAN_LIMIT = 8192


@dataclass(frozen=True)
class ToolCall:
    """One function tool call returned by the model in `choices[0].message.tool_calls`."""

    name: str
    arguments: str  # JSON argument string as returned by the provider (or serialized from a dict)
    id: str = ""


@dataclass(frozen=True)
class ProviderError:
    """Sanitized structured error extracted from a provider HTTP error response.

    Never stores the raw HTTP body or unredacted metadata.
    """

    code: str | int | None = None
    message: str | None = None


def normalize_tools(tools: Sequence[Mapping[str, Any]] | None) -> list[dict[str, Any]] | None:
    """Validate and copy OpenAI/OpenRouter function tool definitions for a chat request.

    Returns `None` when `tools` is `None` or empty. Raises `ValueError` on malformed tool specs so invalid
    requests fail before any budget is reserved.
    """
    if tools is None:
        return None
    if isinstance(tools, (str, bytes)) or not isinstance(tools, Sequence):
        raise ValueError("tools must be a sequence of function tool definitions")
    if not tools:
        return None
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(tools):
        if not isinstance(item, Mapping):
            raise ValueError(f"tools[{idx}] must be a mapping")
        if item.get("type") != "function":
            raise ValueError(f"tools[{idx}].type must be 'function'")
        fn = item.get("function")
        if not isinstance(fn, Mapping):
            raise ValueError(f"tools[{idx}].function must be a mapping")
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"tools[{idx}].function.name must be a non-empty string")
        params = fn.get("parameters")
        if params is not None and not isinstance(params, Mapping):
            raise ValueError(f"tools[{idx}].function.parameters must be a mapping")
        fn_copy: dict[str, Any] = dict(fn)
        fn_copy["name"] = name
        if params is not None:
            fn_copy["parameters"] = dict(params)
        item_copy = dict(item)
        item_copy["type"] = "function"
        item_copy["function"] = fn_copy
        out.append(item_copy)
    return out


def normalize_tool_choice(
    tool_choice: str | Mapping[str, Any] | None,
    *,
    has_tools: bool,
) -> str | dict[str, Any] | None:
    """Validate and copy `tool_choice` (`'auto'`, `'none'`, `'required'`, or a named function choice)."""
    if tool_choice is None:
        return None
    if not has_tools:
        raise ValueError("tool_choice requires a non-empty tools list")
    if isinstance(tool_choice, str):
        if tool_choice not in VALID_TOOL_CHOICE_STRINGS:
            raise ValueError(f"tool_choice string must be one of {sorted(VALID_TOOL_CHOICE_STRINGS)}")
        return tool_choice
    if isinstance(tool_choice, Mapping):
        if tool_choice.get("type") != "function":
            raise ValueError("tool_choice mapping must have type='function'")
        fn = tool_choice.get("function")
        if not isinstance(fn, Mapping):
            raise ValueError("tool_choice.function must be a mapping")
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError("tool_choice.function.name must be a non-empty string")
        return {"type": "function", "function": {"name": name}}
    raise ValueError("tool_choice must be a string ('auto'|'none'|'required') or a function mapping")


def parse_tool_calls(raw: Any, secrets: tuple[str, ...] = ()) -> tuple[ToolCall, ...] | None:
    """Parse `message.tool_calls` into masked `ToolCall` records.

    Returns `()` when `raw` is `None` or an empty list, a non-empty tuple when valid, or `None` when malformed.
    """
    if raw is None:
        return ()
    if not isinstance(raw, list):
        return None
    if not raw:
        return ()
    calls: list[ToolCall] = []
    for entry in raw:
        if not isinstance(entry, Mapping):
            return None
        kind = entry.get("type")
        if kind is not None and kind != "function":
            return None
        fn = entry.get("function")
        if not isinstance(fn, Mapping):
            return None
        name = fn.get("name")
        if not isinstance(name, str) or not name.strip():
            return None
        raw_args = fn.get("arguments")
        if isinstance(raw_args, str):
            args_str = raw_args
        elif isinstance(raw_args, Mapping):
            try:
                args_str = json.dumps(mask_exact(dict(raw_args), secrets), ensure_ascii=False)
            except (TypeError, ValueError):
                return None
        else:
            return None
        raw_id = entry.get("id")
        if raw_id is None:
            call_id = ""
        elif isinstance(raw_id, str):
            call_id = raw_id
        else:
            return None
        calls.append(
            ToolCall(
                name=str(mask_exact(name, secrets)),
                arguments=str(mask_exact(args_str, secrets)),
                id=str(mask_exact(call_id, secrets)),
            )
        )
    return tuple(calls)


def extract_choice_payload(
    data: Mapping[str, Any],
    secrets: tuple[str, ...] = (),
) -> tuple[str, tuple[ToolCall, ...], str | None] | None:
    """Extract `(text, tool_calls, finish_reason)` from `choices[0]`.

    Returns `None` when the response has neither non-blank message content nor valid `tool_calls`,
    or when `tool_calls` is malformed.
    """
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], Mapping):
        return None
    choice = choices[0]
    msg = choice.get("message")
    if not isinstance(msg, Mapping):
        return None

    raw_content = msg.get("content")
    text = raw_content if isinstance(raw_content, str) and raw_content.strip() else ""

    tool_calls = parse_tool_calls(msg.get("tool_calls"), secrets)
    if tool_calls is None:
        return None

    if not text and not tool_calls:
        return None

    raw_finish = choice.get("finish_reason")
    finish_reason = str(mask_exact(raw_finish, secrets)) if isinstance(raw_finish, str) and raw_finish.strip() else None
    masked_text = str(mask_exact(text, secrets)) if text else ""
    return masked_text, tool_calls, finish_reason


def parse_provider_error(data: Mapping[str, Any], secrets: tuple[str, ...] = ()) -> ProviderError:
    """Extract a masked, bounded `ProviderError(code, message)` from a parsed JSON error body.

    Never copies `metadata` or the full response body.
    """
    err = data.get("error")
    if isinstance(err, Mapping):
        raw_code = err.get("code")
        code: str | int | None = None
        if isinstance(raw_code, str) and raw_code.strip():
            code = redact(raw_code.strip(), secrets)[:MAX_ERROR_CODE_LEN]
        elif isinstance(raw_code, int) and not isinstance(raw_code, bool):
            code = raw_code

        raw_msg = err.get("message")
        message: str | None = None
        if isinstance(raw_msg, str) and raw_msg.strip():
            message = redact(raw_msg.strip(), secrets)[:MAX_ERROR_MESSAGE_LEN]
        return ProviderError(code=code, message=message)

    if isinstance(err, str) and err.strip():
        return ProviderError(code=None, message=redact(err.strip(), secrets)[:MAX_ERROR_MESSAGE_LEN])

    return ProviderError()


def format_upstream_error(
    status: int,
    provider_error: ProviderError,
    body: bytes,
    secrets: tuple[str, ...] = (),
) -> str:
    """Build a bounded, redacted one-line summary for `UpstreamError` without exposing raw secrets or full bodies."""
    note = " (redirects are not followed)" if 300 <= status < 400 else ""
    if provider_error.message:
        prefix = f"[{provider_error.code}] " if provider_error.code is not None else ""
        detail = f"{prefix}{provider_error.message}"
    elif provider_error.code is not None:
        detail = f"[{provider_error.code}]"
    else:
        raw_snippet = body[:_RAW_BODY_SCAN_LIMIT].decode("utf-8", errors="replace").strip() if body else ""
        cleaned = " ".join(redact(raw_snippet, secrets).split())
        detail = cleaned[:200] if cleaned else "empty error response"
    return redact(f"HTTP {status}{note}: {detail[:MAX_ERROR_MESSAGE_LEN]}", secrets)
