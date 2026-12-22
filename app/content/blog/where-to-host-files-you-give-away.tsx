import { ArticlePage } from "~/components/article-page";
import { findArticle } from "~/lib/articles";
import { articleMeta } from "~/lib/marketing-meta";
import { marketingLoader } from "~/server/marketing";

import type { Route } from "./+types/where-to-host-files-you-give-away";

const article = findArticle("where-to-host-files-you-give-away");

export function loader(args: Route.LoaderArgs) {
  return marketingLoader(args);
}

export function meta({ loaderData }: Route.MetaArgs) {
  return articleMeta(article, loaderData);
}

export default function WhereToHostFiles({ loaderData }: Route.ComponentProps) {
  return (
    <ArticlePage article={article} signInUrl={loaderData.signIn}>
      <p>
        For a few people, a shared folder in the drive you already use is enough. For a public
        giveaway, use a store that accepts free products or storage made for downloads. Compare the
        file size limit, what downloads cost and who controls the files.
      </p>

      <h2>What to compare</h2>
      <ul>
        <li>
          <strong>File size:</strong> video, sample packs and 3D files pass 100 MB quickly.
        </li>
        <li>
          <strong>Download cost:</strong> some storage charges for every gigabyte that people
          download. One popular post can then cost you money.
        </li>
        <li>
          <strong>Control:</strong> if you stop using a tool, can you keep the files and their
          links?
        </li>
        <li>
          <strong>What people see:</strong> a page with a description, or a bare folder that asks
          them to sign in.
        </li>
      </ul>

      <h2>A shared drive</h2>
      <p>
        It is quick and you may already have one. But you can&rsquo;t ask for anything in return,
        and anyone with the link can pass it on. Before you post the link, open it in a private
        window to see what strangers see.
      </p>

      <h2>A store with a free product</h2>
      <p>
        Stores let you list a product at $0 and usually ask for an email. Look at the limits for
        free products, which can be lower than for paid ones. On Gumroad, for example, the files of
        a free product{" "}
        <a href="https://gumroad.com/help/article/289-file-size-limits-on-gumroad">
          can total 250 MB
        </a>
        . Linktree allows{" "}
        <a href="https://linktr.ee/help/articles/10631437-how-to-offer-digital-products-on-your-linktree">
          100 MB per file
        </a>
        .
      </p>

      <h2>Your own storage</h2>
      <p>
        Object storage holds files of almost any size, and they stay in your account. Cloudflare R2
        suits giveaways because it{" "}
        <a href="https://developers.cloudflare.com/r2/pricing/">
          does not charge for downloads by size
        </a>
        . As of 22 December 2026 its free allowance each month is 10 GB of storage, 1 million writes
        and 10 million reads. Beyond that, Cloudflare bills you. Storage alone has no page, so you
        need something in front of it.
      </p>

      <h2>How Zippitry does it</h2>
      <p>
        You start with 50 MB of trial storage. When you connect your Cloudflare account, your files
        move to your own R2 bucket and new ones go there too. A file can be up to 2 GB. People get a
        page with your text and pictures, and you choose what it asks for before the files open.
        Zippitry is free forever; Cloudflare asks for a card to turn R2 on and bills you directly if
        you pass its free allowance.
      </p>
    </ArticlePage>
  );
}
