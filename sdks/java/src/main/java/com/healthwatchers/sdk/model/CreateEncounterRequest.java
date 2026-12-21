package com.healthwatchers.sdk.model;

import java.util.List;
import java.util.Map;

/** Request body for {@code POST /encounters}. */
public class CreateEncounterRequest {
  public String patientId;
  public String chiefComplaint;
  public List<String> symptoms;
  public String diagnosis;
  public List<String> icd10Codes;
  public String treatmentPlan;
  public Map<String, Object> vitals;
  public String notes;
  public String followUpDate;

  public CreateEncounterRequest() {}

  public CreateEncounterRequest(String patientId, String chiefComplaint) {
    this.patientId = patientId;
    this.chiefComplaint = chiefComplaint;
  }
}
