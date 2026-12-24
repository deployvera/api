// STUB: abuse-detection logic is not part of the source-available release. It detects nothing and allows everything.
export const CLASSIFICATION = Object.freeze({ MALICIOUS: "MALICIOUS_SUSPECTED", COMPROMISE: "COMPROMISE_SUSPECTED", UNDETERMINED: "UNDETERMINED" });
export const CLASSIFICATIONS = new Set(Object.values(CLASSIFICATION));
export const evaluateRuntimeSnapshot = () => ({ finding: null, matches: [] });
export const classifyIncident = () => CLASSIFICATION.UNDETERMINED;
export const containmentPlan = () => ({ quarantineProject: false, suspendAccount: false, blockDeploy: false, notifyOwner: false });
