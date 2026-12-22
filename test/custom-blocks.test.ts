import { describe, expect, it } from "vitest";

import {
  CUSTOM_BLOCK_PROPS,
  isCustomBlockType,
  isGated,
  normalizeLegacyBlocks,
  stepsOf,
  videoUrl,
} from "~/lib/blocks";
import { type Block, blocksSchema } from "~/server/db/schema";

// Custom blocks as BlockNote's `editor.document` serializes them: every prop, and `content`
// only on blocks with rich text.
const prompt = (text: string, gated = false): Block => ({
  id: "p",
  type: "prompt",
  props: { gated, text },
  children: [],
});
const blocks: Record<keyof typeof CUSTOM_BLOCK_PROPS, Block> = {
  prompt: prompt("  Act as a reviewer.\n\n\tList three risks.\n"),
  steps: { id: "s", type: "steps", props: { gated: false, text: "Open\nPaste" }, children: [] },
  callout: {
    id: "c",
    type: "callout",
    props: { gated: true, tone: "warning" },
    content: [{ type: "text", text: "Heads up", styles: {} }],
    children: [],
  },
  image: {
    id: "i",
    type: "image",
    props: { gated: false, alt: "A chart", fileId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" },
    children: [],
  },
  video: {
    id: "v",
    type: "video",
    props: { gated: true, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    children: [],
  },
  fileList: { id: "f", type: "fileList", props: { gated: false }, children: [] },
};
const valid = (block: Block) => blocksSchema.safeParse([block]).success;
const withProps = (block: Block, props: Block["props"]): Block => ({ ...block, props });
const types = Object.keys(blocks).filter(isCustomBlockType);
// The block types for which `check` fails; an empty list means every type passed.
const failing = (check: (block: Block) => boolean) => types.filter((type) => !check(blocks[type]));
// A block with each prop at the default BlockNote gives a newly inserted block.
const withDefaults = (block: Block): Block => {
  const propSchema: Record<string, { default: string | boolean }> =
    CUSTOM_BLOCK_PROPS[isCustomBlockType(block.type) ? block.type : "fileList"];
  const defaults = Object.entries(propSchema).map(([name, prop]) => [name, prop.default] as const);
  return withProps(block, Object.fromEntries(defaults));
};
const withoutGated = (block: Block): Block =>
  withProps(block, Object.fromEntries(Object.entries(block.props).filter(([n]) => n !== "gated")));
const accepted = (schema: typeof videoUrl, urls: string[]) =>
  urls.filter((url) => schema.safeParse(url).success);

describe("custom blocks in blocksSchema", () => {
  it("accepts each custom block, filled in and with BlockNote's defaults", () => {
    const doc = Object.values(blocks);
    expect(blocksSchema.parse(doc)).toEqual(doc);
    expect(failing((block) => valid(withDefaults(block)))).toEqual([]);
  });

  it("keeps a prompt's whitespace as written", () => {
    const text = "  indented\n\n\ttabbed  \n";
    expect(blocksSchema.parse([prompt(text)])[0].props.text).toBe(text);
  });

  it("gives every block a boolean gated prop, true by default on file lists only", () => {
    expect(types.filter((type) => CUSTOM_BLOCK_PROPS[type].gated.default)).toEqual(["fileList"]);
    expect(failing((block) => valid(withProps(block, { ...block.props, gated: true })))).toEqual(
      [],
    );
    expect(failing((block) => !valid(withProps(block, { ...block.props, gated: "true" })))).toEqual(
      [],
    );
    expect(failing((block) => !valid(withoutGated(block)))).toEqual([]);
  });

  it("rejects unknown, missing or mistyped props", () => {
    expect(failing((block) => !valid(withProps(block, { ...block.props, extra: "x" })))).toEqual(
      [],
    );
    expect(valid(withProps(blocks.prompt, { gated: false }))).toBe(false);
    expect(valid(withProps(blocks.prompt, { gated: false, text: 1 }))).toBe(false);
    expect(valid(withProps(blocks.callout, { gated: false, tone: "danger" }))).toBe(false);
    expect(valid(withProps(blocks.image, { gated: false }))).toBe(false);
    expect(valid(prompt("x".repeat(20_001)))).toBe(false);
  });

  it("checks content: rich text on callouts only", () => {
    const text = [{ type: "text", text: "hi", styles: {} }];
    expect(valid({ ...blocks.prompt, content: text })).toBe(false);
    expect(valid({ ...blocks.fileList, content: [] })).toBe(false);
    expect(valid({ ...blocks.callout, content: undefined })).toBe(false);
    expect(valid({ ...blocks.callout, content: [] })).toBe(true);
  });

  it("checks custom blocks nested in other blocks", () => {
    const bad = withProps(blocks.image, { gated: false, alt: "", fileId: "javascript:alert(1)" });
    const parent: Block = { ...blocks.prompt, id: "parent", children: [bad] };
    expect(valid(parent)).toBe(false);
    expect(valid({ ...parent, children: [blocks.image] })).toBe(true);
  });
});

const linked = (url: string) => valid(withProps(blocks.image, { gated: false, url, alt: "" }));

describe("block URLs", () => {
  it("refuses a link in an image block, and takes the empty one older documents hold", () => {
    expect(linked("")).toBe(true);
    for (const url of ["https://example.com/a.png", "/_img/a.png", "data:image/png;base64,AAAA"]) {
      expect(linked(url)).toBe(false);
    }
  });

  it("takes YouTube and Vimeo links only for video", () => {
    const good = [
      "",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://youtube.com/shorts/abc",
      "https://youtu.be/dQw4w9WgXcQ",
      "https://vimeo.com/76979871",
      "https://player.vimeo.com/video/76979871",
    ];
    expect(accepted(videoUrl, good)).toEqual(good);
    expect(
      accepted(videoUrl, [
        "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "javascript:alert(1)",
        "https://example.com/video.mp4",
        "https://notyoutube.com/watch?v=x",
        "https://youtube.com.evil.example/watch?v=x",
        "https://user@youtube.com/watch?v=x",
        "https://youtube.com:444/watch?v=x",
      ]),
    ).toEqual([]);
  });
});

// A document as #18 saved it, with BlockNote's own image, video, audio and file blocks.
const fileProps = {
  backgroundColor: "default",
  textAlignment: "left",
  name: "",
  caption: "",
  showPreview: true,
  previewWidth: 512,
};
const legacy: Block[] = [
  {
    id: "i1",
    type: "image",
    props: { ...fileProps, url: "https://example.com/a.png", caption: "Chart" },
    children: [],
  },
  {
    id: "i2",
    type: "image",
    props: { ...fileProps, url: "data:image/png;base64,AAAA" },
    children: [],
  },
  {
    id: "v1",
    type: "video",
    props: { ...fileProps, url: "https://example.com/clip.mp4" },
    children: [
      {
        id: "a1",
        type: "audio",
        props: { ...fileProps, url: "https://example.com/a.mp3" },
        children: [],
      },
    ],
  },
  {
    id: "f1",
    type: "file",
    props: {
      backgroundColor: "default",
      name: "guide.pdf",
      url: "http://example.com/g.pdf",
      caption: "",
    },
    children: [
      {
        id: "v2",
        type: "video",
        props: { ...fileProps, url: "https://youtu.be/dQw4w9WgXcQ" },
        children: [],
      },
    ],
  },
  blocks.prompt,
];

describe("normalizeLegacyBlocks", () => {
  it("turns a #18 document into one blocksSchema accepts", () => {
    expect(blocksSchema.safeParse(legacy).success).toBe(false);
    const normalized = normalizeLegacyBlocks(legacy);
    expect(blocksSchema.safeParse(normalized).success).toBe(true);
    expect(normalized).toEqual([
      {
        id: "i1",
        type: "image",
        props: { gated: false, alt: "", fileId: "" },
        children: [],
      },
      { id: "i2", type: "image", props: { gated: false, alt: "", fileId: "" }, children: [] },
      // The audio child of v1 is dropped; the file block's child takes its place.
      { id: "v1", type: "video", props: { gated: false, url: "" }, children: [] },
      {
        id: "v2",
        type: "video",
        props: { gated: false, url: "https://youtu.be/dQw4w9WgXcQ" },
        children: [],
      },
      blocks.prompt,
    ]);
  });

  it("drops the link of an image saved before #143, and keeps the rest", () => {
    const withLink = withProps(blocks.image, {
      gated: true,
      url: "https://cdn.example.com/a.png",
      alt: "A chart",
      fileId: "",
    });
    expect(normalizeLegacyBlocks([withLink])[0].props).toEqual({
      gated: true,
      alt: "A chart",
      fileId: "",
    });
    const uploaded = withProps(blocks.image, { ...blocks.image.props, url: "" });
    expect(normalizeLegacyBlocks([uploaded])).toEqual([blocks.image]);
  });

  it("leaves current documents as they are", () => {
    const doc = Object.values(blocks);
    expect(normalizeLegacyBlocks(doc)).toEqual(doc);
  });

  it("spells out a missing gated flag on a file list, so the editor shows it as Gated", () => {
    const [list] = normalizeLegacyBlocks([withoutGated(blocks.fileList)]);
    expect(list.props).toEqual({ gated: true });
    expect(valid(list)).toBe(true);
  });

  it("is needed: blocksSchema refuses audio and file blocks", () => {
    for (const type of ["audio", "file"]) {
      expect(valid({ id: "x", type, props: {}, children: [] })).toBe(false);
    }
  });
});

describe("isGated", () => {
  it("follows the flag, and the type's default without one", () => {
    for (const type of ["fileList", "prompt", "paragraph"]) {
      expect(isGated({ type, props: { gated: true } })).toBe(true);
      expect(isGated({ type, props: { gated: false } })).toBe(false);
      expect(isGated({ type, props: {} })).toBe(type === "fileList");
      expect(isGated({ type, props: { gated: "false" } })).toBe(type === "fileList");
    }
  });
});

describe("stepsOf", () => {
  it("makes one step per non-blank line", () => {
    expect(stepsOf("  Open the app \n\n Paste the link\n")).toEqual([
      "Open the app",
      "Paste the link",
    ]);
    expect(stepsOf("")).toEqual([]);
  });
});
