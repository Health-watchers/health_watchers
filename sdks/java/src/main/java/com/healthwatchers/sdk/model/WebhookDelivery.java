package com.healthwatchers.sdk.model;

/** Webhook delivery attempt returned by {@code GET /webhooks/:id/deliveries}. */
public class WebhookDelivery {
  public String id;
  public String webhookId;
  public String event;
  public Integer statusCode;
  public Boolean success;
  public Integer attemptCount;
  public Integer responseTimeMs;
  public String error;
  public String createdAt;

  @Override
  public String toString() {
    return "WebhookDelivery{id=" + id + ", event=" + event + ", success=" + success + "}";
  }
}
