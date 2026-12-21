"""Unit tests for extended Health Watchers Python SDK resources (#1838)."""

from __future__ import annotations

import unittest
from unittest.mock import MagicMock

from health_watchers import HealthWatchersClient


def _mock_response(payload: dict, status_code: int = 200) -> MagicMock:
    resp = MagicMock()
    resp.ok = 200 <= status_code < 300
    resp.status_code = status_code
    resp.content = b"{}"
    resp.json.return_value = payload
    return resp


class ExtendedResourcesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.client = HealthWatchersClient(
            base_url="https://api.healthwatchers.com/api/v1",
            api_key="hw_test_key",
        )
        self.client.session.request = MagicMock()

    def test_encounters_crud(self) -> None:
        self.client.session.request.return_value = _mock_response(
            {"status": "success", "data": {"id": "enc-1", "chiefComplaint": "Fever"}}
        )
        created = self.client.encounters.create(patient_id="pat-1", chief_complaint="Fever")
        self.assertEqual(created["id"], "enc-1")
        self.client.session.request.assert_called_with(
            "POST",
            "https://api.healthwatchers.com/api/v1/encounters",
            params=None,
            json={"patientId": "pat-1", "chiefComplaint": "Fever"},
            timeout=30,
        )

        fetched = self.client.encounters.get("enc-1")
        self.assertEqual(fetched["chiefComplaint"], "Fever")

        self.client.encounters.update("enc-1", {"diagnosis": "Viral syndrome"})
        self.client.encounters.delete("enc-1")

    def test_lab_results_workflow(self) -> None:
        self.client.session.request.return_value = _mock_response(
            {"status": "success", "data": {"id": "lab-1", "status": "completed"}}
        )
        lab = self.client.lab_results.create(patient_id="pat-1", test_name="BMP")
        self.assertEqual(lab["id"], "lab-1")

        self.client.lab_results.submit_results(
            "lab-1",
            results=[{"name": "Potassium", "value": 6.4, "unit": "mEq/L", "flag": "critical"}],
            is_critical=True,
        )
        self.client.lab_results.acknowledge("lab-1", notes="Escalated")
        self.client.lab_results.review("lab-1")
        self.client.lab_results.list_critical()

    def test_documents_workflow(self) -> None:
        self.client.session.request.return_value = _mock_response(
            {"status": "success", "data": {"id": "doc-1", "url": "https://cdn.example/doc-1"}}
        )
        self.client.documents.list(patient_id="pat-1", category="lab")
        doc = self.client.documents.get("doc-1")
        self.assertEqual(doc["id"], "doc-1")
        download = self.client.documents.get_download_info("doc-1")
        self.assertEqual(download["url"], "https://cdn.example/doc-1")
        self.client.documents.list_versions("doc-1")
        self.client.documents.update("doc-1", {"title": "Renamed"})
        self.client.documents.delete("doc-1")

    def test_webhooks_workflow(self) -> None:
        self.client.session.request.return_value = _mock_response(
            {"status": "success", "data": {"id": "wh-1", "url": "https://hook.example"}}
        )
        hook = self.client.webhooks.create(
            url="https://hook.example",
            events=["encounter.created", "lab_result.critical"],
        )
        self.assertEqual(hook["id"], "wh-1")
        self.client.webhooks.list()
        self.client.webhooks.list_events()
        self.client.webhooks.update("wh-1", {"isActive": False})
        self.client.webhooks.list_deliveries("wh-1", success=False)
        self.client.webhooks.delete("wh-1")


if __name__ == "__main__":
    unittest.main()
