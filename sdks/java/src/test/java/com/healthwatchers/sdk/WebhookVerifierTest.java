package com.healthwatchers.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import com.google.gson.Gson;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;

class WebhookVerifierTest {

  private static final Gson GSON = new Gson();

  static final class VectorFile {
    int schemaVersion;
    String scheme;
    long defaultToleranceSeconds;
    List<Vector> vectors;
  }

  static final class Vector {
    String name;
    String description;
    String scheme;
    String secret;
    String payload;
    String header;
    long now;
    long toleranceSeconds;
    boolean expectedValid;
    String expectedReason;

    @Override
    public String toString() {
      return name;
    }
  }

  private static List<Vector> loadVectors() throws IOException {
    Path path = Paths.get("..", "test-vectors", "webhooks.json").toAbsolutePath().normalize();
    String json = Files.readString(path, StandardCharsets.UTF_8);
    VectorFile file = GSON.fromJson(json, VectorFile.class);
    return file.vectors;
  }

  static Stream<Vector> v1Vectors() throws IOException {
    return loadVectors().stream().filter(v -> "v1".equals(v.scheme));
  }

  static Stream<Vector> legacyVectors() throws IOException {
    return loadVectors().stream().filter(v -> "legacy".equals(v.scheme));
  }

  @ParameterizedTest(name = "{0}")
  @MethodSource("v1Vectors")
  void verifyV1SharedVectors(Vector vector) {
    assertEquals(
        vector.expectedValid,
        WebhookVerifier.verifySignatureV1(
            vector.secret,
            vector.payload,
            vector.header,
            vector.toleranceSeconds,
            vector.now),
        vector.description);
    assertEquals(
        vector.expectedValid,
        WebhookVerifier.verifySignature(
            vector.secret,
            vector.payload,
            vector.header,
            vector.toleranceSeconds,
            vector.now),
        vector.description);
  }

  @ParameterizedTest(name = "{0}")
  @MethodSource("legacyVectors")
  void verifyLegacySharedVectors(Vector vector) {
    assertEquals(
        vector.expectedValid,
        WebhookVerifier.verifyLegacySignature(vector.secret, vector.payload, vector.header),
        vector.description);
    assertEquals(
        vector.expectedValid,
        WebhookVerifier.verifySignature(vector.secret, vector.payload, vector.header),
        vector.description);
  }

  @Test
  void rejectsNullInputsSafely() {
    assertFalse(WebhookVerifier.verifySignatureV1(null, "{}", "t=1,v1=abc"));
    assertFalse(WebhookVerifier.verifySignatureV1("secret", null, "t=1,v1=abc"));
    assertFalse(WebhookVerifier.verifySignatureV1("secret", "{}", null));
    assertFalse(WebhookVerifier.verifyLegacySignature(null, "{}", "abc"));
  }
}
