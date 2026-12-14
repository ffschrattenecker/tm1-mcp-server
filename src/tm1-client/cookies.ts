// Set-Cookie parsing shared by the TM1 login and the CAM passport exchange.

/** The `name=value` pairs a response's Set-Cookie headers set, attributes dropped. */
export function cookiePairs(response: Response): string[] {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]?.trim() ?? "")
    .filter((p) => p.includes("="));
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
