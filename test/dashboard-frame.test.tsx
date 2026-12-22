import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { DashboardFrame } from "~/components/dashboard-frame";

describe("the dashboard menu", () => {
  it("links every screen, marks the current one and signs out with a plain form", () => {
    const Stub = createRoutesStub([
      { path: "/", Component: () => <DashboardFrame current="leads">Body</DashboardFrame> },
    ]);
    const html = renderToStaticMarkup(<Stub />);
    for (const to of ["/", "/leads", "/stats", "/storage", "/settings"])
      expect(html).toContain(`href="${to}"`);
    expect(html.match(/<a [^>]*aria-current="page"[^>]*>([^<]*)/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page"[^>]*>Leads</);
    expect(html).toMatch(/<form[^>]*action="\/sign-out"/);
    expect(html).toMatch(/<main[^>]*>[^]*Body/);
  });
});
