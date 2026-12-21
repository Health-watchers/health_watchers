"""HTTP client for the Health Watchers API.

This is a thin, dependency-light wrapper around ``requests`` that mirrors the
handful of endpoints most third-party integrations need: authentication,
patients, appointments, and payments. It is intentionally not a full
type-safe mirror of the API -- response payloads are returned as plain
``dict`` objects (as decoded from JSON) so the SDK stays small and doesn't
drift out of sync with the server's schemas.

Example:
    >>> from health_watchers import HealthWatchersClient
    >>> client = HealthWatchersClient(base_url="https://api.healthwatchers.com/api/v1")
    >>> client.login("doctor@example.com", "hunter2")
    >>> patient = client.patients.create(
    ...     first_name="Jane",
    ...     last_name="Doe",
    ...     date_of_birth="1990-01-01",
    ...     sex="female",
    ...     contact_number="+15551234567",
    ... )
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import requests

__all__ = [
    "HealthWatchersError",
    "HealthWatchersAPIError",
    "HealthWatchersClient",
    "EncountersResource",
    "LabResultsResource",
    "DocumentsResource",
    "WebhooksResource",
]

DEFAULT_TIMEOUT = 30  # seconds


class HealthWatchersError(Exception):
    """Base class for all errors raised by this SDK."""


class HealthWatchersAPIError(HealthWatchersError):
    """Raised when the Health Watchers API returns a non-2xx response.

    Attributes:
        status_code: The HTTP status code of the response.
        error: The ``error`` field from the API's JSON error body, if present.
        message: A human-readable message describing the failure.
        response: The raw ``requests.Response`` object, for callers that need
            to inspect headers (e.g. ``Retry-After`` on a 423 locked account).
    """

    def __init__(
        self,
        status_code: int,
        message: str,
        error: Optional[str] = None,
        response: Optional[requests.Response] = None,
    ) -> None:
        super().__init__(f"HTTP {status_code}: {message}")
        self.status_code = status_code
        self.message = message
        self.error = error
        self.response = response


def _raise_for_status(response: requests.Response) -> None:
    if response.ok:
        return
    message = f"Request failed with status {response.status_code}"
    error_code: Optional[str] = None
    try:
        body = response.json()
        if isinstance(body, dict):
            message = body.get("message") or message
            error_code = body.get("error")
    except ValueError:
        # Response body wasn't JSON (e.g. an HTML error page from a proxy).
        pass
    raise HealthWatchersAPIError(
        status_code=response.status_code,
        message=message,
        error=error_code,
        response=response,
    )


def _unwrap(response: requests.Response) -> Dict[str, Any]:
    """Decode a response body, treating HTTP status as the source of truth.

    The API is in the middle of standardising its response envelope, so two
    success shapes are in circulation:

    * ``{"status": "success", "data": {...}}``
    * ``{"success": true, "data": {...}}``

    Both are accepted here. Success/failure is decided by the HTTP status
    code (via :func:`_raise_for_status`) rather than by inspecting the body,
    so a ``{"success": true}`` payload is never mistaken for a failure.

    Returns:
        The decoded JSON body as a ``dict`` (empty for empty responses).
    """
    _raise_for_status(response)
    if not response.content:
        return {}
    body = response.json()
    if isinstance(body, dict):
        return body
    return {"data": body}


def _payload(body: Dict[str, Any]) -> Dict[str, Any]:
    """Extract the ``data`` payload from a decoded envelope, if present."""
    data = body.get("data")
    if isinstance(data, dict):
        return data
    return body


class _BaseResource:
    """Shared plumbing for resource sub-clients."""

    def __init__(self, client: "HealthWatchersClient") -> None:
        self._client = client

    def _request(self, method: str, path: str, **kwargs: Any) -> Dict[str, Any]:
        return self._client._request(method, path, **kwargs)

    def _request_payload(self, method: str, path: str, **kwargs: Any) -> Dict[str, Any]:
        """Like :meth:`_request`, but returns the unwrapped ``data`` payload."""
        return _payload(self._client._request(method, path, **kwargs))


class PatientsResource(_BaseResource):
    """Access to the ``/patients`` endpoints."""

    def create(
        self,
        first_name: str,
        last_name: str,
        date_of_birth: str,
        sex: str,
        contact_number: Optional[str] = None,
        address: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Create a new patient record, scoped to the caller's clinic.

        Args:
            first_name: Patient's first name.
            last_name: Patient's last name.
            date_of_birth: ISO-8601 date string, e.g. ``"1990-01-01"``.
            sex: Patient's sex, e.g. ``"male"`` / ``"female"``.
            contact_number: Optional phone number.
            address: Optional address object.

        Returns:
            The API's ``data`` payload for the newly created patient.
        """
        body: Dict[str, Any] = {
            "firstName": first_name,
            "lastName": last_name,
            "dateOfBirth": date_of_birth,
            "sex": sex,
        }
        if contact_number is not None:
            body["contactNumber"] = contact_number
        if address is not None:
            body["address"] = address
        return self._request_payload("POST", "/patients", json=body)

    def list(
        self,
        page: int = 1,
        limit: int = 20,
        clinic_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """List patients for the caller's clinic (paginated).

        Args:
            page: 1-indexed page number.
            limit: Page size (server caps this at 100).
            clinic_id: Only honored for SUPER_ADMIN callers; everyone else is
                scoped to their own clinic regardless of this value.

        Returns:
            A dict with ``data`` (list of patients) and ``pagination`` keys,
            exactly as the server sends them (``pagination.{total,page,limit,
            totalPages}`` — see ``patients.service.ts``'s ``listPatients``).
            This is a direct passthrough, not re-parsed or re-keyed, so it
            can't drift out of sync with a future change to the server's
            envelope shape; see the module docstring.
        """
        params: Dict[str, Any] = {"page": page, "limit": limit}
        if clinic_id is not None:
            params["clinicId"] = clinic_id
        return self._request("GET", "/patients", params=params)

    def get(self, patient_id: str) -> Dict[str, Any]:
        """Fetch a single patient by ID."""
        return self._request_payload("GET", f"/patients/{patient_id}")


class AppointmentsResource(_BaseResource):
    """Access to the ``/appointments`` endpoints."""

    def create(
        self,
        patient_id: str,
        doctor_id: str,
        scheduled_at: str,
        duration: int = 30,
        type: Optional[str] = None,  # noqa: A002 - matches API field name
        chief_complaint: Optional[str] = None,
        notes: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Schedule a new appointment.

        Args:
            patient_id: The patient's ID.
            doctor_id: The doctor's ID.
            scheduled_at: ISO-8601 datetime string for the appointment start.
            duration: Duration in minutes (defaults to 30).
            type: Appointment type (e.g. ``"consultation"``, ``"follow_up"``).
            chief_complaint: Free-text reason for the visit.
            notes: Any additional notes.

        Returns:
            The API's ``data`` payload for the newly created appointment.
        """
        body: Dict[str, Any] = {
            "patientId": patient_id,
            "doctorId": doctor_id,
            "scheduledAt": scheduled_at,
            "duration": duration,
        }
        if type is not None:
            body["type"] = type
        if chief_complaint is not None:
            body["chiefComplaint"] = chief_complaint
        if notes is not None:
            body["notes"] = notes
        return self._request_payload("POST", "/appointments", json=body)

    def list(
        self,
        doctor_id: Optional[str] = None,
        patient_id: Optional[str] = None,
        status: Optional[str] = None,
        date_from: Optional[str] = None,
        date_to: Optional[str] = None,
        page: int = 1,
        limit: int = 20,
    ) -> Dict[str, Any]:
        """List appointments for the caller's clinic (paginated, filterable).

        Returns the server's response envelope verbatim, including the
        ``pagination`` object (``{total, page, limit, totalPages}``) — a
        direct passthrough, not re-parsed, so it can't drift from the
        server's real shape; see the module docstring.
        """
        params: Dict[str, Any] = {"page": page, "limit": limit}
        if doctor_id is not None:
            params["doctorId"] = doctor_id
        if patient_id is not None:
            params["patientId"] = patient_id
        if status is not None:
            params["status"] = status
        if date_from is not None:
            params["dateFrom"] = date_from
        if date_to is not None:
            params["dateTo"] = date_to
        return self._request("GET", "/appointments", params=params)


class PaymentsResource(_BaseResource):
    """Access to the ``/payments`` endpoints (Stellar-based payments)."""

    def create_intent(
        self,
        amount: str,
        destination: str,
        patient_id: Optional[str] = None,
        asset_code: str = "XLM",
        issuer: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Create a pending payment intent.

        Args:
            amount: Decimal amount as a string, e.g. ``"10.0000000"``.
            destination: The Stellar public key to receive the payment.
            patient_id: Optional patient to associate the payment with.
            asset_code: Stellar asset code (defaults to ``"XLM"``).
            issuer: Asset issuer address, required for non-native assets.
            idempotency_key: Optional key to safely retry intent creation.

        Returns:
            The API's ``data`` payload, including ``intentId``, ``memo``, and
            ``platformPublicKey`` needed to build the Stellar transaction.
        """
        body: Dict[str, Any] = {
            "amount": amount,
            "destination": destination,
            "assetCode": asset_code,
        }
        if patient_id is not None:
            body["patientId"] = patient_id
        if issuer is not None:
            body["issuer"] = issuer
        if idempotency_key is not None:
            body["idempotencyKey"] = idempotency_key
        return self._request_payload("POST", "/payments/intent", json=body)

    def confirm_intent(self, intent_id: str, tx_hash: str) -> Dict[str, Any]:
        """Confirm a payment intent with the on-chain Stellar transaction hash.

        Args:
            intent_id: The ``intentId`` returned by :meth:`create_intent`.
            tx_hash: The Stellar transaction hash to verify against the intent.

        Returns:
            The API's ``data`` payload for the confirmed payment record.
        """
        return self._request_payload(
            "PATCH",
            f"/payments/{intent_id}/confirm",
            json={"txHash": tx_hash},
        )


class EncountersResource(_BaseResource):
    """Access to the ``/encounters`` endpoints."""

    def create(
        self,
        patient_id: str,
        chief_complaint: str,
        symptoms: Optional[List[str]] = None,
        diagnosis: Optional[str] = None,
        icd10_codes: Optional[List[str]] = None,
        treatment_plan: Optional[str] = None,
        vitals: Optional[Dict[str, Any]] = None,
        notes: Optional[str] = None,
        follow_up_date: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Create a clinical encounter."""
        body: Dict[str, Any] = {
            "patientId": patient_id,
            "chiefComplaint": chief_complaint,
        }
        if symptoms is not None:
            body["symptoms"] = symptoms
        if diagnosis is not None:
            body["diagnosis"] = diagnosis
        if icd10_codes is not None:
            body["icd10Codes"] = icd10_codes
        if treatment_plan is not None:
            body["treatmentPlan"] = treatment_plan
        if vitals is not None:
            body["vitals"] = vitals
        if notes is not None:
            body["notes"] = notes
        if follow_up_date is not None:
            body["followUpDate"] = follow_up_date
        return self._request_payload("POST", "/encounters", json=body)

    def list(
        self,
        patient_id: Optional[str] = None,
        doctor_id: Optional[str] = None,
        status: Optional[str] = None,
        page: int = 1,
        limit: int = 20,
    ) -> Dict[str, Any]:
        """List encounters (paginated, filterable)."""
        params: Dict[str, Any] = {"page": page, "limit": limit}
        if patient_id is not None:
            params["patientId"] = patient_id
        if doctor_id is not None:
            params["doctorId"] = doctor_id
        if status is not None:
            params["status"] = status
        return self._request("GET", "/encounters", params=params)

    def get(self, encounter_id: str) -> Dict[str, Any]:
        """Fetch a single encounter by ID."""
        return self._request_payload("GET", f"/encounters/{encounter_id}")

    def list_by_patient(self, patient_id: str) -> Dict[str, Any]:
        """List encounters for a specific patient."""
        return self._request("GET", f"/encounters/patient/{patient_id}")

    def update(self, encounter_id: str, updates: Dict[str, Any]) -> Dict[str, Any]:
        """Partially update an encounter."""
        return self._request_payload("PATCH", f"/encounters/{encounter_id}", json=updates)

    def delete(self, encounter_id: str) -> Dict[str, Any]:
        """Delete an encounter."""
        return self._request("DELETE", f"/encounters/{encounter_id}")


class LabResultsResource(_BaseResource):
    """Access to the ``/lab-results`` endpoints."""

    def create(
        self,
        patient_id: str,
        test_name: str,
        encounter_id: Optional[str] = None,
        test_code: Optional[str] = None,
        category: Optional[str] = None,
        priority: Optional[str] = None,
        notes: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Order or create a lab result record."""
        body: Dict[str, Any] = {
            "patientId": patient_id,
            "testName": test_name,
        }
        if encounter_id is not None:
            body["encounterId"] = encounter_id
        if test_code is not None:
            body["testCode"] = test_code
        if category is not None:
            body["category"] = category
        if priority is not None:
            body["priority"] = priority
        if notes is not None:
            body["notes"] = notes
        return self._request_payload("POST", "/lab-results", json=body)

    def list(
        self,
        patient_id: Optional[str] = None,
        encounter_id: Optional[str] = None,
        status: Optional[str] = None,
        is_critical: Optional[bool] = None,
        page: int = 1,
        limit: int = 20,
    ) -> Dict[str, Any]:
        """List lab results (paginated, filterable)."""
        params: Dict[str, Any] = {"page": page, "limit": limit}
        if patient_id is not None:
            params["patientId"] = patient_id
        if encounter_id is not None:
            params["encounterId"] = encounter_id
        if status is not None:
            params["status"] = status
        if is_critical is not None:
            params["isCritical"] = str(is_critical).lower()
        return self._request("GET", "/lab-results", params=params)

    def list_critical(self) -> Dict[str, Any]:
        """List unacknowledged critical lab results."""
        return self._request("GET", "/lab-results/critical")

    def get(self, lab_result_id: str) -> Dict[str, Any]:
        """Fetch a single lab result by ID."""
        return self._request_payload("GET", f"/lab-results/{lab_result_id}")

    def submit_results(
        self,
        lab_result_id: str,
        results: List[Dict[str, Any]],
        interpretation: Optional[str] = None,
        notes: Optional[str] = None,
        is_critical: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Submit measured values for a lab result."""
        body: Dict[str, Any] = {"results": results}
        if interpretation is not None:
            body["interpretation"] = interpretation
        if notes is not None:
            body["notes"] = notes
        if is_critical is not None:
            body["isCritical"] = is_critical
        return self._request_payload("PUT", f"/lab-results/{lab_result_id}/results", json=body)

    def acknowledge(self, lab_result_id: str, notes: Optional[str] = None) -> Dict[str, Any]:
        """Acknowledge a critical lab result."""
        body = {"notes": notes} if notes is not None else {}
        return self._request_payload("POST", f"/lab-results/{lab_result_id}/acknowledge", json=body)

    def review(self, lab_result_id: str, notes: Optional[str] = None) -> Dict[str, Any]:
        """Mark a lab result as reviewed."""
        body = {"notes": notes} if notes is not None else {}
        return self._request_payload("POST", f"/lab-results/{lab_result_id}/review", json=body)


class DocumentsResource(_BaseResource):
    """Access to the ``/documents`` endpoints."""

    def list(
        self,
        patient_id: Optional[str] = None,
        encounter_id: Optional[str] = None,
        category: Optional[str] = None,
        page: int = 1,
        limit: int = 20,
    ) -> Dict[str, Any]:
        """List stored documents (paginated, filterable)."""
        params: Dict[str, Any] = {"page": page, "limit": limit}
        if patient_id is not None:
            params["patientId"] = patient_id
        if encounter_id is not None:
            params["encounterId"] = encounter_id
        if category is not None:
            params["category"] = category
        return self._request("GET", "/documents", params=params)

    def get(self, document_id: str) -> Dict[str, Any]:
        """Fetch document metadata by ID."""
        return self._request_payload("GET", f"/documents/{document_id}")

    def get_download_info(self, document_id: str) -> Dict[str, Any]:
        """Fetch signed download information for a document."""
        return self._request_payload("GET", f"/documents/{document_id}/download")

    def list_versions(self, document_id: str) -> Dict[str, Any]:
        """List historical versions of a document."""
        return self._request("GET", f"/documents/{document_id}/versions")

    def update(self, document_id: str, updates: Dict[str, Any]) -> Dict[str, Any]:
        """Update document metadata."""
        return self._request_payload("PATCH", f"/documents/{document_id}", json=updates)

    def delete(self, document_id: str) -> Dict[str, Any]:
        """Delete a document."""
        return self._request("DELETE", f"/documents/{document_id}")


class WebhooksResource(_BaseResource):
    """Access to the ``/webhooks`` endpoints."""

    def create(
        self,
        url: str,
        events: List[str],
        description: Optional[str] = None,
        secret: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Register an outbound webhook subscription."""
        body: Dict[str, Any] = {"url": url, "events": events}
        if description is not None:
            body["description"] = description
        if secret is not None:
            body["secret"] = secret
        return self._request_payload("POST", "/webhooks", json=body)

    def list(self) -> Dict[str, Any]:
        """List registered webhooks."""
        return self._request("GET", "/webhooks")

    def list_events(self) -> Dict[str, Any]:
        """List supported webhook event names."""
        return self._request("GET", "/webhooks/events")

    def get(self, webhook_id: str) -> Dict[str, Any]:
        """Fetch a single webhook subscription by ID."""
        return self._request_payload("GET", f"/webhooks/{webhook_id}")

    def update(self, webhook_id: str, updates: Dict[str, Any]) -> Dict[str, Any]:
        """Update a webhook subscription."""
        return self._request_payload("PATCH", f"/webhooks/{webhook_id}", json=updates)

    def delete(self, webhook_id: str) -> Dict[str, Any]:
        """Delete a webhook subscription."""
        return self._request("DELETE", f"/webhooks/{webhook_id}")

    def list_deliveries(
        self,
        webhook_id: str,
        page: int = 1,
        limit: int = 20,
        success: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """List delivery attempts for a webhook."""
        params: Dict[str, Any] = {"page": page, "limit": limit}
        if success is not None:
            params["success"] = str(success).lower()
        return self._request("GET", f"/webhooks/{webhook_id}/deliveries", params=params)


class HealthWatchersClient:
    """Main entry point for the Health Watchers Python SDK.

    Args:
        base_url: The API base URL, including the version prefix, e.g.
            ``"https://api.healthwatchers.com/api/v1"``.
        api_key: An API key for service-to-service auth. Sent as the
            ``X-API-Key`` header on every request. Mutually usable alongside
            (but typically instead of) ``access_token``.
        access_token: A JWT access token, e.g. obtained via :meth:`login` or
            issued out-of-band. Sent as ``Authorization: Bearer <token>``.
        timeout: Default request timeout in seconds.

    Resource accessors:
        - ``client.patients`` -> :class:`PatientsResource`
        - ``client.appointments`` -> :class:`AppointmentsResource`
        - ``client.payments`` -> :class:`PaymentsResource`
    """

    def __init__(
        self,
        base_url: str,
        api_key: Optional[str] = None,
        access_token: Optional[str] = None,
        timeout: int = DEFAULT_TIMEOUT,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._access_token: Optional[str] = access_token
        self._api_key: Optional[str] = api_key
        self.session = requests.Session()
        self._apply_auth_headers()

        self.patients = PatientsResource(self)
        self.appointments = AppointmentsResource(self)
        self.payments = PaymentsResource(self)
        self.encounters = EncountersResource(self)
        self.lab_results = LabResultsResource(self)
        self.documents = DocumentsResource(self)
        self.webhooks = WebhooksResource(self)

    # -- auth -----------------------------------------------------------

    @property
    def access_token(self) -> Optional[str]:
        return self._access_token

    @access_token.setter
    def access_token(self, value: Optional[str]) -> None:
        self._access_token = value
        self._apply_auth_headers()

    @property
    def api_key(self) -> Optional[str]:
        return self._api_key

    @api_key.setter
    def api_key(self, value: Optional[str]) -> None:
        self._api_key = value
        self._apply_auth_headers()

    def _apply_auth_headers(self) -> None:
        self.session.headers.pop("Authorization", None)
        self.session.headers.pop("X-API-Key", None)
        if self._access_token:
            self.session.headers["Authorization"] = f"Bearer {self._access_token}"
        if self._api_key:
            self.session.headers["X-API-Key"] = self._api_key

    def login(self, email: str, password: str) -> Dict[str, Any]:
        """Authenticate with email/password and store the resulting access token.

        On success (no MFA required), the returned dict looks like::

            {"status": "success", "data": {"accessToken": "...", "refreshToken": "..."}}

        and this client's ``access_token`` is updated automatically so
        subsequent requests are authenticated.

        If the account has MFA enabled, the server instead responds with::

            {"status": "mfa_required", "data": {"mfaRequired": True, "tempToken": "..."}}

        In that case no access token is available yet -- the caller must
        complete the MFA challenge out-of-band (e.g. ``POST /auth/mfa/verify``
        with the ``tempToken``) and then set ``client.access_token`` manually
        with the resulting token. This method does not raise in that case;
        callers should check ``response["status"] == "mfa_required"`` (or the
        presence of ``response["data"]["mfaRequired"]``).

        Args:
            email: The user's email address.
            password: The user's password.

        Returns:
            The parsed JSON response body (see above for both shapes).
        """
        response = self._request(
            "POST",
            "/auth/login",
            json={"email": email, "password": password},
        )
        data = response.get("data") or {}
        if response.get("status") == "mfa_required" or data.get("mfaRequired"):
            return response
        # Success is decided by HTTP status (already checked in _request);
        # accept both the {"status": "success"} and {"success": true} envelopes.
        access_token = data.get("accessToken")
        if access_token:
            self.access_token = access_token
        return response

    # -- transport --------------------------------------------------------

    def _request(
        self,
        method: str,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        json: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        response = self.session.request(
            method,
            url,
            params=params,
            json=json,
            timeout=self.timeout,
        )
        return _unwrap(response)
