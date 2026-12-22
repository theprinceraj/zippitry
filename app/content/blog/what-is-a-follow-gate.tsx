import { ArticlePage } from "~/components/article-page";
import { findArticle } from "~/lib/articles";
import { articleMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/what-is-a-follow-gate";

const article = findArticle("what-is-a-follow-gate");

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return articleMeta(article, loaderData);
}

export default function WhatIsAFollowGate({ loaderData }: Route.ComponentProps) {
  return (
    <ArticlePage article={article} signInUrl={loaderData.signIn}>
      <p>
        A follow gate is a step on a page that asks people to follow an account before a free
        resource opens. The resource can be a prompt, a guide, a template or any other file. The
        creator gives something useful away and asks for a follow in return.
      </p>

      <h2>How a follow gate works</h2>
      <ol>
        <li>You publish a post that shows what the resource does.</li>
        <li>Someone who wants it opens your resource page.</li>
        <li>The page lists what you ask for, with a button that opens your profile.</li>
        <li>They come back, finish the steps, and the resource opens.</li>
      </ol>

      <h2>Follow, like, subscribe or email?</h2>
      <p>A follow is one of several things a gate can ask for. Each suits a different goal.</p>
      <ul>
        <li>
          <strong>Follow or subscribe:</strong> asks people to see your next post. It suits an
          account you post on often.
        </li>
        <li>
          <strong>Like:</strong> the smallest request. It suits a resource tied to one post.
        </li>
        <li>
          <strong>Email:</strong> gives you a list you can take anywhere. It asks for the most, so
          keep it for resources worth an address.
        </li>
      </ul>
      <p>You can ask for more than one, but every extra step gives people a reason to leave.</p>

      <h2>When to use one</h2>
      <p>
        Use a follow gate when the resource saves people real time and comes from the same subject
        as the rest of your posts. Someone who follows you for a video editing preset will want your
        next video editing post.
      </p>
      <p>
        Skip it when the resource is a short tip that fits in the post, or when people need it
        urgently. Then the gate costs you more goodwill than the follow is worth.
      </p>

      <h2>How to make a follow gate people don&rsquo;t mind</h2>
      <ul>
        <li>Show what is inside before you ask: a picture, a list or the first part.</li>
        <li>Ask for one thing, two at most.</li>
        <li>Say what happens next, in plain words.</li>
        <li>Deliver exactly what the post promised.</li>
        <li>Open the page on your phone, from the app you post on, before you share it.</li>
      </ul>

      <h2>How to set one up with Zippitry</h2>
      <ol>
        <li>Sign in with X or Google and pick your page&rsquo;s name.</li>
        <li>Create a resource and add your text, prompts or files.</li>
        <li>Choose which parts stay locked, and add a follow step for X or Instagram.</li>
        <li>Publish it and share the link, or add your post&rsquo;s link to the resource.</li>
      </ol>
      <p>
        With your post&rsquo;s link added, people can paste that link on your page and land on the
        right resource. Your visitors don&rsquo;t need a Zippitry account.
      </p>
    </ArticlePage>
  );
}
