export const sameCommit = (a, b) => /^[a-f\d]{7,40}$/i.test(a || "") && /^[a-f\d]{7,40}$/i.test(b || "") && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));

// Bounded ancestry evidence; differing SHAs alone cannot prove ahead/behind.
export function commitRelation(latest, deployed, branchHistory = [], liveHistory = []) {
  if (sameCommit(latest, deployed)) return "current";
  if (!/^[a-f\d]{7,40}$/i.test(latest || "") || !/^[a-f\d]{7,40}$/i.test(deployed || "")) return "unknown";
  if (branchHistory.some(commit => sameCommit(commit.sha, deployed))) return "behind";
  if (liveHistory.some(commit => sameCommit(commit.sha, latest))) return "ahead";
  return "different";
}
