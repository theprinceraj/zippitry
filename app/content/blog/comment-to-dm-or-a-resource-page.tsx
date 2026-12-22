import { ArticlePage } from "~/components/article-page";
import { findArticle } from "~/lib/articles";
import { articleMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/comment-to-dm-or-a-resource-page";

const article = findArticle("comment-to-dm-or-a-resource-page");

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return articleMeta(article, loaderData);
}

export default function CommentToDm({ loaderData }: Route.ComponentProps) {
  return (
    <ArticlePage article={article} signInUrl={loaderData.signIn}>
      <p>
        Use comment-to-DM when you want comments on a post and can keep an automation running. Use a
        resource page when you want one place that works from every post and app, and keeps working
        without you. They also work together: the message can link to the page.
      </p>

      <h2>What comment-to-DM is</h2>
      <p>
        You ask people to comment a word such as &ldquo;GUIDE&rdquo;. A tool connected to your
        account sees the comment and sends that person a direct message with a link. Several creator
        tools include it, such as <a href="https://beacons.ai/i/pricing">Beacons</a> and{" "}
        <a href="https://help.stan.store/article/31-creator-vs-creator-pro">Stan</a>.
      </p>

      <h2>What a resource page is</h2>
      <p>
        A resource page is a normal web page that holds the prompt, guide or file. It can ask for a
        follow, a like or an email before it opens. People reach it through a link, so it works from
        any app, a newsletter or a QR code.
      </p>

      <h2>Where comment-to-DM is stronger</h2>
      <ul>
        <li>People stay in the app and answer in a place they already use.</li>
        <li>Each request is a public comment on your post.</li>
        <li>You have a conversation open with someone who is interested.</li>
      </ul>

      <h2>Where a resource page is stronger</h2>
      <ul>
        <li>It works the same for a post from today and one from last year.</li>
        <li>People can come back to it, and send it to a friend.</li>
        <li>It has room for a guide, pictures and several files, not only a message.</li>
        <li>You don&rsquo;t have to connect a tool to your messages.</li>
      </ul>

      <h2>Which one to choose</h2>
      <ul>
        <li>
          <strong>You post mostly on Instagram and want comments:</strong> comment-to-DM, with a
          link to a page.
        </li>
        <li>
          <strong>You post on several apps:</strong> a resource page, so that you set it up once.
        </li>
        <li>
          <strong>You have many resources:</strong> a page for each, so that old posts keep working.
        </li>
        <li>
          <strong>You want a list of emails:</strong> a page with an email step, or a tool that asks
          for the address in the chat.
        </li>
      </ul>
      <p>
        Zippitry is the resource page. It does not send direct messages. If you already use a
        comment-to-DM tool, put the link of your Zippitry resource in its message.
      </p>
    </ArticlePage>
  );
}
