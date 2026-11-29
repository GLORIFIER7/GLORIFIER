const isValidOrigin = (request: Request): boolean => {
  try {
    const requestUrl = new URL(request.url);
    const hostHeader = request.headers.get('host');
    if (hostHeader !== null) {
      if (!hostHeader || /[\s\\/?#@%,]/u.test(hostHeader)) return false;
      // The HTTP authority must agree with the URL Cloudflare routed. Otherwise
      // an attacker can pair a hostile Host and Origin and make both compare
      // equal while rebinding the endpoint's authority.
      const headerUrl = new URL(`${requestUrl.protocol}//${hostHeader}`);
      if (headerUrl.username || headerUrl.password || headerUrl.pathname !== '/' ||
          headerUrl.search || headerUrl.hash || headerUrl.host !== requestUrl.host) {
        return false;
      }
    }

    const origin = request.headers.get('origin');
    if (origin === null) return true;
    // Origin is a serialized origin, not a navigable URL. Reject syntax
    // that URL normalization would otherwise silently discard or decode.
    if (!/^https?:\/\/[^\s\\/?#@%,]+$/u.test(origin)) return false;
    const parsedOrigin = new URL(origin);
    return !parsedOrigin.username && !parsedOrigin.password &&
      parsedOrigin.origin === requestUrl.origin;
  } catch {
    return false;
  }
};
