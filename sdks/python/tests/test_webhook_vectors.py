"""Runs the shared cross-SDK webhook vectors (sdks/webhook-vectors/vectors.json)."""

import json
import pathlib
import unittest

from health_watchers.webhooks import compute_webhook_signature, verify_webhook_signature

VECTORS_PATH = pathlib.Path(__file__).resolve().parents[2] / "webhook-vectors" / "vectors.json"
VECTORS = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))["vectors"]


class WebhookVectorTests(unittest.TestCase):
    def test_vectors_are_loaded(self):
        self.assertTrue(any(v["valid"] for v in VECTORS))
        self.assertTrue(any(not v["valid"] for v in VECTORS))

    def test_shared_vectors(self):
        for vector in VECTORS:
            with self.subTest(vector=vector["id"]):
                self.assertIs(
                    verify_webhook_signature(
                        vector["secret"], vector["payload"], vector["signature"]
                    ),
                    vector["valid"],
                    vector["description"],
                )

    def test_compute_matches_every_valid_vector(self):
        for vector in VECTORS:
            if vector["valid"]:
                with self.subTest(vector=vector["id"]):
                    self.assertEqual(
                        compute_webhook_signature(vector["secret"], vector["payload"]),
                        vector["signature"],
                    )

    def test_non_string_input_is_invalid_not_an_error(self):
        self.assertFalse(verify_webhook_signature("secret", "body", None))
        self.assertFalse(verify_webhook_signature(None, "body", "sig"))
        self.assertFalse(verify_webhook_signature("secret", None, "sig"))


if __name__ == "__main__":
    unittest.main()
