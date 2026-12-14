// BlockNote itself. Imported only through React.lazy in resource-editor.tsx, so this module and
// its dependencies form their own chunk (test/editor-chunk.node.test.ts checks the imports).
import type { PartialBlock } from "@blocknote/core";
import { BlockNoteView } from "@blocknote/ariakit";
import { SuggestionMenuController, useCreateBlockNote } from "@blocknote/react";
import "@blocknote/ariakit/style.css";
import { useState, useSyncExternalStore } from "react";

import { normalizeLegacyBlocks } from "~/lib/blocks";
import type { Blocks } from "~/server/db/schema";
import { schema, slashMenuItems } from "./custom-blocks.client";
import "./editor.css";

// The theme the page shows: <html data-theme> when set, otherwise the system's (app.css).
const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");
function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const query = darkQuery();
  query.addEventListener("change", onChange);
  return () => {
    observer.disconnect();
    query.removeEventListener("change", onChange);
  };
}
const currentTheme = () =>
  (document.documentElement.dataset.theme ?? (darkQuery().matches ? "dark" : "light")) === "dark"
    ? "dark"
    : "light";

export default function BlockEditor({
  initialBlocks,
  editable,
  onChange,
}: {
  initialBlocks: Blocks;
  editable: boolean;
  onChange: (blocks: Blocks) => void;
}) {
  // Read once: BlockNote uses the initial content only when it creates the editor.
  const [blocks] = useState(() => normalizeLegacyBlocks(initialBlocks));
  // BlockNote rejects an empty initial document; undefined starts with one empty paragraph.
  const editor = useCreateBlockNote({
    schema,
    // The server stored only documents that passed blocksSchema, which mirrors BlockNote's shape.
    initialContent: blocks.length
      ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated on write
        (blocks as PartialBlock<typeof schema.blockSchema>[])
      : undefined,
  });
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, () => "light" as const);
  return (
    <BlockNoteView
      editor={editor}
      editable={editable}
      theme={theme}
      slashMenu={false}
      onChange={() => onChange(editor.document)}
    >
      <SuggestionMenuController
        triggerCharacter="/"
        getItems={async (query) => slashMenuItems(editor, query)}
      />
    </BlockNoteView>
  );
}
