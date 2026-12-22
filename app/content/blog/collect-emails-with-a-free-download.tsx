import { ArticlePage } from "~/components/article-page";
import { findArticle } from "~/lib/articles";
import { articleMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/collect-emails-with-a-free-download";

const article = findArticle("collect-emails-with-a-free-download");

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return articleMeta(article, loaderData);
}

export default function CollectEmails({ loaderData }: Route.ComponentProps) {
  return (
    <ArticlePage article={article} signInUrl={loaderData.signIn}>
      <p>
        To collect emails with a free download, put one useful file on a page, ask for an email
        address before it opens, and say plainly what you will do with that address. The file is
        often called a lead magnet.
      </p>

      <h2>Pick a file people can use today</h2>
      <p>
        The best free download solves one small problem from start to finish. A checklist, a
        template or a preset usually beats a long ebook, because people can use it the same day.
      </p>
      <ul>
        <li>A video editor: a preset with a one-page note on when to use it.</li>
        <li>A designer: a template with the layers named.</li>
        <li>A fitness coach: a four-week plan that fits on one sheet.</li>
        <li>A writer: ten opening lines, each with the reason it works.</li>
      </ul>

      <h2>Ask only for the address</h2>
      <p>
        Every extra field gives people a reason to stop. If you won&rsquo;t use a first name or a
        phone number, don&rsquo;t ask for it.
      </p>

      <h2>Say what you will send</h2>
      <p>
        Tell people what they are agreeing to before they type. &ldquo;I send one email a week about
        video editing&rdquo; is clear. If you only want to send the file, say that, and don&rsquo;t
        add them to a newsletter. Privacy and email rules differ by country, so check the ones that
        apply to you and to your readers. In every email, give people a way to stop.
      </p>

      <h2>Expect some bad addresses</h2>
      <p>
        Some people mistype, and some use an address they never read. Before you write to the list,
        remove the obvious mistakes. An email tool that asks new subscribers to confirm will leave
        you with a smaller list of people who want to hear from you.
      </p>

      <h2>How to do it with Zippitry</h2>
      <ol>
        <li>Create a resource and upload your file.</li>
        <li>Add an email step. The file stays locked until someone gives an address.</li>
        <li>Publish it and share its link.</li>
        <li>Open your leads in the dashboard and export them as a CSV file.</li>
      </ol>
      <p>
        Zippitry collects the addresses but does not send emails. Import the CSV file into the email
        tool you already use.
      </p>
    </ArticlePage>
  );
}
