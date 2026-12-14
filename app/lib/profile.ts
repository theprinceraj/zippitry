// Profile field rules, shared by onboarding and /settings.
export const DISPLAY_NAME_MAX = 80;
export const BIO_MAX = 280;

// Control and format characters (zero-width spaces, bidi overrides): invisible, and able to make
// one name look like another. The zero-width joiner and non-joiner stay: emoji such as 👩‍💻 and
// scripts such as Persian need them.
const INVISIBLE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}]/gu;

// A display name as stored: invisible characters removed, then trimmed.
export const cleanDisplayName = (name: string) => name.replace(INVISIBLE, "").trim();
