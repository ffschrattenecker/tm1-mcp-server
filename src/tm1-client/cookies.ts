// Set-Cookie parsing shared by the TM1 login and the CAM passport exchange.

/** The `name=value` pairs a response's Set-Cookie headers set, attributes dropped. */
export function cookiePairs(response: Response): string[] {
  return response.headers
    .getSetCookie()
    .filter((raw) => !/;\s*Max-Age\s*=\s*0\b/i.test(raw))
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter((p) => {
      const eq = p.indexOf("=");
      return eq > 0 && p.slice(eq + 1) !== "";
    });
}

/** The value of the cookie `name` a response set, if any. */
export function cookieValue(
  response: Response,
  name: string,
): string | undefined {
  const prefix = `${name}=`;
  return cookiePairs(response)
    .find((p) => p.startsWith(prefix))
    ?.slice(prefix.length);
}
