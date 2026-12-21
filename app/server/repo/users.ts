// Sign-in accounts (SPEC §5): a `users` row per person, one `auth_accounts` row per provider
// identity. Shared by every provider's callback. Not tenant data: users exist before a workspace.
import { and, desc, eq, isNull } from "drizzle-orm";

import type { Db } from "../db/client";
import { uuidv7 } from "../db/ids";
import { type AUTH_PROVIDERS, authAccounts, users } from "../db/schema";
import { captureMilestone } from "../posthog";

export type ProviderProfile = {
  provider: (typeof AUTH_PROVIDERS)[number];
  providerUserId: string;
  username?: string | null;
  // Only a provider-verified address; X gives none.
  email?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
};

// The provider identity is already linked to a different user than the signed-in one.
export class AccountLinkedElsewhereError extends Error {
  constructor() {
    super("This provider account belongs to another user");
  }
}

// A concurrent sign-in kept colliding with this one on a unique index.
export class SignInConflictError extends Error {
  constructor(cause: unknown) {
    super("Sign-in collided with a concurrent sign-in", { cause });
  }
}

// D1 reports "UNIQUE constraint failed"; Drizzle may wrap it in `cause`.
function isUniqueViolation(error: unknown): boolean {
  for (let e = error; e instanceof Error; e = e.cause) {
    if (e.message.includes("UNIQUE constraint failed")) return true;
  }
  return false;
}

const activeUser = (email: string) => and(eq(users.email, email), isNull(users.deletedAt));

// Returns the id of the user to sign in. A known provider identity signs in its user; an unknown
// one is linked to `currentUserId` when someone is signed in, otherwise it gets a new user.
// Never links by email: X has none, and an email match is not proof it is the same person.
// A unique-index collision (two callbacks at once) is retried once, which then finds the row the
// other request wrote.
export async function signInWithProvider(
  db: Db,
  profile: ProviderProfile,
  currentUserId?: string | null,
): Promise<string> {
  try {
    return await findOrLink(db, profile, currentUserId);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    try {
      return await findOrLink(db, profile, currentUserId);
    } catch (retryError) {
      throw isUniqueViolation(retryError) ? new SignInConflictError(retryError) : retryError;
    }
  }
}

async function findOrLink(
  db: Db,
  profile: ProviderProfile,
  currentUserId?: string | null,
): Promise<string> {
  const [existing] = await db
    .select({ id: authAccounts.id, userId: authAccounts.userId, username: authAccounts.username })
    .from(authAccounts)
    .innerJoin(users, and(eq(users.id, authAccounts.userId), isNull(users.deletedAt)))
    .where(
      and(
        eq(authAccounts.provider, profile.provider),
        eq(authAccounts.providerUserId, profile.providerUserId),
        isNull(authAccounts.deletedAt),
      ),
    );

  const username = profile.username ?? null;
  if (existing) {
    if (currentUserId && existing.userId !== currentUserId) throw new AccountLinkedElsewhereError();
    // X usernames can change; keep ours current.
    if (existing.username !== username) {
      await db.update(authAccounts).set({ username }).where(eq(authAccounts.id, existing.id));
    }
    return existing.userId;
  }

  const account = {
    provider: profile.provider,
    providerUserId: profile.providerUserId,
    username,
  };
  if (currentUserId) {
    await db.insert(authAccounts).values({ ...account, userId: currentUserId });
    return currentUserId;
  }

  // Emails are unique among live users; a taken one is left off rather than merging accounts.
  let email = profile.email ?? null;
  if (email && (await db.select({ id: users.id }).from(users).where(activeUser(email))).length) {
    email = null;
  }
  const userId = uuidv7();
  await db.batch([
    db.insert(users).values({
      id: userId,
      email,
      name: profile.name ?? null,
      avatarUrl: profile.avatarUrl ?? null,
    }),
    db.insert(authAccounts).values({ ...account, userId }),
  ]);
  captureMilestone(userId, "signed_up", { provider: profile.provider });
  return userId;
}

// /_dev/login only: a user without provider accounts, keyed by a fake `.invalid` email.
export async function findOrCreateDevUser(db: Db, name: string): Promise<string> {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "test";
  const email = `${slug}@dev.invalid`;
  const [found] = await db.select({ id: users.id }).from(users).where(activeUser(email));
  if (found) return found.id;
  const [created] = await db.insert(users).values({ email, name }).returning({ id: users.id });
  return created.id;
}

// The user's linked X username, if any: onboarding suggests a handle from it.
export async function findXUsername(db: Db, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ username: authAccounts.username })
    .from(authAccounts)
    .where(
      and(
        eq(authAccounts.userId, userId),
        eq(authAccounts.provider, "x"),
        isNull(authAccounts.deletedAt),
      ),
    )
    // One live X account per user is the norm; if there are more, the newest wins.
    .orderBy(desc(authAccounts.createdAt))
    .limit(1);
  return row?.username ?? null;
}
