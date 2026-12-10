/** Explicit exhaustion is different from transient request throttling or connection errors. */
export function quotaExhausted(result: { ok?: boolean; error?: string; summary?: string }): boolean {
  if (result.ok) return false;
  return /(?:you(?:'|’)?ve |you have )?hit your (?:usage )?limit|(?:you(?:'|’)?ve |you have )?reached your (?:usage )?limit|out of (?:usage|credits)|(?:usage|subscription|weekly|daily) limit (?:has been )?(?:reached|exceeded)|usage[_ ]limit[_ ]reached|insufficient[_ ]quota|quota (?:exhausted|exceeded)|credit balance.{0,30}(?:too low|exhausted)|insufficient (?:credits|balance)|no (?:usage|credits) remaining/i.test(`${result.error ?? ''}\n${result.summary ?? ''}`);
}
