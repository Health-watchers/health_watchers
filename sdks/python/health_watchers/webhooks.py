"""Helpers for verifying Health Watchers webhook deliveries.

Every webhook delivery is signed with HMAC-SHA256 using the webhook's shared
secret (configured when the webhook was registered) and the raw JSON request
body.

Current scheme (``X-Webhook-Signature-256``):
    ``t=<unix_seconds>,v1=<hex_hmac_sha256>`` where the HMAC is computed over
    ``f"{t}.{raw_body}"``. Verifiers enforce a freshness window (default 300s)
    and compare digests in constant time.

Legacy scheme (``X-Webhook-Signature``):
    Bare 64-character lowercase hex HMAC-SHA256 over ``raw_body`` only (no
    timestamp / replay protection). Kept for backwards compatibility.

Example (e.g. inside a Flask/Django/FastAPI webhook handler):

    >>> from health_watchers.webhooks import verify_webhook_signature_v1
    >>> raw_body = request.get_data(as_text=True)  # the *raw* request body
    >>> signature = request.headers.get("X-Webhook-Signature-256", "")
    >>> if not verify_webhook_signature_v1(webhook_secret, raw_body, signature):
    ...     raise ValueError("Invalid webhook signature")
"""

from __future__ import annotations

import hashlib
import hmac
import re
import time

__all__ = [
    "DEFAULT_TOLERANCE_SECONDS",
    "compute_webhook_signature",
    "compute_webhook_signature_v1",
    "verify_webhook_signature",
    "verify_webhook_signature_v1",
    "verify_legacy_webhook_signature",
]

DEFAULT_TOLERANCE_SECONDS = 300

_HEX_64_RE = re.compile(r"^[0-9a-f]{64}$")
_DIGITS_RE = re.compile(r"^\d+$")


def compute_webhook_signature(secret: str, payload: str) -> str:
    """Compute the legacy bare-hex HMAC-SHA256 digest for a webhook payload.

    This mirrors the server-side ``generateWebhookSignature`` implementation:
    ``crypto.createHmac('sha256', secret).update(payload).digest('hex')``.

    Args:
        secret: The webhook's shared secret.
        payload: The *raw* request body string (exactly as received, before
            any JSON re-serialization -- re-serializing can change field
            ordering/whitespace and produce a mismatched signature).

    Returns:
        The lowercase hex-encoded HMAC-SHA256 signature.
    """
    return hmac.new(
        secret.encode("utf-8"),
        payload.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def compute_webhook_signature_v1(secret: str, payload: str, timestamp: int) -> str:
    """Compute the v1 ``X-Webhook-Signature-256`` header value.

    Args:
        secret: The webhook's shared secret.
        payload: The exact raw request body string.
        timestamp: Unix epoch timestamp in seconds.

    Returns:
        Header value formatted as ``t=<timestamp>,v1=<hex_hmac_sha256>``.
    """
    signed_payload = f"{timestamp}.{payload}"
    digest = compute_webhook_signature(secret, signed_payload)
    return f"t={timestamp},v1={digest}"


def verify_webhook_signature_v1(
    secret: str,
    payload: str,
    header: str,
    *,
    tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
    now: int | float | None = None,
) -> bool:
    """Verify a timestamped ``X-Webhook-Signature-256`` header value.

    Enforces timestamp freshness within ``tolerance_seconds`` and compares
    the HMAC-SHA256 digest in constant time using :func:`hmac.compare_digest`.

    Args:
        secret: The webhook's shared secret.
        payload: The raw request body string that was signed.
        header: The value of the incoming ``X-Webhook-Signature-256`` header.
        tolerance_seconds: Maximum allowed clock skew / age in seconds (default 300).
        now: Optional reference Unix timestamp in seconds (defaults to ``time.time()``).

    Returns:
        ``True`` if the header is well-formed, fresh, and matches the expected HMAC;
        ``False`` otherwise.
    """
    if not isinstance(secret, str) or not isinstance(payload, str) or not isinstance(header, str):
        return False
    if not secret or not payload or not header:
        return False

    parts: dict[str, str] = {}
    for segment in header.split(","):
        trimmed = segment.strip()
        if "=" not in trimmed:
            continue
        key, value = trimmed.split("=", 1)
        key = key.strip()
        value = value.strip()
        if key:
            parts[key] = value

    timestamp_str = parts.get("t")
    v1 = parts.get("v1")
    if not timestamp_str or not v1 or not _DIGITS_RE.match(timestamp_str):
        return False

    now_sec = int(time.time()) if now is None else int(now)
    timestamp = int(timestamp_str)
    if abs(now_sec - timestamp) > tolerance_seconds:
        return False

    if not _HEX_64_RE.match(v1):
        return False

    expected = compute_webhook_signature(secret, f"{timestamp_str}.{payload}")
    return hmac.compare_digest(expected, v1)


def verify_legacy_webhook_signature(secret: str, payload: str, signature: str) -> bool:
    """Verify a legacy bare-hex ``X-Webhook-Signature`` header value.

    Uses constant-time comparison but provides no replay protection. Prefer
    :func:`verify_webhook_signature_v1` with ``X-Webhook-Signature-256``.
    """
    if not isinstance(secret, str) or not isinstance(payload, str) or not isinstance(signature, str):
        return False
    if not secret or not payload or not signature:
        return False
    if not _HEX_64_RE.match(signature):
        return False

    expected = compute_webhook_signature(secret, payload)
    return hmac.compare_digest(expected, signature)


def verify_webhook_signature(
    secret: str,
    payload: str,
    signature: str,
    *,
    tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
    now: int | float | None = None,
) -> bool:
    """Verify a webhook signature header (v1 ``X-Webhook-Signature-256`` or legacy bare hex).

    Uses a constant-time comparison to avoid leaking timing information that
    could help an attacker forge a valid signature. For v1 headers
    (``t=<ts>,v1=<hex>``), also enforces the replay-protection freshness window.

    Args:
        secret: The webhook's shared secret.
        payload: The raw request body string that was signed.
        signature: The value of the incoming ``X-Webhook-Signature-256`` or
            ``X-Webhook-Signature`` header.
        tolerance_seconds: Maximum allowed clock skew / age in seconds for v1
            signatures (default 300).
        now: Optional reference Unix timestamp in seconds for v1 verification.

    Returns:
        ``True`` if the signature is valid, ``False`` otherwise (including if
        ``signature`` is malformed or expired).
    """
    if not isinstance(secret, str) or not isinstance(payload, str) or not isinstance(signature, str):
        return False
    if not secret or not payload or not signature:
        return False

    if "=" in signature or "," in signature:
        return verify_webhook_signature_v1(
            secret,
            payload,
            signature,
            tolerance_seconds=tolerance_seconds,
            now=now,
        )

    return verify_legacy_webhook_signature(secret, payload, signature)
