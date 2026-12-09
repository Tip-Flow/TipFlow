// Does a POS account name look like the staff member it's matched to?
// Forgiving on spelling (SPENSER → Spencer) but catches a different person
// (AINSLEY J → Aine Maher, PARTY → Anna King). Same rules as the Daily
// Report screen's "Check this match" warning.
function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

function nameWords(name: string): string[] {
  return name.toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter((w) => w.length >= 2);
}

export function namesLookAlike(posName: string, staffName: string): boolean {
  const pos = nameWords(posName);
  const staff = nameWords(staffName);
  if (pos.length === 0 || staff.length === 0) return false;
  return pos.some((p) => staff.some((st) => {
    if (p === st) return true;
    if (Math.min(p.length, st.length) >= 3 && (p.startsWith(st) || st.startsWith(p)) && Math.abs(p.length - st.length) <= 1) return true;
    return Math.min(p.length, st.length) >= 5 && editDistance(p, st) <= 2;
  }));
}

// How a POS account name is remembered: upper case, single spaces.
export function normalisePosName(name: string): string {
  return name.toUpperCase().replace(/\s+/g, ' ').trim();
}
