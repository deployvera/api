// STUB: abuse-detection logic is not part of the source-available release. It detects nothing and allows everything.
export const LEVELS = Object.freeze({ BLOCK: "block", QUARANTINE: "quarantine", WARN: "warn" });
export const TRUSTED_INSTALL_HOSTS = [];
export const RULES = [];
export const dockerDownloadLines = () => [];
export const evaluateAbuseRules = () => ({ finding: null, matches: [] });
