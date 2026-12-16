import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { BundleNote, keptFailure } from "~/components/editor/bundle-status";
import type { BundleInfo } from "~/components/editor/files-context";

const note = (status: BundleInfo["status"], failure: string | null = null) =>
  renderToStaticMarkup(
    <BundleNote bundle={{ status, size: 2048 }} failure={failure} onRetry={() => {}} />,
  );

it("says how the Download all zip stands", () => {
  expect(note("none")).toBe("");
  expect(note("wanted")).toContain("Preparing");
  expect(note("building")).toContain("Preparing");
  expect(note("ready")).toContain("as one zip (2.0 KB)");
  expect(note("too_large")).toContain("works for files of up to 250.0 MB together");
});

it("does not ask to keep the page open for a zip another tab prepares", () => {
  const html = renderToStaticMarkup(
    <BundleNote
      bundle={{ status: "building", size: 0 }}
      elsewhere
      failure={null}
      onRetry={() => {}}
    />,
  );
  expect(html).toContain("another tab");
  expect(html).not.toContain("Keep this page open");
});

it("gives the reason and a Retry button only while the zip is missing", () => {
  const failed = note("wanted", "No room.");
  expect(failed).toContain("“Download all” is off. No room.");
  expect(failed).toContain("Retry");
  for (const status of ["none", "building", "ready"] as const) {
    expect(note(status, "No room.")).not.toContain("No room.");
  }
});

it("drops a 409 once another tab is preparing the zip, so this tab builds when it is wanted again", () => {
  const conflict = { files: "a,b", message: "Another tab.", conflict: true };
  expect(keptFailure(conflict, "a,b", "wanted")).toBe(conflict);
  for (const status of ["building", "ready", "none"] as const) {
    expect(keptFailure(conflict, "a,b", status)).toBeNull();
  }
  // Wanted again after the other tab closed: nothing left to hold the build back.
  expect(keptFailure(keptFailure(conflict, "a,b", "building"), "a,b", "wanted")).toBeNull();
});

it("keeps a real failure for its files, whatever the status, so it never retries in a loop", () => {
  const real = { files: "a,b", message: "No room.", conflict: false };
  for (const status of ["wanted", "building", "ready", "none"] as const) {
    expect(keptFailure(real, "a,b", status)).toBe(real);
  }
  expect(keptFailure(real, "a,b,c", "wanted")).toBeNull();
  expect(keptFailure(null, "a,b", "wanted")).toBeNull();
});
