// The gate editor's form (SPEC §5 `gates`, §7). It works without JS: every button posts the
// whole list with an `op`, and the server applies the op, validates and saves.
import {
  GATE_SCHEMAS,
  type Gate,
  type GateKind,
  GATES_MAX,
  type Socials,
} from "~/server/db/schema";

const isGateKind = (kind: string): kind is GateKind => Object.hasOwn(GATE_SCHEMAS, kind);
export const GATE_KINDS = Object.keys(GATE_SCHEMAS).filter(isGateKind);

export const GATE_LABELS: Record<GateKind, string> = {
  "follow:x": "Follow on X",
  "follow:instagram": "Follow on Instagram",
  "follow:tiktok": "Follow on TikTok",
  "follow:youtube": "Subscribe on YouTube",
  "like:x": "Like a post on X",
  "like:instagram": "Like a post on Instagram",
  "like:tiktok": "Like a post on TikTok",
  "like:youtube": "Like a video on YouTube",
  email: "Enter an email address",
};

// A gate as the editor holds it: its kind and the text of its one field (empty for email).
export type GateDraft = { kind: GateKind; value: string };
// Keyed by step index ("0", "1", ...); `form` is for the whole panel.
export type GateErrors = Partial<Record<string, string>>;

type Field = "handle" | "channelId" | "url";
export const fieldOf = (kind: GateKind): Field | null => {
  if (kind === "email") return null;
  if (kind === "follow:youtube") return "channelId";
  return kind.startsWith("like:") ? "url" : "handle";
};

export const isHonorGate = (kind: GateKind) => kind !== "email";

export function draftOf(gate: Gate): GateDraft {
  if (gate.type === "email") return { kind: "email", value: "" };
  const kind = `${gate.type}:${gate.platform}` as GateKind;
  return {
    kind,
    value: "handle" in gate ? gate.handle : "url" in gate ? gate.url : gate.channelId,
  };
}

// A new step's starting value: a follow on X, Instagram or TikTok gets the workspace's own
// handle. YouTube follows need a channel ID, which settings do not hold.
const PREFILL: Partial<Record<GateKind, keyof Socials>> = {
  "follow:x": "x",
  "follow:instagram": "instagram",
  "follow:tiktok": "tiktok",
};
const prefill = (kind: GateKind, socials: Socials) => {
  const platform = PREFILL[kind];
  return (platform && socials[platform]) ?? "";
};

const TOO_MANY = `A resource can have at most ${GATES_MAX} gates.`;

export type GateEdit = {
  status: 200 | 400;
  drafts: GateDraft[];
  errors: GateErrors;
  // Set when the list is valid and should be saved.
  gates?: Gate[];
  notice?: string;
};

function validate(drafts: GateDraft[]) {
  const errors: GateErrors = {};
  const gates: Gate[] = [];
  drafts.forEach(({ kind, value }, i) => {
    const [type, platform] = kind.split(":");
    const field = fieldOf(kind);
    const parsed = GATE_SCHEMAS[kind].safeParse(
      field ? { type, platform, [field]: value } : { type },
    );
    if (parsed.success) gates.push(parsed.data);
    else errors[i] = parsed.error.issues[0].message;
  });
  return { errors, gates };
}

export function editGates(form: FormData, socials: Socials): GateEdit {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const fail = (drafts: GateDraft[], errors: GateErrors): GateEdit => ({
    status: 400,
    drafts,
    errors,
  });

  // One more than allowed is read, so an oversize list is refused rather than cut.
  const count = Math.min(Number.parseInt(text("gate-count"), 10) || 0, GATES_MAX + 1);
  const drafts: GateDraft[] = [];
  for (let i = 0; i < count; i++) {
    const kind = text(`gate.${i}.kind`);
    if (!isGateKind(kind)) return fail(drafts, { form: "Unknown gate." });
    let value = fieldOf(kind) ? text(`gate.${i}.value`) : "";
    if (fieldOf(kind) === "handle") value = value.replace(/^@/, "");
    drafts.push({ kind, value });
  }
  if (drafts.length > GATES_MAX) return fail(drafts.slice(0, GATES_MAX), { form: TOO_MANY });

  const [op, at] = text("op").split(":");
  const i = Number(at);
  // Buttons only post existing steps' indexes; anything else is a crafted post.
  const valid = at !== "" && Number.isInteger(i) && i >= 0 && i < drafts.length;
  if (op === "add") {
    const kind = text("new-kind");
    if (!isGateKind(kind)) return fail(drafts, { form: "Choose a gate to add." });
    if (drafts.length >= GATES_MAX) return fail(drafts, { form: TOO_MANY });
    drafts.push({ kind, value: prefill(kind, socials) });
  } else if (op === "remove" && valid) {
    drafts.splice(i, 1);
  } else if (valid && ((op === "up" && i > 0) || (op === "down" && i + 1 < drafts.length))) {
    const j = op === "up" ? i - 1 : i + 1;
    [drafts[i], drafts[j]] = [drafts[j], drafts[i]];
  } else if (op !== "save") {
    return fail(drafts, { form: "Unknown action." });
  }

  const { errors, gates } = validate(drafts);
  if (Object.keys(errors).length === 0) return { status: 200, drafts, errors, gates };
  // A step just added starts empty: it asks to be filled in rather than showing an error.
  const added = drafts.length - 1;
  if (op === "add" && errors[added]) {
    delete errors[added];
    const notice = `Fill in step ${added + 1}, then save the gates.`;
    return { status: Object.keys(errors).length ? 400 : 200, drafts, errors, notice };
  }
  return fail(drafts, errors);
}
