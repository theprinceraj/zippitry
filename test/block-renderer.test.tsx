import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BlockRenderer, safeHref, videoLink } from "~/components/blocks/block-renderer";
import { BLOCKS_MAX_DEPTH, visibleBlocks } from "~/lib/blocks";

type Raw = { type: string; props?: Record<string, unknown>; content?: unknown; children?: Raw[] };
// Blocks as BlockNote's `editor.document` serializes them.
const block = ({ props = {}, children = [], ...rest }: Raw) => ({
  id: "b",
  props,
  children,
  ...rest,
});
const text = (value: string, styles: Record<string, unknown> = {}) => ({
  type: "text",
  text: value,
  styles,
});
const link = (href: string) => ({ type: "link", href, content: [text(href)] });
const html = (blocks: Raw[], showGated = false) =>
  renderToStaticMarkup(<BlockRenderer blocks={blocks.map(block)} showGated={showGated} />);

type Tree = {
  type: string;
  props: Record<string, boolean>;
  content?: unknown;
  children: Tree[];
};
const item = (content: string, gated = false): Tree => ({
  type: "numberedListItem",
  props: { gated },
  content: [text(content)],
  children: [
    {
      type: "paragraph",
      props: {},
      content: [text(gated ? "SECRET-child" : "child")],
      children: [],
    },
  ],
});

describe("default blocks", () => {
  it("paragraph with styles, colours and alignment", () => {
    expect(
      html([
        {
          type: "paragraph",
          props: { textAlignment: "center", textColor: "red", backgroundColor: "default" },
          content: [
            text("bold ", { bold: true }),
            text("all", { italic: true, underline: true, strike: true, code: true }),
            text(" blue", { textColor: "blue", backgroundColor: "yellow" }),
            text(" odd", { textColor: "url(x)" }),
          ],
        },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><p style="color:light-dark(#994a37, #e69783);text-align:center"><span><strong>bold </strong></span><span><s><u><em><code class="rounded-sm bg-subtle px-1 font-mono text-sm">all</code></em></u></s></span><span style="color:light-dark(#006d9a, #6ab8e4);background-color:light-dark(#f0e8cb, #453700)"> blue</span><span> odd</span></p></div>"`,
    );
  });

  it("keeps the other styles when one is malformed", () => {
    const out = html([
      {
        type: "paragraph",
        content: [
          text("a", { bold: true, textColor: 5, backgroundColor: "yellow" }),
          text("b", { italic: "yes", underline: true }),
          { type: "text", text: "c", styles: "not an object" },
        ],
      },
    ]);
    expect(out).toBe(
      '<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><p><span style="background-color:light-dark(#f0e8cb, #453700)"><strong>a</strong></span><span><u>b</u></span><span>c</span></p></div>',
    );
  });

  it("headings 1 to 3", () => {
    expect(
      html([1, 2, 3].map((level) => ({ type: "heading", props: { level }, content: [text("H")] }))),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><h2 class="mt-3 font-semibold tracking-tight text-2xl"><span>H</span></h2><h3 class="mt-3 font-semibold tracking-tight text-xl"><span>H</span></h3><h4 class="mt-3 font-semibold tracking-tight text-lg"><span>H</span></h4></div>"`,
    );
  });

  it("nested bullet, numbered and check list items", () => {
    expect(
      html([
        {
          type: "bulletListItem",
          content: [text("a")],
          children: [{ type: "numberedListItem", props: { start: 3 }, content: [text("a.1")] }],
        },
        { type: "bulletListItem", content: [text("b")] },
        { type: "checkListItem", props: { checked: true }, content: [text("done")] },
        { type: "checkListItem", props: { checked: false }, content: [text("todo")] },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><ul class="list-disc space-y-1 pl-6"><li><span>a</span><div class="pl-6"><ol start="3" class="list-decimal space-y-1 pl-6"><li><span>a.1</span></li></ol></div></li><li><span>b</span></li></ul><ul class="list-none space-y-1"><li><input type="checkbox" disabled="" readOnly="" class="mr-2" checked=""/><span>done</span></li><li><input type="checkbox" disabled="" readOnly="" class="mr-2"/><span>todo</span></li></ul></div>"`,
    );
  });

  it("quote, code block, divider, toggle and a paragraph's children", () => {
    expect(
      html([
        { type: "quote", content: [text("Said")] },
        { type: "codeBlock", props: { language: "ts" }, content: [text("let a = 1;\n  a++")] },
        { type: "divider" },
        { type: "toggleListItem", content: [text("More")], children: [{ type: "paragraph" }] },
        { type: "paragraph", content: [text("Parent")], children: [{ type: "paragraph" }] },
      ]),
    ).toMatchInlineSnapshot(`
      "<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><blockquote class="border-l-2 border-border-strong pl-4 text-muted"><span>Said</span></blockquote><pre class="overflow-x-auto rounded-md bg-subtle p-4 font-mono text-sm"><code>let a = 1;
        a++</code></pre><hr class="border-border"/><details><summary><span>More</span></summary><div class="pl-6"><p></p></div></details><p><span>Parent</span></p><div class="pl-6"><p></p></div></div>"
    `);
  });

  it("table", () => {
    expect(
      html([
        {
          type: "table",
          content: {
            type: "tableContent",
            headerRows: 1,
            rows: [
              { cells: [{ type: "tableCell", content: [text("Name")], props: {} }] },
              { cells: [[text("Ada")]] },
            ],
          },
        },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><div class="overflow-x-auto"><table class="border-collapse text-sm"><tbody><tr><th class="border border-border px-3 py-2 text-left"><span>Name</span></th></tr><tr><td class="border border-border px-3 py-2 text-left"><span>Ada</span></td></tr></tbody></table></div></div>"`,
    );
  });
});

describe("custom blocks", () => {
  it("prompt keeps whitespace and has a Copy button", () => {
    expect(html([{ type: "prompt", props: { gated: false, text: "  Act.\n\n\tList." } }]))
      .toMatchInlineSnapshot(`
      "<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><figure class="grid grid-cols-1 gap-2 rounded-md bg-subtle p-4"><div class="flex justify-end"><button type="button" class="h-8 rounded-md border border-border-strong bg-surface px-3 text-sm font-medium transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring text-ink">Copy</button></div><pre class="font-mono text-sm leading-6 whitespace-pre-wrap">  Act.
      
      	List.</pre></figure></div>"
    `);
  });

  it("steps as a numbered list, blank lines dropped", () => {
    expect(
      html([{ type: "steps", props: { gated: false, text: "Open\n\n Paste \n" } }]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><ol class="list-decimal space-y-2 pl-6 marker:font-medium marker:text-muted"><li>Open</li><li>Paste</li></ol></div>"`,
    );
  });

  it("callout by tone", () => {
    expect(
      html(
        ["info", "tip", "warning"].map((tone) => ({
          type: "callout",
          props: { gated: false, tone },
          content: [text(tone)],
        })),
      ),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><aside role="note" class="rounded-md px-4 py-3 bg-subtle"><span>info</span></aside><aside role="note" class="rounded-md px-4 py-3 border-l-4 border-accent bg-tint text-tint-ink"><span>tip</span></aside><aside role="note" class="rounded-md px-4 py-3 bg-danger-soft"><span>warning</span></aside></div>"`,
    );
  });

  it("an image block without an upload, or with a link, as nothing", () => {
    expect(
      html([
        { type: "image", props: { gated: false, url: "https://cdn.example.com/a.png", alt: "A" } },
        { type: "image", props: { gated: false, url: "", alt: "" } },
        { type: "image", props: { gated: false, alt: "", fileId: "" } },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"></div>"`,
    );
  });

  it("keeps the blocks nested under an image it cannot show", () => {
    const image = { type: "image", props: { gated: false, alt: "", fileId: "" } };
    const child = { type: "paragraph", content: [text("child")] };
    expect(html([{ ...image, children: [child] }])).toContain("child");
  });

  it("an uploaded image only from the URL the server signed for it", () => {
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const blocks = [
      block({ type: "image", props: { gated: false, url: "", alt: "", fileId: id } }),
    ];
    expect(renderToStaticMarkup(<BlockRenderer blocks={blocks} />)).not.toContain("<img");
    const media = { [id]: "https://r2.example/signed" };
    expect(renderToStaticMarkup(<BlockRenderer blocks={blocks} media={media} />)).toContain(
      '<img src="https://r2.example/signed"',
    );
  });

  it("video as a link card rebuilt from its id", () => {
    expect(
      html([
        { type: "video", props: { gated: false, url: "https://youtu.be/dQw4w9WgXcQ?t=5" } },
        { type: "video", props: { gated: false, url: "https://player.vimeo.com/video/76979871" } },
        { type: "video", props: { gated: false, url: "https://www.youtube.com/redirect?q=evil" } },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ" rel="nofollow noopener noreferrer" target="_blank" class="flex min-h-12 items-center rounded-md border border-border-strong px-4 py-3 font-medium transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Watch on YouTube</a><a href="https://vimeo.com/76979871" rel="nofollow noopener noreferrer" target="_blank" class="flex min-h-12 items-center rounded-md border border-border-strong px-4 py-3 font-medium transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Watch on Vimeo</a></div>"`,
    );
  });

  it("file list without files", () => {
    expect(html([{ type: "fileList", props: { gated: false } }])).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><p class="text-sm text-muted">No files yet</p></div>"`,
    );
  });
});

describe("safety", () => {
  it("escapes text, alt and prompt text", () => {
    const out = html([
      { type: "paragraph", content: [text("<script>alert(1)</script>")] },
      { type: "prompt", props: { gated: false, text: "</pre><script>x</script>" } },
    ]);
    const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const image = { type: "image", props: { gated: false, alt: '"><script>', fileId: id } };
    const media = { [id]: "https://r2.example/signed" };
    const img = renderToStaticMarkup(<BlockRenderer blocks={[block(image)]} media={media} />);
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(img).not.toContain("<script");
    expect(img).toContain('alt="&quot;&gt;&lt;script&gt;"');
  });

  it("links: only http, https and mailto, normalised, the rest as plain text", () => {
    expect(
      html([
        {
          type: "paragraph",
          content: [
            link("HTTPS://Example.com/a b"),
            link("mailto:me@example.com"),
            link("javascript:alert(1)"),
            link(" JavaScript:alert(1)"),
            link("data:text/html,<b>x</b>"),
            link("/relative"),
          ],
        },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><p><a href="https://example.com/a%20b" rel="nofollow noopener noreferrer" target="_blank" class="underline decoration-border-strong underline-offset-2 hover:decoration-ink"><span>HTTPS://Example.com/a b</span></a><a href="mailto:me@example.com" rel="nofollow noopener noreferrer" target="_blank" class="underline decoration-border-strong underline-offset-2 hover:decoration-ink"><span>mailto:me@example.com</span></a><span><span>javascript:alert(1)</span></span><span><span> JavaScript:alert(1)</span></span><span><span>data:text/html,&lt;b&gt;x&lt;/b&gt;</span></span><span><span>/relative</span></span></p></div>"`,
    );
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,x")).toBeUndefined();
    expect(safeHref("http://a.example")).toBe("http://a.example/");
  });

  it("omits gated blocks and their children unless showGated", () => {
    const blocks: Raw[] = [
      {
        type: "prompt",
        props: { gated: true, text: "SECRET-1" },
        children: [{ type: "paragraph", content: [text("SECRET-2")] }],
      },
      { type: "callout", props: { gated: true, tone: "tip" }, content: [text("SECRET-3")] },
      { type: "paragraph", props: { gated: true }, content: [text("SECRET-4")] },
      { type: "paragraph", content: [text("public")] },
    ];
    const locked = html(blocks);
    expect(locked).not.toMatch(/SECRET/);
    expect(locked).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><p data-locked="true" class="flex items-center gap-2 rounded-md bg-tint px-4 py-3 text-sm font-medium text-tint-ink"><svg viewBox="0 0 16 16" aria-hidden="true" class="shrink-0 size-4"><path d="M5 8V5a3 3 0 0 1 6 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"></path><rect x="2.5" y="7" width="11" height="8" rx="2" fill="currentColor"></rect></svg>Locked</p><p data-locked="true" class="flex items-center gap-2 rounded-md bg-tint px-4 py-3 text-sm font-medium text-tint-ink"><svg viewBox="0 0 16 16" aria-hidden="true" class="shrink-0 size-4"><path d="M5 8V5a3 3 0 0 1 6 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"></path><rect x="2.5" y="7" width="11" height="8" rx="2" fill="currentColor"></rect></svg>Locked</p><p data-locked="true" class="flex items-center gap-2 rounded-md bg-tint px-4 py-3 text-sm font-medium text-tint-ink"><svg viewBox="0 0 16 16" aria-hidden="true" class="shrink-0 size-4"><path d="M5 8V5a3 3 0 0 1 6 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"></path><rect x="2.5" y="7" width="11" height="8" rx="2" fill="currentColor"></rect></svg>Locked</p><p><span>public</span></p></div>"`,
    );
    expect(html(blocks, true)).toMatch(/SECRET-1[\s\S]*SECRET-2[\s\S]*SECRET-3[\s\S]*SECRET-4/);
  });

  it("keeps a gated list item in its list, locked, so numbering does not restart", () => {
    const blocks = [item("one"), item("SECRET-two", true), item("three")];
    const lockedItem = '<li><p data-locked="true"';
    // Rendered straight from the stored blocks, and from what the server sends a visitor.
    for (const shown of [blocks, visibleBlocks(blocks, false)]) {
      const locked = html(shown);
      expect(locked.match(/<ol/g)).toHaveLength(1);
      expect(locked).toContain(lockedItem);
      expect(locked.indexOf("one")).toBeLessThan(locked.indexOf(lockedItem));
      expect(locked.indexOf(lockedItem)).toBeLessThan(locked.indexOf("three"));
      expect(locked).not.toMatch(/SECRET/);
    }
    // Unlocked, everything shows in the one list.
    expect(html(blocks, true).match(/<ol/g)).toHaveLength(1);
    expect(html(blocks, true)).toMatch(/SECRET-two/);
  });

  it("renders nesting deeper than the limit without error and cuts it off", () => {
    const chain = (depth: number): Raw => ({
      type: "paragraph",
      content: [text(`level-${depth}`)],
      children: depth < BLOCKS_MAX_DEPTH + 8 ? [chain(depth + 1)] : [],
    });
    const out = html([chain(1)]);
    expect(out).toContain(`level-${BLOCKS_MAX_DEPTH}<`);
    expect(out).not.toContain(`level-${BLOCKS_MAX_DEPTH + 1}<`);
  });

  it("skips unknown types, malformed blocks and custom blocks with bad props", () => {
    expect(
      html([
        {
          type: "audio",
          props: { url: "https://a.example/x.mp3" },
          children: [{ type: "paragraph", content: [text("child")] }],
        },
        { type: "iframe", props: { src: "https://evil.example" } },
        { type: "image", props: { gated: false, url: "javascript:alert(1)", alt: "" } },
        { type: "video", props: { url: "https://youtu.be/dQw4w9WgXcQ" } },
        { type: "prompt", props: { gated: "no", text: "x" } },
        { type: "paragraph", content: [{ type: "mention", user: "x" }, text("kept")] },
      ]),
    ).toMatchInlineSnapshot(
      `"<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"><p><span>kept</span></p></div>"`,
    );
    expect(renderToStaticMarkup(<BlockRenderer blocks={[null, 1, "x", { type: 5 }]} />)).toBe(
      '<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"></div>',
    );
    expect(renderToStaticMarkup(<BlockRenderer blocks={{ not: "an array" }} />)).toBe(
      '<div class="grid grid-cols-1 gap-4 leading-7 break-words text-ink"></div>',
    );
  });
});

describe("videoLink", () => {
  it("rebuilds YouTube and Vimeo links from the id only", () => {
    const yt = { href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", site: "YouTube" };
    for (const url of [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x",
      "https://m.youtube.com/shorts/dQw4w9WgXcQ",
      "https://youtube.com/embed/dQw4w9WgXcQ",
      "https://youtu.be/dQw4w9WgXcQ",
    ]) {
      expect(videoLink(url)).toEqual(yt);
    }
    const vimeo = { href: "https://vimeo.com/76979871", site: "Vimeo" };
    expect(videoLink("https://vimeo.com/76979871")).toEqual(vimeo);
    expect(videoLink("https://player.vimeo.com/video/76979871?h=a")).toEqual(vimeo);
  });

  it("refuses anything without a parsable id", () => {
    for (const url of [
      "https://www.youtube.com/redirect?q=https://evil.example",
      "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ%22",
      "https://www.youtube.com/@channel",
      "https://youtu.be/",
      "https://vimeo.com/channels/staffpicks",
      "https://evil.example/watch?v=dQw4w9WgXcQ",
      "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
      "http://youtu.be/dQw4w9WgXcQ",
      "javascript:alert(1)",
      "",
    ]) {
      expect(videoLink(url)).toBeNull();
    }
  });
});
