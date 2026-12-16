import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { FileListNotice } from "~/components/editor/file-uploader";
import { ResourceFilesContext } from "~/components/editor/files-context";

const notice = (gated: boolean, hasGates: boolean) =>
  renderToStaticMarkup(
    <ResourceFilesContext
      value={{ resourceId: "r", files: [], hasGates, ownStorage: false, onUpload: () => {} }}
    >
      <FileListNotice gated={gated} />
    </ResourceFilesContext>,
  );

describe("the file list's notice in the editor", () => {
  it("says a public list is open to anyone, with or without gates", () => {
    for (const hasGates of [true, false]) {
      expect(notice(false, hasGates)).toContain("Anyone can download these files");
    }
  });

  it("says nobody can open a gated list until the resource has a gate", () => {
    expect(notice(true, false)).toContain("Nobody can open these files yet");
    expect(notice(true, true)).toBe("");
  });
});
