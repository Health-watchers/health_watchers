package com.healthwatchers.sdk.model;

import java.util.List;
import java.util.Map;

/** Laboratory order / result record returned by {@code /lab-results}. */
public class LabResult {
  public String id;
  public String patientId;
  public String encounterId;
  public String clinicId;
  public String orderedBy;
  public String testName;
  public String testCode;
  public String category;
  public String priority;
  public String status;
  public Boolean isCritical;
  public List<Map<String, Object>> results;
  public String interpretation;
  public String notes;
  public String acknowledgedAt;
  public String reviewedAt;
  public String createdAt;
  public String updatedAt;

  @Override
  public String toString() {
    return "LabResult{id=" + id + ", testName=" + testName + ", status=" + status + "}";
  }
}
