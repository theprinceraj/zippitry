// Only an active workspace can change anything; a suspended or deleted one is read-only
// (SPEC §4). `what` names what cannot change, e.g. "its settings".
export function readOnlyMessage(status: string, what: string): string | null {
  if (status === "active") return null;
  return `This workspace is ${status === "deleted" ? "deleted" : "suspended"}, so ${what} cannot be changed.`;
}
