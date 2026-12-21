package com.healthwatchers.sdk;

import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Verifies the {@code X-Webhook-Signature-256} (v1, timestamped) and legacy
 * {@code X-Webhook-Signature} headers that Health Watchers attaches to every webhook delivery.
 *
 * <p>Current v1 scheme ({@code X-Webhook-Signature-256}):
 *
 * <pre>{@code
 * signed_payload = "<t>." + rawBody
 * signature      = hex(HMAC-SHA256(secret, signed_payload))
 * header         = "t=<t>,v1=<signature>"
 * }</pre>
 *
 * <p>The comparison is performed in constant time via {@link MessageDigest#isEqual(byte[], byte[])}
 * and enforces a replay-protection freshness window (default {@link #DEFAULT_TOLERANCE_SECONDS}).
 */
public final class WebhookVerifier {

  /** Default replay-protection freshness window in seconds (5 minutes). */
  public static final long DEFAULT_TOLERANCE_SECONDS = 300L;

  private static final String HMAC_ALGORITHM = "HmacSHA256";
  private static final Pattern HEX_64_PATTERN = Pattern.compile("^[0-9a-f]{64}$");
  private static final Pattern DIGITS_PATTERN = Pattern.compile("^\\d+$");

  private WebhookVerifier() {}

  /**
   * Verifies a timestamped {@code X-Webhook-Signature-256} header ({@code t=<unix>,v1=<hex>})
   * using the default 300-second replay window and the current system clock.
   *
   * @param secret the webhook's signing secret, as issued when the webhook was registered
   * @param payload the exact raw request body string received on the wire
   * @param header the value of the incoming {@code X-Webhook-Signature-256} header
   * @return true if the header is well-formed, fresh, and matches the expected HMAC-SHA256
   */
  public static boolean verifySignatureV1(String secret, String payload, String header) {
    return verifySignatureV1(
        secret, payload, header, DEFAULT_TOLERANCE_SECONDS, Instant.now().getEpochSecond());
  }

  /**
   * Verifies a timestamped {@code X-Webhook-Signature-256} header ({@code t=<unix>,v1=<hex>})
   * with an explicit tolerance window and reference timestamp.
   *
   * @param secret the webhook's signing secret
   * @param payload the exact raw request body string received on the wire
   * @param header the value of the incoming {@code X-Webhook-Signature-256} header
   * @param toleranceSeconds maximum allowed age / clock skew in seconds
   * @param nowEpochSeconds reference Unix epoch timestamp in seconds
   * @return true if the header is well-formed, within tolerance, and matches the expected HMAC
   */
  public static boolean verifySignatureV1(
      String secret,
      String payload,
      String header,
      long toleranceSeconds,
      long nowEpochSeconds) {
    if (secret == null
        || secret.isEmpty()
        || payload == null
        || payload.isEmpty()
        || header == null
        || header.isEmpty()) {
      return false;
    }

    Map<String, String> parts = parseHeaderParts(header);
    String timestampStr = parts.get("t");
    String v1 = parts.get("v1");
    if (timestampStr == null
        || v1 == null
        || !DIGITS_PATTERN.matcher(timestampStr).matches()) {
      return false;
    }

    final long timestamp;
    try {
      timestamp = Long.parseLong(timestampStr);
    } catch (NumberFormatException e) {
      return false;
    }

    if (Math.abs(nowEpochSeconds - timestamp) > toleranceSeconds) {
      return false;
    }

    if (!HEX_64_PATTERN.matcher(v1).matches()) {
      return false;
    }

    String expectedHex = computeHexHmacSha256(secret, timestampStr + "." + payload);
    return MessageDigest.isEqual(
        expectedHex.getBytes(StandardCharsets.UTF_8),
        v1.getBytes(StandardCharsets.UTF_8));
  }

  /**
   * Verifies a legacy bare-hex {@code X-Webhook-Signature} header (no timestamp / replay check).
   * Prefer {@link #verifySignatureV1(String, String, String)} for all new integrations.
   */
  public static boolean verifyLegacySignature(String secret, String payload, String signature) {
    if (secret == null
        || secret.isEmpty()
        || payload == null
        || payload.isEmpty()
        || signature == null
        || signature.isEmpty()) {
      return false;
    }
    if (!HEX_64_PATTERN.matcher(signature).matches()) {
      return false;
    }
    String expectedHex = computeHexHmacSha256(secret, payload);
    // Constant-time comparison of the two hex digests, guarding against timing attacks.
    return MessageDigest.isEqual(
        expectedHex.getBytes(StandardCharsets.UTF_8),
        signature.getBytes(StandardCharsets.UTF_8));
  }

  /**
   * Verifies either a v1 timestamped {@code X-Webhook-Signature-256} header or a legacy bare-hex
   * {@code X-Webhook-Signature} header using the default 300-second replay window.
   *
   * @param secret the webhook's secret, as issued when the webhook was registered
   * @param payload the exact raw request body bytes (as a String) received on the wire —
   *     do not re-serialize a parsed/re-encoded copy, or the signature will not match
   * @param signature the value of the incoming {@code X-Webhook-Signature-256} or
   *     {@code X-Webhook-Signature} header
   * @return true if {@code signature} is valid under {@code secret}
   */
  public static boolean verifySignature(String secret, String payload, String signature) {
    return verifySignature(
        secret, payload, signature, DEFAULT_TOLERANCE_SECONDS, Instant.now().getEpochSecond());
  }

  /**
   * Verifies either a v1 timestamped header or a legacy bare-hex signature with an explicit
   * tolerance window and reference timestamp.
   */
  public static boolean verifySignature(
      String secret,
      String payload,
      String signature,
      long toleranceSeconds,
      long nowEpochSeconds) {
    if (secret == null
        || secret.isEmpty()
        || payload == null
        || payload.isEmpty()
        || signature == null
        || signature.isEmpty()) {
      return false;
    }
    if (signature.indexOf('=') >= 0 || signature.indexOf(',') >= 0) {
      return verifySignatureV1(secret, payload, signature, toleranceSeconds, nowEpochSeconds);
    }
    return verifyLegacySignature(secret, payload, signature);
  }

  private static Map<String, String> parseHeaderParts(String header) {
    Map<String, String> parts = new HashMap<>();
    for (String segment : header.split(",")) {
      String trimmed = segment.trim();
      int eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) {
        continue;
      }
      String key = trimmed.substring(0, eqIdx).trim();
      String value = trimmed.substring(eqIdx + 1).trim();
      if (!key.isEmpty()) {
        parts.put(key, value);
      }
    }
    return parts;
  }

  private static String computeHexHmacSha256(String secret, String payload) {
    try {
      Mac mac = Mac.getInstance(HMAC_ALGORITHM);
      mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), HMAC_ALGORITHM));
      byte[] rawHmac = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
      return toHex(rawHmac);
    } catch (NoSuchAlgorithmException | InvalidKeyException e) {
      // HmacSHA256 is a standard JDK algorithm and the key is never empty by construction
      // upstream, so this should be unreachable in practice.
      throw new IllegalStateException("Unable to compute HMAC-SHA256 signature", e);
    }
  }

  private static String toHex(byte[] bytes) {
    StringBuilder hex = new StringBuilder(bytes.length * 2);
    for (byte b : bytes) {
      hex.append(Character.forDigit((b >> 4) & 0xF, 16));
      hex.append(Character.forDigit(b & 0xF, 16));
    }
    return hex.toString();
  }
}
