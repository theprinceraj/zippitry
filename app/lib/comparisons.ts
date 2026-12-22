// Zippitry next to other tools, for /compare and /compare/<slug> (#173). Every claim about another
// tool comes from that tool's own site, linked as its source and read on CHECKED_ON. When a feature
// is missing from its docs, say that we found none, not that it does not exist.
export const CHECKED_ON = "2026-12-22";

// The rows, in order.
export const TOPICS = [
  { key: "price", label: "Price" },
  { key: "fees", label: "Fees on sales" },
  { key: "giveaway", label: "Free files" },
  { key: "steps", label: "Before it opens, it can ask for" },
  { key: "emails", label: "Emails" },
  { key: "address", label: "Page address" },
  { key: "posts", label: "From a post to its resource" },
] as const;
export type Topic = (typeof TOPICS)[number]["key"];

export type Tool = {
  slug: string;
  name: string;
  // What it is, in one sentence.
  about: string;
  // The short answer to "which one?".
  answer: string;
  facts: Record<Topic, { text: string; sources: string[] }>;
  betterWhen: string[];
  zippitryWhen: string[];
};

// `host` is <root>.
export const zippitryFacts = (host: string): Record<Topic, string> => ({
  price:
    "Free forever. We keep your first 50 MB of files. Beyond that, you connect your own Cloudflare R2 storage: it needs a card, and Cloudflare bills you past its free allowance.",
  fees: "Zippitry has no store, so there are no sales or fees.",
  giveaway:
    "Yes. Up to 2 GB per file with your own R2 storage, 50 MB in total before that. Also prompts and guides that people read on the page.",
  steps:
    "A follow or like on X or Instagram, a subscribe or like on YouTube, or an email. One or several.",
  emails: "Collected by an email step. You can export them as CSV. Zippitry does not send emails.",
  address: `yourname.${host}. No custom domains.`,
  posts: "People paste the link of your X or Instagram post on your page and land on its resource.",
});

export const TOOLS: Tool[] = [
  {
    slug: "linktree",
    name: "Linktree",
    about: "Linktree is a link-in-bio page: one address that lists all your links.",
    answer:
      "Choose Linktree if you need one page for all your links. Choose Zippitry if you give resources away from your posts and want to ask for a follow, a like or an email before they open.",
    facts: {
      price: {
        text: "Free plan, then Starter, Pro and Premium. Prices depend on your region.",
        sources: ["https://linktr.ee/s/pricing"],
      },
      fees: {
        text: "0% to Linktree for customers who joined Pro or Premium from October 2026, plus payment processing. Older customers keep their earlier fees.",
        sources: ["https://linktr.ee/help/articles/11410206-about-transaction-processing-fees"],
      },
      giveaway: {
        text: "Yes, on any plan. Up to 100 MB per file and 1 GB per product.",
        sources: [
          "https://linktr.ee/help/articles/11126119-who-can-use-linktree-s-earn-features",
          "https://linktr.ee/help/articles/10631437-how-to-offer-digital-products-on-your-linktree",
        ],
      },
      steps: {
        text: "A name and an email for a free file. For a link: a subscription to your Linktree, a code or password, or a date of birth. We found no step for a social follow or like in its docs.",
        sources: [
          "https://linktr.ee/help/articles/10631437-how-to-offer-digital-products-on-your-linktree",
          "https://linktr.ee/help/articles/5983826-add-subscribe-lock-link",
          "https://linktr.ee/help/articles/5576271-lock-link-code-password",
          "https://linktr.ee/help/articles/5443080-add-age-lock-link",
        ],
      },
      emails: {
        text: "Collected on every plan. Its list of paid features puts CSV download under Pro and Premium.",
        sources: [
          "https://linktr.ee/s/pricing",
          "https://linktr.ee/help/en/articles/5434140-an-overview-of-paid-features-available-on-linktree",
        ],
      },
      address: {
        text: "linktr.ee/yourname. No custom domains.",
        sources: [
          "https://linktr.ee/help/articles/6571689-can-i-change-the-linktree-url-to-a-custom-domain",
        ],
      },
      posts: {
        text: "We found no way to look up a resource by its post's link. It can reply to Instagram comments and messages automatically.",
        sources: [
          "https://linktr.ee/help/en/articles/5434140-an-overview-of-paid-features-available-on-linktree",
        ],
      },
    },
    betterWhen: [
      "You want one page that lists your shop, videos, podcast and everything else.",
      "You sell downloads, a course or bookings from the same page.",
      "You want to schedule social posts in the same tool.",
    ],
    zippitryWhen: [
      "Each post has its own resource, and people should land on the right one.",
      "You want to ask for a follow, a like or a subscribe, not only an email.",
      "You give away prompts and guides that people read on the page.",
    ],
  },
  {
    slug: "beacons",
    name: "Beacons",
    about: "Beacons is a link-in-bio page with a store, email sending and tools for brand deals.",
    answer:
      "Choose Beacons if you sell products, send emails or work with brands. Choose Zippitry if you give resources away and want to ask for a follow, a like or an email before they open.",
    facts: {
      price: {
        text: "Free plan. Paid plans cost $10, $30 and $100 a month.",
        sources: ["https://beacons.ai/i/pricing"],
      },
      fees: {
        text: "9% on the Free and Creator plans, 0% on Creator Plus and Creator Max. Payment processing may be added.",
        sources: ["https://beacons.ai/i/pricing"],
      },
      giveaway: {
        text: "Yes, as a $0 item in your store.",
        sources: ["https://help.beacons.ai/en/articles/4699009"],
      },
      steps: {
        text: "A password or an age check on a link, or contact details for a free product. We found no step for a social follow or like in its docs.",
        sources: [
          "https://beacons.ai/i/whats-new",
          "https://beacons.ai/i/blog/unlocking-success-your-guide-to-crafting-powerful-lead-magnets",
        ],
      },
      emails: {
        text: "Collected, exported and sent on every plan. The free plan sends 50 emails a month.",
        sources: ["https://beacons.ai/i/pricing"],
      },
      address: {
        text: "A custom domain comes with the paid plans.",
        sources: ["https://beacons.ai/i/pricing"],
      },
      posts: {
        text: "We found no way to look up a resource by its post's link. It can send a link by Instagram message when someone comments a keyword.",
        sources: ["https://beacons.ai/i/pricing"],
      },
    },
    betterWhen: [
      "You sell digital products or courses.",
      "You want to send emails to your list from the same tool.",
      "You need a media kit, invoices or help reaching brands.",
    ],
    zippitryWhen: [
      "You give resources away and don't need a store.",
      "You want to ask for a follow, a like or a subscribe, not only contact details.",
      "You want people to find a resource with the link of the post they saw.",
    ],
  },
  {
    slug: "stan-store",
    name: "Stan",
    about: "Stan is a store for creators who sell downloads, courses, calls and memberships.",
    answer:
      "Choose Stan if you sell to your audience and want to pay no platform fee. Choose Zippitry if you give resources away and don't want a monthly bill.",
    facts: {
      price: {
        text: "$29, $99 or $299 a month. No free plan; the trial lasts 14 days.",
        sources: [
          "https://help.stan.store/article/31-creator-vs-creator-pro",
          "https://stan.store/",
        ],
      },
      fees: {
        text: "0% to Stan on every plan. Payment processing is added.",
        sources: ["https://stan.store/"],
      },
      giveaway: {
        text: "Yes, as a lead magnet. Stan recommends files under 500 MB for these.",
        sources: ["https://help.stan.store/article/13-collect-emails-applications-product"],
      },
      steps: {
        text: "A name and an email, plus fields you add, such as a phone number. We found no step for a social follow or like in its docs.",
        sources: ["https://help.stan.store/article/13-collect-emails-applications-product"],
      },
      emails: {
        text: "Collected on every plan. Email broadcasts and flows start with the $99 plan.",
        sources: ["https://help.stan.store/article/31-creator-vs-creator-pro"],
      },
      address: {
        text: "stan.store/yourname. A custom domain comes with the $299 plan only.",
        sources: ["https://help.stan.store/article/31-creator-vs-creator-pro"],
      },
      posts: {
        text: "We found no way to look up a resource by its post's link. It can reply to Instagram comments with a message.",
        sources: ["https://help.stan.store/article/31-creator-vs-creator-pro"],
      },
    },
    betterWhen: [
      "You sell courses, calls, memberships or downloads.",
      "You want a booking calendar and a community in the same place.",
      "You earn enough from your audience that a monthly plan pays for itself.",
    ],
    zippitryWhen: [
      "What you share is free, so a paid plan makes little sense.",
      "You want to grow a following first and sell later.",
      "You want to ask for a follow, a like or a subscribe, not only an email.",
    ],
  },
  {
    slug: "gumroad",
    name: "Gumroad",
    about: "Gumroad is a store and marketplace for digital products.",
    answer:
      "Choose Gumroad if you want to sell digital products and have sales tax handled for you. Choose Zippitry if you give resources away and want to ask for a follow, a like or an email before they open.",
    facts: {
      price: {
        text: "No monthly cost. You pay when you sell.",
        sources: ["https://gumroad.com/pricing"],
      },
      fees: {
        text: "10% + $0.50 per direct sale, or 5% + $0.50 after $20,000 of sales in a month, plus card processing. 30% on marketplace sales, processing included.",
        sources: ["https://gumroad.com/help/article/66-gumroads-fees"],
      },
      giveaway: {
        text: "Yes, as a $0 product. Its files can total 250 MB.",
        sources: ["https://gumroad.com/help/article/289-file-size-limits-on-gumroad"],
      },
      steps: {
        text: "An email at checkout. We found no step for a social follow or like in its docs.",
        sources: ["https://gumroad.com/help/article/282-how-do-purchases-work-for-my-customers"],
      },
      emails: {
        text: "Collected, with a CSV export. You can send emails once you have earned $100 and been paid out.",
        sources: ["https://gumroad.com/help/article/170-audience"],
      },
      address: {
        text: "yourname.gumroad.com, or a custom domain.",
        sources: ["https://gumroad.com/help/article/153-setting-up-a-custom-domain"],
      },
      posts: {
        text: "We found no way to look up a resource by its post's link.",
        sources: ["https://gumroad.com/help/article/170-audience"],
      },
    },
    betterWhen: [
      "You sell digital products, now or soon.",
      "You want sales tax collected and paid for you worldwide.",
      "You want to be found by buyers on a marketplace.",
    ],
    zippitryWhen: [
      "Your resources are free, and a checkout would only get in the way.",
      "You want to ask for a follow, a like or a subscribe, not only an email.",
      "You give away prompts and guides that people read on the page.",
    ],
  },
];

export const comparePath = (slug: string) => `/compare/${slug}`;
export const compareTitle = (tool: Tool) => `Zippitry or ${tool.name}?`;
