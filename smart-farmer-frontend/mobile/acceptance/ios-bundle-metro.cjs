// Used only by the immutable iOS acceptance checkout. Expo's native launcher
// needs the MIME type before requesting the actual JavaScript/Hermes bytes:
// it probes the bundle URL with a HEAD request that gives up after 10 seconds,
// while Metro's own HEAD builds the bundle first (4 to 12 seconds on a loaded
// hosted runner, run 49034318880). Answer that HEAD at once from the last
// successful GET of the exact warmed bundle URL.
//
// React Native fetches the bundle with `Accept: multipart/mixed`, so Metro
// answers the app's GET as `multipart/mixed` even though the bytes are the same
// JavaScript. The first version of this shortcut forgot the JavaScript MIME type
// after that response, so every launcher HEAD after the first app launch paid
// for a build again. A successful multipart GET keeps the remembered type; only
// a failed GET of the exact bundle clears it.
const exactBundle = process.env.ONESA_IOS_ACCEPTANCE_BUNDLE_PATH;
const JAVASCRIPT = /^(?:text|application)\/javascript(?:;|$)/i;
const MULTIPART = /^multipart\/mixed(?:;|$)/i;

function rememberedType(previous, statusCode, mime) {
  if (statusCode !== 200 || typeof mime !== 'string') return undefined;
  if (JAVASCRIPT.test(mime)) return mime;
  if (MULTIPART.test(mime)) return previous;
  return undefined;
}

function enhanceMiddleware(metro) {
  let contentType;
  return (request, response, next) => {
    if (request.url === exactBundle && request.method === 'HEAD' && contentType) {
      response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    if (request.url === exactBundle && request.method === 'GET') {
      response.once('finish', () => {
        contentType = rememberedType(contentType, response.statusCode, response.getHeader('Content-Type'));
      });
    }
    return metro(request, response, next);
  };
}

module.exports = { server: { enhanceMiddleware }, enhanceMiddleware, rememberedType };
