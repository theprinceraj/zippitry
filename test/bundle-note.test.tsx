import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { BundleNote } from "~/components/editor/bundle-status";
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
