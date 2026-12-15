import { Form } from "react-router";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Pill } from "~/components/ui/pill";
import { GATES_MAX } from "~/server/db/schema";

import {
  fieldOf,
  GATE_KINDS,
  GATE_LABELS,
  type GateDraft,
  type GateErrors,
  isHonorGate,
} from "./edit";

const FIELDS = {
  handle: { label: "Handle", hint: "Without the @." },
  channelId: {
    label: "Channel ID",
    hint: "Starts with UC. Find it at youtube.com/account_advanced.",
  },
  url: { label: "Post link", hint: "The https:// link of the post to like." },
};

export type GatesPanelProps = { drafts: GateDraft[]; errors: GateErrors; notice?: string };

// The resource's gates as numbered steps (SPEC §7). Inputs are uncontrolled, so the form is
// keyed by the list: after a save or a move, every field shows the server's value.
export function GatesPanel({ drafts, errors, notice }: GatesPanelProps) {
  const full = drafts.length >= GATES_MAX;
  return (
    <section aria-labelledby="gates-heading" className="grid grid-cols-1 gap-3">
      <h2 id="gates-heading" className="text-lg font-semibold">
        Gates
      </h2>
      <p className="text-sm text-muted">
        Visitors complete every step, in order, to unlock this resource. Follow and like steps are
        honor gates: they open the post or profile and trust the visitor to press Done. Nobody
        checks that the visitor followed or liked.
      </p>
      {errors.form && <p className="text-sm text-danger">{errors.form}</p>}
      {notice && (
        <p role="status" className="text-sm text-muted">
          {notice}
        </p>
      )}
      <Form method="post" key={JSON.stringify(drafts)} className="grid grid-cols-1 gap-3">
        <input type="hidden" name="intent" value="save-gates" />
        <input type="hidden" name="gate-count" value={drafts.length} />
        {/* First in the form, so pressing Enter in a field saves instead of moving a step. */}
        <button type="submit" name="op" value="save" tabIndex={-1} aria-hidden className="sr-only">
          Save gates
        </button>
        {drafts.length === 0 ? (
          <p className="text-sm text-muted">No gates yet.</p>
        ) : (
          <ol className="grid grid-cols-1 gap-3">
            {drafts.map((draft, i) => {
              const field = fieldOf(draft.kind);
              return (
                <li
                  key={i}
                  className="grid grid-cols-1 gap-2 rounded-md border border-border-strong p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-medium">
                      {`Step ${i + 1}: ${GATE_LABELS[draft.kind]}`}
                    </h3>
                    {isHonorGate(draft.kind) && <Pill>Honor gate — not verified</Pill>}
                  </div>
                  <input type="hidden" name={`gate.${i}.kind`} value={draft.kind} />
                  {field ? (
                    <Input
                      label={FIELDS[field].label}
                      hint={FIELDS[field].hint}
                      name={`gate.${i}.value`}
                      defaultValue={draft.value}
                      error={errors[i]}
                      // Not type="url": browser validation would block Remove and Move too.
                      inputMode={field === "url" ? "url" : "text"}
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  ) : (
                    <p className="text-sm text-muted">
                      Visitors enter their email address. It is saved as a lead. Nobody checks that
                      it is theirs.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="submit"
                      name="op"
                      value={`up:${i}`}
                      variant="ghost"
                      size="sm"
                      disabled={i === 0}
                    >
                      Move up
                    </Button>
                    <Button
                      type="submit"
                      name="op"
                      value={`down:${i}`}
                      variant="ghost"
                      size="sm"
                      disabled={i === drafts.length - 1}
                    >
                      Move down
                    </Button>
                    <Button type="submit" name="op" value={`remove:${i}`} variant="ghost" size="sm">
                      Remove
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {drafts.length > 0 && (
          <Button type="submit" name="op" value="save" className="justify-self-start">
            Save gates
          </Button>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="new-kind" className="text-sm font-medium text-ink">
              New step
            </label>
            <select
              id="new-kind"
              name="new-kind"
              className="h-10 rounded-md border border-border-strong bg-surface px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {GATE_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {GATE_LABELS[kind]}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" name="op" value="add" variant="secondary" disabled={full}>
            Add step
          </Button>
        </div>
        <p className="text-sm text-muted">
          {full
            ? `This resource has the most gates allowed (${GATES_MAX}).`
            : `Up to ${GATES_MAX} steps.`}
        </p>
      </Form>
    </section>
  );
}
