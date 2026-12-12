/**
 * Constant EXTERNAL_URL_MAX_LENGTH
 *
 * @description
 * The longest address handed to the browser or the shell, in characters.
 *
 * @type {number}
 */
const EXTERNAL_URL_MAX_LENGTH: number = 8_192;

/**
 * Constant EXTERNAL_PROTOCOLS
 *
 * @description
 * The only schemes an address may use to leave the application: a web page over HTTPS and an
 * e-mail address. `http:`, `javascript:`, `data:`, `file:`, `cadenway:` and every other scheme
 * are refused.
 *
 * @type {ReadonlySet<string>}
 */
const EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'mailto:']);

/**
 * Constant MAILTO_FIELDS
 *
 * @description
 * The `mailto:` header fields kept (RFC 6068), compared without case: the recipients, the subject
 * and the body. Any other field, such as a mail client's `attach`, is dropped.
 *
 * @type {ReadonlySet<string>}
 */
const MAILTO_FIELDS: ReadonlySet<string> = new Set(['to', 'cc', 'bcc', 'subject', 'body']);

/**
 * Function mailtoFieldName
 *
 * @description
 * The lower-case name of one `name=value` field of a `mailto:` query.
 *
 * @param {string} field - The raw field.
 * @returns {string | null} The decoded name, or null when it does not decode.
 */
function mailtoFieldName(field: string): string | null {
  const raw: string = field.split('=', 1)[0] ?? '';
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Function keptMailtoQuery
 *
 * @description
 * The query of a `mailto:` address with only `to`, `cc`, `bcc`, `subject` and `body`, each field
 * kept as written so that its encoding (`%20`, never `+`) does not change.
 *
 * @param {string} search - The address's query, with its `?`, or empty.
 * @returns {string} The kept query, with its `?`, or empty.
 */
function keptMailtoQuery(search: string): string {
  const kept: string[] = search
    .slice(1)
    .split('&')
    .filter((field: string) => {
      const name: string | null = mailtoFieldName(field);
      return name !== null && MAILTO_FIELDS.has(name);
    });
  return kept.length === 0 ? '' : `?${kept.join('&')}`;
}

/**
 * Function externalUrlOf
 *
 * @description
 * Checks an address before it leaves the application: it must be absolute (a relative address
 * does not parse), use `https:` or `mailto:` and carry no credentials (`user:pass@`). A `mailto:`
 * address keeps only its `to`, `cc`, `bcc`, `subject` and `body` fields. The normalized address
 * must stay within `EXTERNAL_URL_MAX_LENGTH`, checked before and after parsing.
 *
 * @param {unknown} url - The address to check.
 * @returns {string | null} The normalized address, or null when it is refused.
 */
export function externalUrlOf(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > EXTERNAL_URL_MAX_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!EXTERNAL_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const href: string =
    parsed.protocol === 'mailto:'
      ? `mailto:${parsed.pathname}${keptMailtoQuery(parsed.search)}`
      : parsed.href;
  return href.length > EXTERNAL_URL_MAX_LENGTH ? null : href;
}
