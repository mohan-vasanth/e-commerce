// Reads what the "Verify you are human" widget itself says, so the dashboard can show an accurate status.
// This only INTERPRETS text that was read from the page. Nothing here clicks, solves or bypasses the check.
//   waiting   the checkbox is showing and nobody has ticked it yet
//   verifying Cloudflare is working on it
//   verified  the widget reports success
//   failed    the widget reports that verification failed / was rejected
//   unknown   the widget is present but its text could not be read or recognised
export function classifyWidgetText(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!t) return 'unknown';
  if (/success|verified|you are human\s*!/.test(t)) return 'verified';
  if (/fail|error|unable to verify|could not verify|try again|expired|timed out|rejected|blocked/.test(t)) return 'failed';
  if (/verifying|just a moment|please wait|processing|checking/.test(t)) return 'verifying';
  if (/verify you are human|i am human|i'm human|confirm you are human/.test(t)) return 'waiting';
  return 'unknown';
}

export const HV_LABEL = {
  waiting: 'Waiting for the authorized tester to tick "Verify you are human"',
  verifying: 'Cloudflare is verifying',
  verified: 'Cloudflare reports the verification succeeded',
  failed: 'Cloudflare reports the verification failed',
  unknown: 'Verification check is showing (Cloudflare keeps its inner status private, so only the Place order button shows whether it was completed)',
  none: 'No human-verification check shown',
};
