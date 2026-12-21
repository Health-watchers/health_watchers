package com.healthwatchers.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.lang.reflect.Field;
import java.time.Duration;
import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.Request;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Covers issue #2088: a stalled call did not consistently honor the configured timeouts.
 *
 * <p>OkHttp's {@code readTimeout} only bounds the gap between individual socket reads — a
 * server that keeps the connection open and trickles a few bytes periodically never trips it,
 * since every read resets the clock. This matters for {@code executePaged()} (used by every
 * {@code list(...)} method) just as much as for any larger response body, since both read the
 * body in one pass via {@code response.body().string()}. The fix adds {@code callTimeout},
 * which bounds the entire call (connect + write + read combined) regardless of how the server
 * paces its bytes.
 */
class HealthWatchersClientTimeoutTest {

  private MockWebServer server;

  @BeforeEach
  void setUp() throws IOException {
    server = new MockWebServer();
    server.start();
  }

  @AfterEach
  void tearDown() throws IOException {
    server.shutdown();
  }

  /**
   * Confirms the real client wiring, not just OkHttp's own (already-trusted) timeout mechanics:
   * every request issued through {@code execute()}/{@code executePaged()} — including every
   * {@code list(...)} call — goes through the single shared {@code httpClient} configured in
   * {@code HealthWatchersClient.defaultHttpClient()}, which must carry all four timeouts.
   */
  @Test
  void defaultClientConfiguresConnectReadWriteAndCallTimeouts() throws Exception {
    HealthWatchersClient client = new HealthWatchersClient(server.url("/api/v1").toString());
    OkHttpClient httpClient = extractHttpClient(client);

    assertEquals(10_000, httpClient.connectTimeoutMillis(), "connectTimeout");
    assertEquals(30_000, httpClient.readTimeoutMillis(), "readTimeout");
    assertEquals(30_000, httpClient.writeTimeoutMillis(), "writeTimeout");
    assertEquals(60_000, httpClient.callTimeoutMillis(), "callTimeout");
  }

  /**
   * Demonstrates the exact gap {@code callTimeout} closes: a response that never stops
   * sending bytes (so no single read-to-read gap exceeds {@code readTimeout}) is still cut off
   * once the call's total duration exceeds {@code callTimeout}. Uses a short-timeout client
   * built the same way {@code defaultHttpClient()} builds the real one, so the 60s production
   * value doesn't make this test slow.
   */
  @Test
  void callTimeoutCutsOffAResponseThatKeepsTricklingBytesForever() {
    server.enqueue(
        new MockResponse()
            .setBody("{\"status\":\"success\",\"data\":[]}")
            // Send the body a few bytes at a time, pausing between chunks — each individual
            // read still completes well inside readTimeout, so only an aggregate call timeout
            // can ever cut this off.
            .throttleBody(4, 150, java.util.concurrent.TimeUnit.MILLISECONDS));

    OkHttpClient shortTimeoutClient =
        new OkHttpClient.Builder()
            .connectTimeout(Duration.ofSeconds(5))
            .readTimeout(Duration.ofSeconds(5))
            .writeTimeout(Duration.ofSeconds(5))
            .callTimeout(Duration.ofMillis(300))
            .build();

    Request request = new Request.Builder().url(server.url("/api/v1/patients")).get().build();

    IOException thrown =
        assertThrows(
            IOException.class, () -> shortTimeoutClient.newCall(request).execute().close());
    assertTrue(
        thrown instanceof java.net.SocketTimeoutException
            || thrown.getMessage() != null && thrown.getMessage().toLowerCase().contains("timeout"),
        "expected a timeout failure, got: " + thrown);
  }

  private static OkHttpClient extractHttpClient(HealthWatchersClient client) throws Exception {
    Field field = HealthWatchersClient.class.getDeclaredField("httpClient");
    field.setAccessible(true);
    return (OkHttpClient) field.get(client);
  }
}
