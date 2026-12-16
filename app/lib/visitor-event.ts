// The two events only the visitor's browser sees (SPEC §8a), sent to our own `/api/e`. `step` is the
// gate step's place in the modal, from 0.
export type VisitorEvent =
  | { event: "prompt_copy"; slug: string }
  | { event: "gate_step_click"; slug: string; step: number };

// Fire and forget: it outlives the page, and a failure changes nothing for the visitor. `query` is
// the page's carried `?s=` and `p`.
export function sendVisitorEvent(event: VisitorEvent, query: string) {
  const url = `/api/e${query}`;
  const body = JSON.stringify(event);
  try {
    if (navigator.sendBeacon(url, body)) return;
  } catch {
    // No sendBeacon here: fetch below.
  }
  fetch(url, { method: "POST", body, keepalive: true }).catch(() => {});
}
