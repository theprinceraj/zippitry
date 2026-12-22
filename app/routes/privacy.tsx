import { ContactEmail, LegalPage } from "~/components/legal-page";
import { siteContext } from "~/lib/site";

import type { Route } from "./+types/privacy";

// Marketing site only (SPEC §9); every other host answers the 404 of an unknown page.
export function loader({ context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "marketing") {
    throw new Response("Not Found", { status: 404 });
  }
  return null;
}

export function meta() {
  return [{ title: "Privacy policy · Zippitry" }];
}

export default function Privacy() {
  return (
    <LegalPage title="Privacy policy">
      <p>
        This policy explains what personal data Zippitry collects, why, who helps us process it, and
        the choices you have. It applies to this website, the dashboard at <code>app.</code> on this
        domain, and the creator pages at <code>&lt;handle&gt;.</code> on this domain.
      </p>

      <h2>Who we are</h2>
      <p>
        Zippitry is run by Prince Raj, an individual based in India (&ldquo;we&rdquo;,
        &ldquo;us&rdquo;). For the account data described below we are the data fiduciary under
        India&rsquo;s Digital Personal Data Protection Act, 2023 (&ldquo;DPDP Act&rdquo;). You can
        reach us at <ContactEmail />.
      </p>

      <h2>What we collect from creators</h2>
      <ul>
        <li>
          <strong>Sign-in with Google:</strong> your Google account ID, name, profile picture link
          and your email address if Google says it is verified.
        </li>
        <li>
          <strong>Sign-in with X:</strong> your X user ID, username, name and profile picture link.
          X does not give us your email address. We use X&rsquo;s access token once, to read your
          profile, and do not keep it.
        </li>
        <li>
          <strong>Sessions:</strong> when you sign in we store a hashed session token and its expiry
          date, so you stay signed in.
        </li>
        <li>
          <strong>Your workspace:</strong> your handle, display name, bio, avatar and cover images,
          social handles, and your resources: titles, summaries, content, gates, linked post links
          and the names, sizes and types of uploaded files.
        </li>
        <li>
          <strong>Storage connection:</strong> if you connect your own Cloudflare R2 bucket, we keep
          your Cloudflare account ID, the bucket name and an access key limited to that bucket. The
          secret part of the key is encrypted, is decrypted only on our server to sign upload and
          download links, and is never sent to a browser. When you connect through Cloudflare, the
          Cloudflare sign-in token is used only during setup and then revoked.
        </li>
      </ul>

      <h2>What we collect from visitors to creator pages</h2>
      <ul>
        <li>
          <strong>Email addresses given to an email gate</strong>, with the resource and the time.
          Only the format is checked. See &ldquo;Leads&rdquo; below.
        </li>
        <li>
          <strong>Visitor statistics.</strong> Our server records events such as page views, gate
          step clicks, unlocks, downloads and copied prompts, with the creator&rsquo;s workspace,
          the resource, the platform a visitor came from (for example X or Instagram) or the post
          they pasted, and the visitor&rsquo;s country as reported by Cloudflare. We do not store IP
          addresses, browser details, email addresses or anything typed in these records, and known
          bots are left out. Creators see these numbers as totals in their dashboard. Creator pages
          load no analytics script and set no tracking cookies.
        </li>
        <li>
          <strong>Reports.</strong> If you report a page or resource, we store the reason and any
          details you write. We do not store your IP address, email or any other trace of who sent
          it, and the creator is not told who reported them.
        </li>
      </ul>

      <h2>Leads collected by creators</h2>
      <p>
        When a visitor enters an email address in a creator&rsquo;s email gate, the creator decides
        why it is collected and how it is used, so the creator is responsible for it (the data
        fiduciary for it under the DPDP Act). We store and process these addresses on the
        creator&rsquo;s behalf, only to show them to that creator, who can view them and export them
        as a CSV file. We never put them in a link or cookie, never show them to other visitors and
        do not use them to contact anyone. Leads stay with the workspace even when the resource is
        deleted. If you want an address removed or want to know how it is used, please ask the
        creator first; you can also write to us and we will help.
      </p>

      <h2>Files and storage</h2>
      <ul>
        <li>
          Once a creator connects their own Cloudflare R2 bucket, their files are uploaded and
          downloaded directly between the browser and that bucket. The bucket belongs to the
          creator, under their own Cloudflare account and terms; we do not receive the file
          contents.
        </li>
        <li>
          Before connecting, a creator can store up to 50 MB of files in our own Cloudflare R2
          storage as a trial. When they connect a bucket, these files are moved there and our copies
          are deleted about an hour later.
        </li>
        <li>
          Avatars and cover images are stored in our Cloudflare R2 storage and are public, so link
          previews can show them.
        </li>
      </ul>

      <h2>What we collect on this website and the dashboard</h2>
      <p>
        We may use PostHog, a product analytics service, on this website and on the dashboard only,
        never on creator pages. At the time of this update it is switched off. When it is on, it
        records the pages you visit and how you use them, and session recordings of the dashboard
        with everything you type masked. It keeps its identifier in your browser&rsquo;s local
        storage, not in a cookie. If you are signed in, it is linked to our internal user ID, and
        our server also sends it a few milestones (for example signing up, connecting storage or
        publishing a first resource). Visitors to creator pages are never identified to PostHog.
      </p>

      <h2>Security checks and technical logs</h2>
      <ul>
        <li>
          Where an email gate, the &ldquo;paste the post link&rdquo; box or the report form is
          shown, we use Cloudflare Turnstile to check that a person, not a bot, is sending it. It is
          the only third-party script on creator pages and loads from Cloudflare.
        </li>
        <li>
          To stop abuse we count requests per network address for about a minute. These counts are
          kept by Cloudflare and are not stored by us.
        </li>
        <li>
          When something goes wrong we log the error with a request ID. These logs do not contain
          email addresses, link query strings or secrets.
        </li>
      </ul>

      <h2>Cookies</h2>
      <p>We set only these cookies, all first-party and not readable by scripts:</p>
      <ul>
        <li>
          <code>__Host-session</code> on the dashboard: keeps you signed in. It lasts 30 days from
          your last visit, at most 90 days after you signed in, and is removed when you sign out.
        </li>
        <li>
          <code>__Host-oauth</code> on the dashboard: lasts 10 minutes while you sign in or connect
          Cloudflare, to make sure the reply comes back to the browser that started it.
        </li>
        <li>
          <code>zp_u</code> on a creator page: remembers which of that creator&rsquo;s resources you
          unlocked, for 30 days. It is signed and holds only resource IDs, no personal details.
        </li>
        <li>
          <code>theme</code> on any of our pages: remembers whether you chose the light or dark
          theme, for one year.
        </li>
      </ul>
      <p>We do not use advertising or cross-site tracking cookies.</p>

      <h2>Why we use your data</h2>
      <ul>
        <li>To sign you in, run your workspace and publish your pages.</li>
        <li>To deliver resources and files to visitors who unlock them.</li>
        <li>To show creators statistics about their pages.</li>
        <li>To prevent spam and abuse and to handle reports.</li>
        <li>To understand how the product is used and improve it.</li>
        <li>To meet our legal obligations.</li>
      </ul>
      <p>We do not sell personal data and do not use it for advertising.</p>

      <h2>Who processes data for us</h2>
      <ul>
        <li>
          <strong>Cloudflare</strong>: hosting, database, file storage, visitor statistics,
          Turnstile and network security.
        </li>
        <li>
          <strong>Google</strong> and <strong>X</strong>: sign-in, when you choose them. Their own
          privacy policies apply to your accounts with them.
        </li>
        <li>
          <strong>PostHog</strong>: product analytics on this website and the dashboard, when
          switched on.
        </li>
      </ul>
      <p>
        These providers run worldwide, so your data may be processed outside India, including in the
        United States.
      </p>

      <h2>What is public</h2>
      <p>
        A creator&rsquo;s profile (name, handle, bio, avatar, social links) and published resources
        are public on their creator page. Gated content is shown only after a visitor unlocks it.
      </p>

      <h2>How long we keep data</h2>
      <ul>
        <li>Account and workspace data: while your account exists.</li>
        <li>
          Sessions: until you sign out, 30 days after your last visit or 90 days after you signed
          in, whichever comes first.
        </li>
        <li>
          Detailed visitor statistics: about three months. Daily totals per resource are kept for
          the life of the workspace.
        </li>
        <li>Leads: until the creator asks us to delete them, or the workspace is deleted.</li>
        <li>Reports and moderation records: as long as needed to handle abuse.</li>
        <li>Files you remove from trial storage: deleted within about an hour.</li>
      </ul>

      <h2>Your rights</h2>
      <p>
        Under the DPDP Act you can ask for a summary of the personal data we hold about you, ask us
        to correct, complete or erase it, withdraw your consent, nominate someone to act for you,
        and have a complaint handled. Creators can change their profile at any time in the
        dashboard&rsquo;s settings. To delete your account or exercise any other right, email{" "}
        <ContactEmail /> from an address we can link to your account (or tell us your handle). We
        will reply within 30 days. We may keep what the law requires and what we need to handle
        abuse reports. If you are not satisfied with our answer, you can complain to the Data
        Protection Board of India.
      </p>

      <h2>Children</h2>
      <p>
        Zippitry is not directed to children under 13, and we do not knowingly collect their
        personal data. If you believe a child has given us data, contact us and we will delete it.
      </p>

      <h2>Security</h2>
      <p>
        All pages use HTTPS, session tokens are stored hashed, and storage keys are encrypted. No
        system is perfectly secure, but we work to protect your data and will tell affected users
        about a breach as the law requires.
      </p>

      <h2>Changes</h2>
      <p>
        We may update this policy as Zippitry changes. We will post the new version here and change
        the date at the top.
      </p>

      <h2>Contact</h2>
      <p>
        Prince Raj, Zippitry: <ContactEmail />. This address also handles grievances under the DPDP
        Act.
      </p>
    </LegalPage>
  );
}
