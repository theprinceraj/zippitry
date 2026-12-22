import { ArticlePage } from "~/components/article-page";
import { findArticle } from "~/lib/articles";
import { articleMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/share-a-free-resource-from-a-post";

const article = findArticle("share-a-free-resource-from-a-post");

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return articleMeta(article, loaderData);
}

export default function ShareFromAPost({ loaderData }: Route.ComponentProps) {
  return (
    <ArticlePage article={article} signInUrl={loaderData.signIn}>
      <p>
        Give each resource its own page, then lead people from the post to that page. On X, put the
        link in the post or a reply. On Instagram, point people to the link in your bio, to a story
        with a link, or to a page where they can find the resource by the post they saw.
      </p>

      <h2>Why one link for everything stops working</h2>
      <p>
        One resource and one link in your bio is simple. After ten posts, the person who wants the
        file from last month&rsquo;s reel has to search a long list, and many will give up. The more
        you share, the more it matters that each post leads to its own resource.
      </p>

      <h2>Ways to get from a post to a resource</h2>
      <ul>
        <li>
          <strong>A link in the post:</strong> the shortest way, and it works on X. X shortens each
          link and{" "}
          <a href="https://docs.x.com/fundamentals/counting-characters">
            counts it as 23 characters
          </a>
          , whatever its length.
        </li>
        <li>
          <strong>A link in a story:</strong> Instagram{" "}
          <a href="https://about.instagram.com/blog/announcements/expanding-sharing-links-in-stories-to-everyone">
            opened links in stories to everyone
          </a>{" "}
          in 2021. Save the story as a highlight to keep it on your profile.
        </li>
        <li>
          <strong>The link in your bio:</strong> always there, but the same for every post. Say in
          the caption what to look for on the page.
        </li>
        <li>
          <strong>The post&rsquo;s own link:</strong> people copy the link of your post, paste it on
          your page and get the resource that goes with it. Zippitry works this way.
        </li>
      </ul>

      <h2>Write the post so people know what to do</h2>
      <ol>
        <li>Show the result first, so people want the resource.</li>
        <li>
          Name it. &ldquo;The hook list&rdquo; is easier to look for than &ldquo;the file&rdquo;.
        </li>
        <li>Give one instruction, such as &ldquo;The hook list is on the page in my bio&rdquo;.</li>
        <li>Say what you ask for in return, so the page is no surprise.</li>
      </ol>

      <h2>Check it on a phone</h2>
      <p>
        People often open links inside the app they are scrolling in, not in their usual browser.
        Open your page that way before you post. Read it, open the resource and save the file.
      </p>

      <h2>How to do it with Zippitry</h2>
      <ol>
        <li>Create a resource and publish it.</li>
        <li>Add the link of your X or Instagram post to that resource.</li>
        <li>Put your Zippitry page in your bio.</li>
        <li>In the post, tell people to copy its link and paste it on your page.</li>
      </ol>
      <p>The resource also has its own link, for the places where you can share one directly.</p>
    </ArticlePage>
  );
}
