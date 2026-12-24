// STUB: abuse-detection logic is not part of the source-available release. It detects nothing and allows everything.
export const THRESHOLDS = Object.freeze({
  cardFailuresPer10Min: Infinity, distinctCardsPerHour: Infinity, cardBlockSeconds: 0, signupsPerIp24h: Infinity,
  signupsPerSubnet24h: Infinity, patternedSignups24h: Infinity, outboundDistinctTargetsPerIp10Min: Infinity, outboundPerTargetPerHour: Infinity,
});
export const cardTestingVerdict = () => ({ block: false, reasons: [], blockSeconds: 0 });
export const recordPaymentFailure = async () => cardTestingVerdict();
export const paymentAttemptGuard = () => (_req, _res, next) => next();
export const canonicalLocal = (email) => String(email || "").toLowerCase().split("@")[0];
export const subnetOf = (ip) => String(ip || "");
export const signupAbuseVerdict = () => ({ reasons: [], restrictFreePlan: false, level: null });
export const recordSignup = async () => signupAbuseVerdict();
export const outboundVerdict = () => ({ block: false, reasons: [] });
export const recordOutbound = async () => outboundVerdict();
export const shouldBlockOutbound = async () => false;
