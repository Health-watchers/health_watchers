"""Covers issue #2089: Python SDK pagination metadata parsing drift.

As of this change, ``PatientsResource.list()`` / ``AppointmentsResource.list()``
return the server's response envelope verbatim (see the module docstring in
``health_watchers/client.py``: this SDK deliberately returns plain dicts
instead of a typed mirror, specifically so it can't drift out of sync with
the server's schema). There is currently no separate pagination-metadata
parsing step to "drift" in the first place.

These tests pin that passthrough against the REAL envelope shape the backend
actually sends (``apps/api/src/modules/patients/patients.service.ts`` and
``patients.controller.ts``: ``{ total, page, limit, totalPages }`` under the
top-level ``pagination`` key) so that if pagination-specific parsing is ever
added later, a real field-name/shape mismatch against the server is caught
immediately instead of silently drifting, which is the failure mode the
issue describes.
"""

import responses

from health_watchers import HealthWatchersClient

BASE_URL = "https://api.healthwatchers.example/api/v1"


def _client() -> HealthWatchersClient:
    return HealthWatchersClient(base_url=BASE_URL, access_token="test-token")


@responses.activate
def test_patients_list_passes_through_the_real_pagination_envelope() -> None:
    # Mirrors the real shape built by patients.service.ts: pagination.{total,page,limit,totalPages}.
    responses.add(
        responses.GET,
        f"{BASE_URL}/patients",
        json={
            "status": "success",
            "data": [{"id": "pat_1"}, {"id": "pat_2"}],
            "pagination": {"total": 47, "page": 2, "limit": 2, "totalPages": 24},
        },
        status=200,
    )

    client = _client()
    result = client.patients.list(page=2, limit=2)

    assert result["pagination"] == {"total": 47, "page": 2, "limit": 2, "totalPages": 24}
    assert [p["id"] for p in result["data"]] == ["pat_1", "pat_2"]

    sent_params = responses.calls[0].request.params
    assert sent_params == {"page": "2", "limit": "2"}


@responses.activate
def test_appointments_list_passes_through_the_real_pagination_envelope() -> None:
    responses.add(
        responses.GET,
        f"{BASE_URL}/appointments",
        json={
            "status": "success",
            "data": [{"id": "appt_1"}],
            "pagination": {"total": 3, "page": 1, "limit": 20, "totalPages": 1},
        },
        status=200,
    )

    client = _client()
    result = client.appointments.list()

    assert result["pagination"] == {"total": 3, "page": 1, "limit": 20, "totalPages": 1}
    assert [a["id"] for a in result["data"]] == ["appt_1"]


@responses.activate
def test_patients_list_does_not_rename_or_reshape_pagination_fields() -> None:
    """Guards against exactly the drift the issue describes: a future change
    that renames/renests these fields (e.g. to a `next_cursor`/`has_more`
    shape not used by this endpoint) without updating the server to match.
    """
    responses.add(
        responses.GET,
        f"{BASE_URL}/patients",
        json={
            "status": "success",
            "data": [],
            "pagination": {"total": 0, "page": 1, "limit": 20, "totalPages": 0},
        },
        status=200,
    )

    client = _client()
    result = client.patients.list()

    assert set(result["pagination"].keys()) == {"total", "page", "limit", "totalPages"}
    assert "next_cursor" not in result["pagination"]
    assert "has_more" not in result["pagination"]
