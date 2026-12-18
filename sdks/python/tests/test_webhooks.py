"""Shared test-vector verification for the Health Watchers Python SDK."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from health_watchers.webhooks import (
    verify_legacy_webhook_signature,
    verify_webhook_signature,
    verify_webhook_signature_v1,
)

VECTORS_PATH = Path(__file__).resolve().parents[2] / "test-vectors" / "webhooks.json"
VECTORS_DATA = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
V1_VECTORS = [v for v in VECTORS_DATA["vectors"] if v["scheme"] == "v1"]
LEGACY_VECTORS = [v for v in VECTORS_DATA["vectors"] if v["scheme"] == "legacy"]


@pytest.mark.parametrize("vector", V1_VECTORS, ids=[v["name"] for v in V1_VECTORS])
def test_v1_shared_vectors(vector: dict) -> None:
    expected = vector["expectedValid"]
    assert (
        verify_webhook_signature_v1(
            vector["secret"],
            vector["payload"],
            vector["header"],
            tolerance_seconds=vector["toleranceSeconds"],
            now=vector["now"],
        )
        is expected
    )
    assert (
        verify_webhook_signature(
            vector["secret"],
            vector["payload"],
            vector["header"],
            tolerance_seconds=vector["toleranceSeconds"],
            now=vector["now"],
        )
        is expected
    )


@pytest.mark.parametrize("vector", LEGACY_VECTORS, ids=[v["name"] for v in LEGACY_VECTORS])
def test_legacy_shared_vectors(vector: dict) -> None:
    expected = vector["expectedValid"]
    assert (
        verify_legacy_webhook_signature(
            vector["secret"],
            vector["payload"],
            vector["header"],
        )
        is expected
    )
    assert (
        verify_webhook_signature(
            vector["secret"],
            vector["payload"],
            vector["header"],
        )
        is expected
    )
