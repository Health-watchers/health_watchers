package com.healthwatchers.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import org.junit.jupiter.api.Test;

/** Runs the shared cross-SDK vectors in sdks/webhook-vectors/vectors.json. */
class WebhookVerifierVectorsTest {

  private static JsonArray loadVectors() throws IOException {
    Path file = Paths.get("..", "webhook-vectors", "vectors.json");
    String json = new String(Files.readAllBytes(file), StandardCharsets.UTF_8);
    return JsonParser.parseString(json).getAsJsonObject().getAsJsonArray("vectors");
  }

  @Test
  void sharedVectors() throws IOException {
    JsonArray vectors = loadVectors();
    assertTrue(vectors.size() > 0);
    for (JsonElement element : vectors) {
      JsonObject v = element.getAsJsonObject();
      boolean actual =
          WebhookVerifier.verifySignature(
              v.get("secret").getAsString(),
              v.get("payload").getAsString(),
              v.get("signature").getAsString());
      assertEquals(
          v.get("valid").getAsBoolean(),
          actual,
          v.get("id").getAsString() + ": " + v.get("description").getAsString());
    }
  }

  @Test
  void nullInputIsInvalidNotAnError() {
    assertFalse(WebhookVerifier.verifySignature(null, "body", "sig"));
    assertFalse(WebhookVerifier.verifySignature("secret", null, "sig"));
    assertFalse(WebhookVerifier.verifySignature("secret", "body", null));
  }
}
