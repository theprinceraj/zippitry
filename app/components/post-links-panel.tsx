import { Form } from "react-router";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import type { PostPlatform } from "~/lib/post-url";

export const PLATFORM_LABELS: Record<PostPlatform, string> = {
  x: "X",
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
};

export type PostLink = { id: string; platform: PostPlatform; url: string };

// The social posts that point to this resource (SPEC §7 "paste the post link"). Plain forms,
// so it works without JS.
export function PostLinksPanel({ posts, error }: { posts: PostLink[]; error?: string }) {
  return (
    <section aria-labelledby="posts-heading" className="grid grid-cols-1 gap-3">
      <h2 id="posts-heading" className="text-lg font-semibold tracking-tight">
        Post links
      </h2>
      <p className="text-sm text-muted">
        Link the X, Instagram, TikTok or YouTube posts that send people here, so a visitor who
        pastes a post link lands on this resource.
      </p>
      {posts.length > 0 && (
        <ul className="divide-y divide-border">
          {posts.map((post) => (
            <li key={post.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="min-w-0 truncate">
                <span className="font-medium">{PLATFORM_LABELS[post.platform]}</span>{" "}
                <a
                  href={post.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted underline underline-offset-4 hover:text-ink"
                >
                  {post.url}
                </a>
              </span>
              <Form method="post">
                <input type="hidden" name="intent" value="remove-post" />
                <input type="hidden" name="post" value={post.id} />
                <Button type="submit" variant="ghost" size="sm">
                  Remove
                </Button>
              </Form>
            </li>
          ))}
        </ul>
      )}
      <Form method="post" className="flex items-start gap-3">
        <input type="hidden" name="intent" value="add-post" />
        <div className="min-w-0 flex-1">
          <Input
            label="Post link"
            name="url"
            type="url"
            error={error}
            hint="The https:// link of a post on X, Instagram, TikTok or YouTube."
            required
            autoCapitalize="none"
            spellCheck={false}
          />
        </div>
        <Button type="submit" variant="secondary" className="mt-6.5">
          Add
        </Button>
      </Form>
    </section>
  );
}
