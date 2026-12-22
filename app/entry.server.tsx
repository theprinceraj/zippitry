// React Router's default entry for Workers (@react-router/dev, entry.server.web.tsx), revealed
// only so that errors go through logError and inline scripts carry the page policy's nonce. Compare with it when upgrading React Router.
import { isbot } from "isbot";
import { renderToReadableStream } from "react-dom/server";
import {
  type EntryContext,
  type HandleErrorFunction,
  isRouteErrorResponse,
  type RouterContextProvider,
  ServerRouter,
} from "react-router";

import { nonceContext } from "~/server/csp";
import { keepRequestId, logError } from "~/server/log";

export const streamTimeout = 5_000;

function report(error: unknown, request: Request) {
  // A visitor who left, and answers thrown on purpose (404, 451), are not errors.
  if (request.signal.aborted || error instanceof Response || isRouteErrorResponse(error)) return;
  logError("unhandled error", error, {
    method: request.method,
    path: new URL(request.url).pathname,
  });
}

// Every error a loader, action or render throws, except those after the shell (onError below).
export const handleError: HandleErrorFunction = (error, { request }) => report(error, request);

export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: Readonly<RouterContextProvider>,
) {
  // https://httpwg.org/specs/rfc9110.html#HEAD
  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, { status: responseStatusCode, headers: responseHeaders });
  }

  let shellRendered = false;
  const reportLate = keepRequestId((error: unknown) => report(error, request));
  const userAgent = request.headers.get("user-agent");

  // For React Router's inline scripts, and those React streams later content with.
  const nonce = loadContext.get(nonceContext);
  const body = await renderToReadableStream(
    <ServerRouter context={routerContext} url={request.url} nonce={nonce} />,
    {
      nonce,
      signal: AbortSignal.timeout(streamTimeout + 1000),
      onError(error: unknown) {
        responseStatusCode = 500;
        // Errors before the shell reject this function and reach handleError.
        if (shellRendered) reportLate(error);
      },
    },
  );
  shellRendered = true;

  // Bots and SPA Mode renders get the whole page at once.
  if ((userAgent && isbot(userAgent)) || routerContext.isSpaMode) {
    await body.allReady;
  }

  responseHeaders.set("Content-Type", "text/html");
  return new Response(body, { headers: responseHeaders, status: responseStatusCode });
}
