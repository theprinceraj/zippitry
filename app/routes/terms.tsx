import { Link } from "react-router";

import { ContactEmail, LegalPage } from "~/components/legal-page";
import { siteContext } from "~/lib/site";

import type { Route } from "./+types/terms";

// Marketing site only (SPEC §9); every other host answers the 404 of an unknown page.
export function loader({ context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "marketing") {
    throw new Response("Not Found", { status: 404 });
  }
  return null;
}

export function meta() {
  return [{ title: "Terms of service · Zippitry" }];
}

export default function Terms() {
  return (
    <LegalPage title="Terms of service">
      <p>
        These terms are an agreement between you and Prince Raj, an individual based in India who
        runs Zippitry (&ldquo;we&rdquo;, &ldquo;us&rdquo;). By using Zippitry, as a creator or as a
        visitor to a creator&rsquo;s page, you agree to them. Our{" "}
        <Link className="underline" to="/privacy">
          privacy policy
        </Link>{" "}
        explains how we handle personal data.
      </p>

      <h2>The service</h2>
      <p>
        Zippitry lets creators publish resources (such as prompts, guides and files) on their own
        page and ask visitors to complete steps, called gates, before unlocking them. The service is
        free at the moment and may change as we build it.
      </p>

      <h2>Who may use it</h2>
      <p>
        You must be at least 13 years old, and old enough to agree to these terms where you live, or
        have a parent or guardian agree for you. You may not use Zippitry if the law forbids it or
        if we have suspended your account.
      </p>

      <h2>Your account</h2>
      <p>
        Creators sign in with Google or X. Keep access to those accounts secure: you are responsible
        for what happens in your workspace. Each account has one workspace and one handle. Choose a
        handle you have a right to use; we may reclaim a handle that impersonates someone or
        misleads visitors.
      </p>

      <h2>Your content</h2>
      <p>
        You keep ownership of what you publish. You are responsible for it and confirm you have the
        rights to share it. You give us a worldwide, non-exclusive, royalty-free licence to store,
        copy, display and deliver your content as needed to run Zippitry, for example to show your
        pages and make link previews. This licence ends when your content is deleted, except for
        copies we must keep by law or to handle reports.
      </p>

      <h2>Leads</h2>
      <p>
        If you add an email gate, you collect visitors&rsquo; email addresses for your own purposes.
        You are responsible for collecting and using them lawfully: tell visitors what you will do
        with their address, honour requests to stop or delete, and follow the email and data
        protection laws that apply to you. We store leads for you and let you export them; we do not
        check that an address belongs to the person who typed it.
      </p>

      <h2>Gates are not verified</h2>
      <p>
        Follow, subscribe and like gates work on trust. Zippitry does not connect to X, Instagram,
        TikTok or YouTube to check that a visitor really followed or liked anything, and visitors
        can unlock without doing so. Do not rely on gates as proof of a follow or like, and do not
        tell anyone that they are verified.
      </p>

      <h2>Your storage</h2>
      <p>
        You can connect your own Cloudflare R2 bucket. That bucket and your Cloudflare account are
        yours: Cloudflare&rsquo;s terms and any charges apply to you, and you are responsible for
        keeping them working and backed up. If the bucket or its key stops working, visitors cannot
        download your files until you reconnect. Trial storage on our side is limited to 50 MB and
        is meant only until you connect your own.
      </p>

      <h2>Acceptable use</h2>
      <p>Do not use Zippitry to:</p>
      <ul>
        <li>publish anything illegal, or anything that infringes someone else&rsquo;s rights;</li>
        <li>share malware or files meant to harm devices or data;</li>
        <li>send spam, phish, or mislead visitors about what they will get;</li>
        <li>harass, threaten or exploit anyone, or share sexual content involving minors;</li>
        <li>
          attack, overload or try to get around the security or limits of Zippitry or other
          people&rsquo;s workspaces.
        </li>
      </ul>
      <p>
        Anyone can report a page or resource with the report link on a creator page. Reports are
        anonymous. For copyright or other legal complaints you can also write to <ContactEmail />.
      </p>

      <h2>Suspension and ending</h2>
      <p>
        We may remove content, suspend a resource or workspace, or close an account that breaks
        these terms, puts visitors or the service at risk, or when the law requires it. A suspended
        page is shown as unavailable. You can stop using Zippitry at any time and ask us to delete
        your account by email.
      </p>

      <h2>No warranty</h2>
      <p>
        Zippitry is provided &ldquo;as is&rdquo; and &ldquo;as available&rdquo;. We do not promise
        that it will always be available, free of errors, or that it will keep your data or files
        safe from loss. Keep your own copies of anything important.
      </p>

      <h2>Limitation of liability</h2>
      <p>
        As far as the law allows, we are not liable for indirect or consequential losses, lost
        profits, lost data or lost revenue, and our total liability to you for any claim about
        Zippitry is limited to INR 5,000. Nothing in these terms limits liability that cannot be
        limited by law.
      </p>

      <h2>Changes</h2>
      <p>
        We may change these terms. We will post the new version here and change the date at the top.
        If you keep using Zippitry after a change, the new terms apply.
      </p>

      <h2>Governing law</h2>
      <p>
        These terms are governed by the laws of India, and the courts of India have jurisdiction
        over any dispute about them.
      </p>

      <h2>Contact</h2>
      <p>
        Prince Raj, Zippitry: <ContactEmail />.
      </p>
    </LegalPage>
  );
}
