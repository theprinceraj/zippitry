// A page with its random script nonce (app/server/csp.ts) blanked, to compare whole pages.
export const withoutNonce = (html: string) => html.replaceAll(/ nonce="[^"]+"/g, ' nonce=""');
