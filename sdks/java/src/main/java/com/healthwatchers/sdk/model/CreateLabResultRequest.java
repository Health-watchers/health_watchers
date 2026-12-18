package com.healthwatchers.sdk.model;

/** Request body for {@code POST /lab-results}. */
public class CreateLabResultRequest {
  public String patientId;
  public String encounterId;
  public String testName;
  public String testCode;
  public String category;
  public String priority;
  public String notes;

  public CreateLabResultRequest() {}

  public CreateLabResultRequest(String patientId, String testName) {
    this.patientId = patientId;
    this.testName = testName;
  }
}
