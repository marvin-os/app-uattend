"use strict";

/**
 * VENDORED COPY — do not edit here except to mirror a core change.
 * Origin: marvin-os/marvin, services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js
 * at commit 26d1f8a5b010d36891069d9e062bd50642c3f345 (origin/development, the base of branch
 * feat/declared-source-post-body-windows).
 *
 * PLUS a minimal, clearly marked extension (search for "POST-BODY-WINDOWS") that
 * mirrors the keys the core PR on feat/declared-source-post-body-windows adds:
 *   - `method` ("GET" | "POST") on $.defaults and per resource;
 *   - `body` (JSON template; placeholders {fields.*}, {config.*}, {parent.<field>},
 *     {window.start}, {window.end}, {run.today}) on $.defaults and per resource,
 *     POST only, never a sensitive recipe field;
 *   - `pagination.in` ("query" | "body"; never "body" for style "link");
 *   - `incremental.range` {startParam, endParam, format, in, maxSpanDays, historyStartDays}
 *     as an alternative to the single `param`, and format "date" (yyyy-mm-dd);
 *   - a fan-out child may carry {parent.<field>} in its body instead of its path.
 * Once that PR merges, re-vendor the upstream file verbatim below this header
 * (dropping the extension) and bump the commit.
 *
 * Used by scripts/validate.js and tests/ to validate sources/uattend/marvinos-source.json
 * exactly as Apollo does at release ingestion (app-bundle-ingestion.js checkSourceDeclarations).
 */


/**
 * Declared data source validator. An app bundle declares a REST warehouse sync
 * in sources/<source>/marvinos-source.json; this module is the single check
 * Apollo runs (seed + bundle ingestion) before the declaration is stored.
 * Dependency-free, in the style of connection-recipe-schema.js. The
 * vocabulary is closed: any unknown key is an error.
 */

const crypto = require("crypto");

const SOURCE_DECLARATION_FILENAME = "marvinos-source.json";
const SOURCE_DECLARATION_VERSION = 1;

const DECLARED_CAPABILITIES = Object.freeze({
  scheduledSnapshots: true,
  changeFeed: false,
  checkpointRecovery: false,
});

const MAX_RESOURCES = 200;
const MAX_IN_FLIGHT = 4;

// app slug == connectionProviderKey (kebab-case, as every app slug and recipe
// providerKey). `source` is a warehouse source name: it becomes the BigQuery
// dataset `t_<org>_<source>`, so letters, digits and underscore only — no
// hyphen. The two meet through `warehouseSourceName`: an app's one-and-only
// source is conventionally its slug with hyphens as underscores
// (`my-app` → `my_app`); a second source on the same provider
// takes another warehouse-safe name.
const SOURCE_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const PROVIDER_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The warehouse source name an app slug maps to: hyphens become underscores. */
function warehouseSourceName(appSlug) {
  return String(appSlug).replace(/-/g, "_");
}
const NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const REFERENCE_PATTERN = /^(fields|config)\.([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const PLACEHOLDER_PATTERN = /\{([^{}]*)\}/g;
// The one placeholder that names the `hosts` map rather than a recipe field.
const HOSTS_PLACEHOLDER = "{hosts}";
const HOST_KEY_PATTERN = /^[a-z0-9_-]+$/;
const POINTER_PATTERN = /^(\/[^/]*)*$/;
const HEADER_PATTERN = /^[A-Za-z0-9-]+$/;
const PARAM_PATTERN = /^[A-Za-z0-9_.\-[\]]+$/;
// RFC 6749 §3.3: space-separated scope tokens of printable ASCII minus `"` and `\`.
const SCOPE_PATTERN =
  /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/;

// Every scheme's keys are field references except where a scheme lists
// `plain` (literal strings) or `optional` keys.
const AUTH_SHAPES = {
  basic: { required: ["username", "password"] },
  bearer: { required: ["token"] },
  header: { required: ["name", "value"], plain: ["name"] },
  query: { required: ["name", "value"], plain: ["name"] },
  // The worker POSTs `grant_type=client_credentials` with the two references
  // (and `scope`) as a form body to `tokenUrl`, then sends the `access_token`
  // as a bearer on every resource request, re-exchanging before it expires.
  oauth2_client_credentials: {
    required: ["tokenUrl", "clientId", "clientSecret"],
    optional: ["scope"],
    plain: ["tokenUrl", "scope"],
  },
};
const PAGINATION_STYLES = {
  page: {
    required: ["pageParam", "sizeParam", "size"],
    optional: ["firstPage"],
  },
  offset: { required: ["offsetParam", "limitParam", "size"], optional: [] },
  cursor: {
    required: ["cursorParam", "cursorAt"],
    optional: ["sizeParam", "size"],
  },
  link: { required: [], optional: ["sizeParam", "size"] },
};
const END_KEYS = ["header", "totalHeader", "hasMoreAt", "lastPageAt"];
// POST-BODY-WINDOWS: "date" (yyyy-mm-dd) joins the window formats.
const INCREMENTAL_FORMATS = ["iso8601", "unix", "date"];
// POST-BODY-WINDOWS: request method, where pagination / window params go,
// the runtime placeholders a body or query string may carry, and the keys of
// the date-range form of `incremental`.
const METHODS = ["GET", "POST"];
const PARAM_PLACEMENTS = ["query", "body"];
const RUNTIME_PLACEHOLDERS = ["window.start", "window.end", "run.today"];
const RANGE_KEYS = [
  "startParam",
  "endParam",
  "format",
  "in",
  "maxSpanDays",
  "historyStartDays",
];
const MAX_BODY_DEPTH = 4;
// What a resource's response (or its `recordsAt` target) is: a record array,
// or on a fan-out child one record per parent (`object`).
const SHAPES = ["array", "object"];
// A composite `primaryKey` lists this many fields (the worker's
// records.resource_key bounds).
const MIN_KEY_FIELDS = 2;
const MAX_KEY_FIELDS = 8;
// `responseStatus.ok` / `responseStatus.retry.values` list at most this many
// JSON scalars.
const MAX_STATUS_VALUES = 16;

const isObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;
const isFieldName = (v) => typeof v === "string" && v.length > 0;

function checkKeys(value, allowed, path, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key}: unknown key`);
  }
}

// The field name an OAuth connection's access token is served under
// (`connection:<id>:token` — connection-health OAUTH_TOKEN_FIELD; the
// credential route discovers every `connection:<id>:<field>` row by name).
const OAUTH_TOKEN_FIELD = "token";

/**
 * The recipe fields a declaration may reference: every method's when the
 * declaration is bound to no method, else exactly the named method's (a
 * reference to another method's field is an error — the connection that
 * method made would not carry it). An `oauth2` / `mcp_oauth` method carries
 * no authored fields but its connection DOES hold the access token, served as
 * the sensitive field `token` — declared sources use
 * `auth: { scheme: "bearer", token: "fields.token" }`
 * (app-declared-oauth-provider-4e8b21d7, Phase 0b).
 */
function recipeFieldMap(recipe, authMethod) {
  const fields = new Map();
  const methods = Array.isArray(recipe?.methods) ? recipe.methods : [];
  const scoped =
    authMethod === undefined
      ? methods
      : methods.filter((method) => method?.id === authMethod);
  for (const method of scoped) {
    if (method?.authType === "oauth2" || method?.authType === "mcp_oauth") {
      fields.set(OAUTH_TOKEN_FIELD, { sensitive: true });
    }
    for (const field of Array.isArray(method?.fields) ? method.fields : []) {
      if (!field || typeof field.name !== "string") continue;
      // A name shared by several methods is sensitive if any method says so.
      const sensitive =
        field.sensitive === true || fields.get(field.name)?.sensitive === true;
      fields.set(field.name, { sensitive });
    }
  }
  // Named in the "does not exist" error so the author sees which method the
  // reference was checked against.
  fields.scope = authMethod;
  return fields;
}

/**
 * Resolve a `fields.<name>` / `config.<name>` reference. `config.<name>` names
 * a non-sensitive recipe field; `fields.<name>` may be any recipe field unless
 * `nonSensitiveOnly` is set (URL placeholders).
 */
function checkReference(ref, fields, path, errors, { nonSensitiveOnly }) {
  const match = typeof ref === "string" ? REFERENCE_PATTERN.exec(ref) : null;
  if (!match) {
    errors.push(`${path}: "${ref}" must be fields.<name> or config.<name>`);
    return;
  }
  const [, kind, name] = match;
  const field = fields.get(name);
  if (!field) {
    errors.push(
      fields.scope
        ? `${path}: ${ref} does not exist in method "${fields.scope}" of the connection recipe`
        : `${path}: ${ref} does not exist in the connection recipe`,
    );
    return;
  }
  if (kind === "config" && field.sensitive) {
    errors.push(`${path}: ${ref} names a sensitive recipe field`);
  } else if (nonSensitiveOnly && field.sensitive) {
    errors.push(
      `${path}: ${ref} is a sensitive recipe field and cannot appear in a URL`,
    );
  }
}

/** The host and path of an https URL, or null when it is not one. */
function splitHttpsUrl(url) {
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  const rest = url.slice("https://".length);
  const slash = rest.indexOf("/");
  return {
    host: slash === -1 ? rest : rest.slice(0, slash),
    path: slash === -1 ? "" : rest.slice(slash),
  };
}

/**
 * `hosts`: a closed map from one non-sensitive connection field's value to a
 * literal hostname, for providers whose environment is an enum rather than
 * a host (Paylocity's `environment`: production | sandbox). `{hosts}` in the
 * `baseUrl` / `tokenUrl` host position reads it. The worker takes `default`
 * when the field is blank or missing and refuses any other value that is not
 * a key (`declared_invalid_credential`).
 */
function validateHosts(hosts, fields, errors) {
  const path = "$.hosts";
  if (!isObject(hosts)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(hosts, ["by", "default", "values"], path, errors);
  checkReference(hosts.by, fields, `${path}.by`, errors, {
    nonSensitiveOnly: true,
  });
  if (!isObject(hosts.values) || Object.keys(hosts.values).length === 0) {
    errors.push(`${path}.values: must be a non-empty object of hostnames`);
  } else {
    for (const [key, value] of Object.entries(hosts.values)) {
      if (!HOST_KEY_PATTERN.test(key))
        errors.push(
          `${path}.values.${key}: key must match ${HOST_KEY_PATTERN}`,
        );
      if (typeof value !== "string" || !HOSTNAME_PATTERN.test(value))
        errors.push(
          `${path}.values.${key}: must be a hostname (no scheme, port, path or placeholder)`,
        );
    }
  }
  if (
    typeof hosts.default !== "string" ||
    !isObject(hosts.values) ||
    !Object.hasOwn(hosts.values, hosts.default)
  )
    errors.push(`${path}.default: must be one of the $.hosts.values keys`);
}

function validateBaseUrl(baseUrl, fields, hasHosts, errors) {
  const path = "$.baseUrl";
  const parts = splitHttpsUrl(baseUrl);
  if (parts === null) {
    errors.push(`${path}: must be a string starting with https://`);
    return;
  }
  const { host, path: urlPath } = parts;
  if (host.length === 0) {
    errors.push(`${path}: host is required`);
    return;
  }
  const hostPlaceholders = [...host.matchAll(PLACEHOLDER_PATTERN)];
  if (host === HOSTS_PLACEHOLDER) {
    if (!hasHosts)
      errors.push(`${path}: {hosts} needs a $.hosts map in this declaration`);
  } else if (hostPlaceholders.length > 0) {
    if (hostPlaceholders.length > 1 || hostPlaceholders[0][0] !== host) {
      errors.push(
        `${path}: the host must be a fixed hostname, {hosts}, or exactly one {config.<field>} / {fields.<field>} placeholder`,
      );
    } else {
      checkReference(hostPlaceholders[0][1], fields, `${path} host`, errors, {
        nonSensitiveOnly: true,
      });
    }
  } else if (!HOSTNAME_PATTERN.test(host)) {
    errors.push(`${path}: host "${host}" is not a valid hostname`);
  }
  if (hasHosts && host !== HOSTS_PLACEHOLDER)
    errors.push(
      `${path}: a declaration with $.hosts must use {hosts} as its host`,
    );
  for (const match of urlPath.matchAll(PLACEHOLDER_PATTERN)) {
    checkReference(match[1], fields, `${path} path`, errors, {
      nonSensitiveOnly: true,
    });
  }
  if (/[?#\s]/.test(urlPath.replace(PLACEHOLDER_PATTERN, ""))) {
    errors.push(`${path}: must not contain a query, fragment or whitespace`);
  }
}

/**
 * Anti-goal: a declaration must never send a credential to a host its
 * connection chose. The token URL is therefore https with no query, fragment
 * or placeholder in its path, and its host is either a literal hostname (as
 * trusted as a literal `baseUrl`, and free to differ from it: Bill.com issues
 * tokens at `auth.bill.com` for `gateway.prod.bill.com`) or exactly the
 * `baseUrl` placeholder: the same single `{config.<field>}` /
 * `{fields.<field>}` placeholder, or `{hosts}` (one map, one selected host for
 * both URLs). The worker enforces the same rule and runs the exchange through
 * the same egress guard as every resource request.
 */
function validateTokenUrl(tokenUrl, baseUrl, hasHosts, path, errors) {
  const parts = splitHttpsUrl(tokenUrl);
  if (parts === null) {
    errors.push(`${path}: must be a string starting with https://`);
    return;
  }
  const { host, path: urlPath } = parts;
  const placeholders = [...host.matchAll(PLACEHOLDER_PATTERN)];
  const literal = placeholders.length === 0 && HOSTNAME_PATTERN.test(host);
  const placeholder = placeholders.length === 1 && placeholders[0][0] === host;
  if (host === HOSTS_PLACEHOLDER && !hasHosts) {
    errors.push(`${path}: {hosts} needs a $.hosts map in this declaration`);
    return;
  }
  if (!literal && !placeholder) {
    errors.push(
      `${path}: host must be a fixed hostname, {hosts}, or exactly one {config.<field>} / {fields.<field>} placeholder`,
    );
    return;
  }
  const base = splitHttpsUrl(baseUrl);
  if (placeholder && (base === null || base.host !== host)) {
    errors.push(
      `${path}: placeholder host "${host}" must be the $.baseUrl host; a credential is only ever sent to a host the declaration or its connection names`,
    );
  }
  if (/[{}?#\s]/.test(urlPath)) {
    errors.push(
      `${path}: path must not contain a placeholder, query, fragment or whitespace`,
    );
  }
}

function validateAuth(auth, baseUrl, fields, hasHosts, errors) {
  const path = "$.auth";
  if (!isObject(auth)) {
    errors.push(`${path}: required object`);
    return;
  }
  const shape = AUTH_SHAPES[auth.scheme];
  if (!shape) {
    errors.push(
      `${path}.scheme: must be one of ${Object.keys(AUTH_SHAPES).join(", ")}`,
    );
    return;
  }
  const optional = shape.optional ?? [];
  const plain = shape.plain ?? [];
  checkKeys(auth, ["scheme", ...shape.required, ...optional], path, errors);
  for (const key of [...shape.required, ...optional]) {
    if (auth[key] === undefined) {
      if (!optional.includes(key))
        errors.push(`${path}.${key}: required for scheme "${auth.scheme}"`);
    } else if (key === "name") {
      const valid =
        typeof auth.name === "string" &&
        (auth.scheme === "header"
          ? HEADER_PATTERN.test(auth.name)
          : PARAM_PATTERN.test(auth.name));
      if (!valid) errors.push(`${path}.name: invalid ${auth.scheme} name`);
    } else if (key === "tokenUrl") {
      validateTokenUrl(
        auth.tokenUrl,
        baseUrl,
        hasHosts,
        `${path}.tokenUrl`,
        errors,
      );
    } else if (key === "scope") {
      if (typeof auth.scope !== "string" || !SCOPE_PATTERN.test(auth.scope))
        errors.push(
          `${path}.scope: must be one or more space-separated scope tokens`,
        );
    } else if (!plain.includes(key)) {
      checkReference(auth[key], fields, `${path}.${key}`, errors, {
        nonSensitiveOnly: false,
      });
    }
  }
}

function validateStringMap(map, path, errors) {
  if (!isObject(map)) {
    errors.push(`${path}: must be an object of string values`);
    return;
  }
  for (const [key, value] of Object.entries(map)) {
    if (!PARAM_PATTERN.test(key))
      errors.push(`${path}.${key}: invalid parameter name`);
    if (typeof value !== "string")
      errors.push(`${path}.${key}: must be a string`);
  }
}

function validatePointer(value, path, errors, example = "/data") {
  if (typeof value !== "string" || !POINTER_PATTERN.test(value)) {
    errors.push(`${path}: must be a JSON pointer such as ${example}`);
  }
}

const isScalar = (v) =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";

function validateScalarList(value, path, errors) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_STATUS_VALUES ||
    !value.every(isScalar)
  )
    errors.push(
      `${path}: must be a non-empty array of up to ${MAX_STATUS_VALUES} strings, numbers or booleans`,
    );
}

/**
 * `responseStatus`: an application status carried in a 2xx body envelope, for
 * APIs that answer errors (Temp Stick: `{"type":"error","message":"Invalid
 * sensor"}`) and even rate limits with HTTP 200. The worker reads `at` from
 * every 2xx resource body: a value in `ok` is a success; a body whose
 * `retry.at` value is in `retry.values` backs off and retries as a 429 would;
 * anything else fails the resource with `declared_source_error`, body never
 * echoed.
 */
function validateResponseStatus(value, errors) {
  const path = "$.responseStatus";
  if (!isObject(value)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(value, ["at", "ok", "retry"], path, errors);
  validatePointer(value.at, `${path}.at`, errors, "/type");
  validateScalarList(value.ok, `${path}.ok`, errors);
  if (value.retry === undefined) return;
  if (!isObject(value.retry)) {
    errors.push(`${path}.retry: must be an object`);
    return;
  }
  checkKeys(value.retry, ["at", "values"], `${path}.retry`, errors);
  validatePointer(value.retry.at, `${path}.retry.at`, errors, "/message");
  validateScalarList(value.retry.values, `${path}.retry.values`, errors);
}

function validatePagination(pagination, path, errors, { partial }) {
  if (!isObject(pagination)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  const spec = PAGINATION_STYLES[pagination.style];
  if (!spec) {
    errors.push(
      `${path}.style: must be one of ${Object.keys(PAGINATION_STYLES).join(", ")}`,
    );
    return;
  }
  const keys = [...spec.required, ...spec.optional];
  // POST-BODY-WINDOWS: `in` places the page/offset/cursor params on the JSON
  // body instead of the query string; a Link header walk has no params to place.
  checkKeys(pagination, ["style", "end", "in", ...keys], path, errors);
  if (pagination.in !== undefined) {
    if (!PARAM_PLACEMENTS.includes(pagination.in))
      errors.push(
        `${path}.in: must be one of ${PARAM_PLACEMENTS.join(", ")}`,
      );
    else if (pagination.in === "body" && pagination.style === "link")
      errors.push(`${path}.in: "body" is not allowed for style "link"`);
  }
  for (const key of spec.required) {
    if (pagination[key] === undefined && !partial)
      errors.push(`${path}.${key}: required for style "${pagination.style}"`);
  }
  for (const key of keys) {
    const value = pagination[key];
    if (value === undefined) continue;
    if (key === "size") {
      if (!isPositiveInt(value))
        errors.push(`${path}.size: must be an integer >= 1`);
    } else if (key === "firstPage") {
      // Most APIs number pages from 1; ClickUp and others from 0.
      if (value !== 0 && value !== 1)
        errors.push(`${path}.firstPage: must be 0 or 1`);
    } else if (key === "cursorAt") {
      validatePointer(value, `${path}.cursorAt`, errors);
    } else if (typeof value !== "string" || !PARAM_PATTERN.test(value)) {
      errors.push(`${path}.${key}: invalid parameter name`);
    }
  }
  if (pagination.end === undefined) return;
  const end = pagination.end;
  if (!isObject(end)) {
    errors.push(`${path}.end: must be an object`);
    return;
  }
  checkKeys(end, END_KEYS, `${path}.end`, errors);
  const present = END_KEYS.filter((key) => end[key] !== undefined);
  if (present.length !== 1) {
    errors.push(`${path}.end: must set exactly one of ${END_KEYS.join(", ")}`);
    return;
  }
  const [key] = present;
  if (key === "hasMoreAt" || key === "lastPageAt")
    validatePointer(end[key], `${path}.end.${key}`, errors);
  else if (typeof end[key] !== "string" || !HEADER_PATTERN.test(end[key]))
    errors.push(`${path}.end.${key}: must be a header name`);
}

/**
 * POST-BODY-WINDOWS: the date-range form of `incremental`. The run's window
 * [since, observed_at] is sent as two params (start / end) formatted per
 * `format`, split into consecutive chunks of at most `maxSpanDays`; a full
 * read starts `historyStartDays` (default 365) before observed_at because a
 * date-range API has no "all time" query.
 */
function validateIncrementalRange(range, path, errors) {
  if (!isObject(range)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(range, RANGE_KEYS, path, errors);
  for (const key of ["startParam", "endParam"]) {
    if (typeof range[key] !== "string" || !PARAM_PATTERN.test(range[key]))
      errors.push(`${path}.${key}: required parameter name`);
  }
  if (
    typeof range.startParam === "string" &&
    range.startParam === range.endParam
  )
    errors.push(`${path}.endParam: must differ from startParam`);
  if (!INCREMENTAL_FORMATS.includes(range.format))
    errors.push(
      `${path}.format: must be one of ${INCREMENTAL_FORMATS.join(", ")}`,
    );
  if (range.in !== undefined && !PARAM_PLACEMENTS.includes(range.in))
    errors.push(`${path}.in: must be one of ${PARAM_PLACEMENTS.join(", ")}`);
  if (range.maxSpanDays !== undefined && !isPositiveInt(range.maxSpanDays))
    errors.push(`${path}.maxSpanDays: must be an integer >= 1`);
  if (
    range.historyStartDays !== undefined &&
    !isPositiveInt(range.historyStartDays)
  )
    errors.push(`${path}.historyStartDays: must be an integer >= 1`);
}

function validateIncremental(incremental, path, errors) {
  if (!isObject(incremental)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(
    incremental,
    ["param", "range", "field", "format", "lookbackMinutes", "reconcileDays"],
    path,
    errors,
  );
  // POST-BODY-WINDOWS: exactly one of the single-param form (`param` +
  // `format`) and the date-range form (`range`, which carries its own format).
  const hasRange = incremental.range !== undefined;
  if (hasRange) {
    if (incremental.param !== undefined)
      errors.push(`${path}.param: not allowed together with range`);
    if (incremental.format !== undefined)
      errors.push(`${path}.format: belongs in range.format when range is set`);
    validateIncrementalRange(incremental.range, `${path}.range`, errors);
    if (
      incremental.field !== undefined &&
      (typeof incremental.field !== "string" || incremental.field.length === 0)
    )
      errors.push(`${path}.field: must be a record field name`);
  } else {
    if (
      typeof incremental.param !== "string" ||
      !PARAM_PATTERN.test(incremental.param)
    )
      errors.push(`${path}.param: required parameter name`);
    if (typeof incremental.field !== "string" || incremental.field.length === 0)
      errors.push(`${path}.field: required record field name`);
    if (!INCREMENTAL_FORMATS.includes(incremental.format))
      errors.push(
        `${path}.format: must be one of ${INCREMENTAL_FORMATS.join(", ")}`,
      );
  }
  if (
    incremental.lookbackMinutes !== undefined &&
    !(
      Number.isInteger(incremental.lookbackMinutes) &&
      incremental.lookbackMinutes >= 0
    )
  )
    errors.push(`${path}.lookbackMinutes: must be an integer >= 0`);
  if (
    incremental.reconcileDays !== undefined &&
    !isPositiveInt(incremental.reconcileDays)
  )
    errors.push(`${path}.reconcileDays: must be an integer >= 1`);
}

function validateLimits(limits, errors) {
  const path = "$.limits";
  if (!isObject(limits)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(
    limits,
    ["maxInFlight", "maxPages", "requestsPerSecond"],
    path,
    errors,
  );
  if (limits.maxInFlight !== undefined) {
    if (
      !isPositiveInt(limits.maxInFlight) ||
      limits.maxInFlight > MAX_IN_FLIGHT
    )
      errors.push(
        `${path}.maxInFlight: must be an integer between 1 and ${MAX_IN_FLIGHT}`,
      );
  }
  if (limits.maxPages !== undefined && !isPositiveInt(limits.maxPages))
    errors.push(`${path}.maxPages: must be an integer >= 1`);
  if (
    limits.requestsPerSecond !== undefined &&
    !(
      typeof limits.requestsPerSecond === "number" &&
      limits.requestsPerSecond > 0
    )
  )
    errors.push(`${path}.requestsPerSecond: must be a number > 0`);
}

/**
 * POST-BODY-WINDOWS: a JSON body template. Keys are parameter names; string
 * values may carry `{fields.<name>}` / `{config.<name>}` (never a sensitive
 * recipe field — a secret must not be templated into a body), `{parent.<field>}`
 * (fan-out children only), `{window.start}` / `{window.end}` (resources with a
 * window) and `{run.today}`. Other scalars pass through as-is; nested objects
 * and arrays are walked with the same rules.
 */
function validateBody(
  body,
  path,
  fields,
  errors,
  { parentField = null, windowed = false } = {},
  depth = 0,
) {
  if (!isObject(body)) {
    errors.push(`${path}: must be a JSON object`);
    return;
  }
  if (depth > MAX_BODY_DEPTH) {
    errors.push(`${path}: nested deeper than ${MAX_BODY_DEPTH} levels`);
    return;
  }
  const walk = (value, at) => {
    if (typeof value === "string") {
      for (const match of value.matchAll(PLACEHOLDER_PATTERN)) {
        const placeholder = match[1];
        if (REFERENCE_PATTERN.test(placeholder)) {
          checkReference(placeholder, fields, at, errors, {
            nonSensitiveOnly: true,
          });
        } else if (placeholder.startsWith("parent.")) {
          if (parentField === null || placeholder !== `parent.${parentField}`)
            errors.push(
              `${at}: placeholder {${placeholder}} is only allowed as {parent.<field>} on a resource with a parent`,
            );
        } else if (placeholder.startsWith("window.")) {
          if (!RUNTIME_PLACEHOLDERS.includes(placeholder) || !windowed)
            errors.push(
              `${at}: placeholder {${placeholder}} is only allowed on a resource with an incremental window`,
            );
        } else if (!RUNTIME_PLACEHOLDERS.includes(placeholder)) {
          errors.push(
            `${at}: unknown placeholder {${placeholder}} (allowed: {fields.<name>}, {config.<name>}, {parent.<field>}, {window.start}, {window.end}, {run.today})`,
          );
        }
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${at}[${i}]`));
    } else if (isObject(value)) {
      validateBody(value, at, fields, errors, { parentField, windowed }, depth + 1);
    } else if (value !== null && !isScalar(value)) {
      errors.push(`${at}: must be a JSON value`);
    }
  };
  for (const [key, value] of Object.entries(body)) {
    if (!PARAM_PATTERN.test(key))
      errors.push(`${path}.${key}: invalid parameter name`);
    walk(value, `${path}.${key}`);
  }
}

/** True when the body (walked recursively) carries `{parent.<field>}`. */
function bodyUsesParent(body, parentField) {
  const needle = `{parent.${parentField}}`;
  const seen = (value) => {
    if (typeof value === "string") return value.includes(needle);
    if (Array.isArray(value)) return value.some(seen);
    if (isObject(value)) return Object.values(value).some(seen);
    return false;
  };
  return isObject(body) && seen(body);
}

function validateDefaults(defaults, fields, errors) {
  const path = "$.defaults";
  if (!isObject(defaults)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(
    defaults,
    ["method", "body", "pagination", "query", "recordsAt"],
    path,
    errors,
  );
  // POST-BODY-WINDOWS: method + body defaults (resource-level overrides;
  // bodies merge shallowly, resource over defaults).
  if (defaults.method !== undefined && !METHODS.includes(defaults.method))
    errors.push(`${path}.method: must be one of ${METHODS.join(", ")}`);
  if (defaults.body !== undefined) {
    if ((defaults.method ?? "GET") !== "POST")
      errors.push(`${path}.body: only allowed with method "POST"`);
    validateBody(defaults.body, `${path}.body`, fields, errors);
  }
  if (defaults.pagination !== undefined) {
    validatePagination(defaults.pagination, `${path}.pagination`, errors, {
      partial: false,
    });
    if (
      isObject(defaults.pagination) &&
      defaults.pagination.in === "body" &&
      (defaults.method ?? "GET") !== "POST"
    )
      errors.push(
        `${path}.pagination.in: "body" needs method "POST" in $.defaults`,
      );
  }
  if (defaults.query !== undefined)
    validateStringMap(defaults.query, `${path}.query`, errors);
  if (defaults.recordsAt !== undefined)
    validatePointer(defaults.recordsAt, `${path}.recordsAt`, errors);
}

/**
 * Ruling R4: a resource pagination of the same style as the defaults merges
 * over them shallowly; another style replaces them wholesale. The worker
 * reads the same effective pagination.
 */
function effectivePagination(own, inherited) {
  if (!isObject(own)) return inherited;
  if (isObject(inherited) && inherited.style === own.style)
    return { ...inherited, ...own };
  return own;
}

function validateResources(resources, defaults, fields, errors) {
  if (!Array.isArray(resources) || resources.length === 0) {
    errors.push("$.resources: must be a non-empty array");
    return;
  }
  if (resources.length > MAX_RESOURCES)
    errors.push(`$.resources: at most ${MAX_RESOURCES} resources are allowed`);
  const byName = new Map();
  for (const resource of resources) {
    if (isObject(resource) && typeof resource.name === "string")
      byName.set(resource.name, resource);
  }
  const seen = new Set();
  resources.forEach((resource, i) => {
    const path = `$.resources[${i}]`;
    if (!isObject(resource)) {
      errors.push(`${path}: must be an object`);
      return;
    }
    checkKeys(
      resource,
      [
        "name",
        "path",
        "primaryKey",
        "query",
        "recordsAt",
        "pagination",
        "incremental",
        "parent",
        "parentKey",
        "shape",
        "method",
        "body",
      ],
      path,
      errors,
    );
    // POST-BODY-WINDOWS: the effective method (resource over defaults) gates
    // bodies and body-placed params.
    if (resource.method !== undefined && !METHODS.includes(resource.method))
      errors.push(`${path}.method: must be one of ${METHODS.join(", ")}`);
    const method = resource.method ?? defaults?.method ?? "GET";
    if (typeof resource.name !== "string" || !NAME_PATTERN.test(resource.name))
      errors.push(`${path}.name: must match ${NAME_PATTERN}`);
    else if (seen.has(resource.name))
      errors.push(`${path}.name: duplicate resource "${resource.name}"`);
    else seen.add(resource.name);
    const hasParent = resource.parent !== undefined;
    const compositeKey = Array.isArray(resource.primaryKey);
    if (compositeKey) {
      // A composite key is for a fan-out child whose rows have no id of their own.
      const fields = resource.primaryKey;
      if (!hasParent)
        errors.push(
          `${path}.primaryKey: a composite key is only allowed on a resource with a parent`,
        );
      if (
        fields.length < MIN_KEY_FIELDS ||
        fields.length > MAX_KEY_FIELDS ||
        !fields.every(isFieldName) ||
        new Set(fields).size !== fields.length
      )
        errors.push(
          `${path}.primaryKey: a composite key lists ${MIN_KEY_FIELDS} to ${MAX_KEY_FIELDS} distinct top-level field names`,
        );
    } else if (!isFieldName(resource.primaryKey)) {
      errors.push(`${path}.primaryKey: required top-level field name`);
    }
    const shape = resource.shape === undefined ? "array" : resource.shape;
    if (!SHAPES.includes(shape))
      errors.push(`${path}.shape: must be one of ${SHAPES.join(", ")}`);
    if (resource.parentKey !== undefined) {
      if (!isFieldName(resource.parentKey))
        errors.push(`${path}.parentKey: must be a top-level field name`);
      if (!hasParent)
        errors.push(
          `${path}.parentKey: only allowed on a resource with a parent`,
        );
      if (
        compositeKey &&
        isFieldName(resource.parentKey) &&
        !resource.primaryKey.includes(resource.parentKey)
      )
        errors.push(
          `${path}.primaryKey: a composite key must include the parentKey "${resource.parentKey}"`,
        );
    }
    if (shape === "object") {
      if (resource.parentKey === undefined)
        errors.push(
          `${path}.shape: "object" needs a parentKey; the one record per parent is keyed by it`,
        );
      else if (resource.primaryKey !== resource.parentKey)
        errors.push(
          `${path}.primaryKey: must equal the parentKey "${resource.parentKey}" when shape is "object"`,
        );
      if (resource.pagination !== undefined)
        errors.push(
          `${path}.pagination: not allowed when shape is "object"; the record is read in one request`,
        );
    }
    if (resource.query !== undefined)
      validateStringMap(resource.query, `${path}.query`, errors);
    if (resource.recordsAt !== undefined)
      validatePointer(resource.recordsAt, `${path}.recordsAt`, errors);
    if (resource.pagination !== undefined)
      validatePagination(resource.pagination, `${path}.pagination`, errors, {
        partial: true,
      });
    if (resource.incremental !== undefined)
      validateIncremental(resource.incremental, `${path}.incremental`, errors);
    // POST-BODY-WINDOWS: a window placed on the body needs a POST.
    if (
      isObject(resource.incremental) &&
      isObject(resource.incremental.range) &&
      resource.incremental.range.in === "body" &&
      method !== "POST"
    )
      errors.push(
        `${path}.incremental.range.in: "body" needs method "POST" on this resource or in $.defaults`,
      );

    const merged = effectivePagination(
      resource.pagination,
      defaults?.pagination,
    );
    if (isObject(merged) && merged.in === "body" && method !== "POST")
      errors.push(
        `${path}.pagination.in: "body" needs method "POST" on this resource or in $.defaults`,
      );
    if (isObject(resource.pagination) && PAGINATION_STYLES[merged.style]) {
      const effective = PAGINATION_STYLES[merged.style];
      for (const key of effective.required) {
        if (merged[key] === undefined)
          errors.push(
            `${path}.pagination.${key}: required for style "${merged.style}"`,
          );
      }
    } else if (
      resource.pagination === undefined &&
      !defaults?.pagination &&
      shape !== "object"
    ) {
      errors.push(`${path}: needs pagination here or in $.defaults.pagination`);
    }

    let parentField = null;
    if (resource.parent !== undefined) {
      const parent = resource.parent;
      if (!isObject(parent)) {
        errors.push(`${path}.parent: must be an object`);
      } else {
        checkKeys(parent, ["resource", "field"], `${path}.parent`, errors);
        const target = byName.get(parent.resource);
        if (!target)
          errors.push(
            `${path}.parent.resource: "${parent.resource}" is not a resource in this declaration`,
          );
        else if (target === resource)
          errors.push(
            `${path}.parent.resource: a resource cannot be its own parent`,
          );
        else if (target.parent !== undefined)
          errors.push(
            `${path}.parent.resource: parent fan-out is one level only`,
          );
        if (typeof parent.field !== "string" || parent.field.length === 0)
          errors.push(`${path}.parent.field: required parent field name`);
        else parentField = parent.field;
      }
      if (resource.incremental !== undefined)
        errors.push(
          `${path}.incremental: not allowed on a resource with a parent; a child reads its parent's rows of the run`,
        );
    }

    // POST-BODY-WINDOWS: resource body — POST only, placeholders checked
    // against this resource's parent / window.
    if (resource.body !== undefined) {
      if (method !== "POST")
        errors.push(
          `${path}.body: only allowed with method "POST" on this resource or in $.defaults`,
        );
      validateBody(resource.body, `${path}.body`, fields, errors, {
        parentField,
        windowed: resource.incremental !== undefined,
      });
    }
    const parentInBody =
      parentField !== null && bodyUsesParent(resource.body, parentField);

    if (typeof resource.path !== "string" || !resource.path.startsWith("/")) {
      errors.push(`${path}.path: must start with /`);
    } else {
      const placeholders = [...resource.path.matchAll(PLACEHOLDER_PATTERN)].map(
        (m) => m[1],
      );
      for (const placeholder of placeholders) {
        // A path segment the connection fills in, as the baseUrl path may
        // (Paylocity apihub: `/apiHub/<product>/v1/companies/{config.companyId}/…`
        // puts the company after a prefix that differs per product).
        if (REFERENCE_PATTERN.test(placeholder)) {
          checkReference(placeholder, fields, `${path}.path`, errors, {
            nonSensitiveOnly: true,
          });
          continue;
        }
        if (parentField === null || placeholder !== `parent.${parentField}`)
          errors.push(
            `${path}.path: placeholder {${placeholder}} is only allowed as {parent.<field>}, {config.<field>} or a non-sensitive {fields.<field>}`,
          );
      }
      if (
        parentField !== null &&
        !placeholders.includes(`parent.${parentField}`) &&
        !parentInBody
      )
        errors.push(
          `${path}.path: must use {parent.${parentField}} (or carry it in the POST body)`,
        );
      if (/[?#\s]/.test(resource.path.replace(PLACEHOLDER_PATTERN, "")))
        errors.push(
          `${path}.path: must not contain a query, fragment or whitespace`,
        );
    }
  });
}

/**
 * Validate a declaration. Returns human-readable errors (empty when valid).
 *
 * @param {object} declaration parsed marvinos-source.json
 * @param {{ appSlug: string, recipe: object|null, builtinSources: string[], authMethod?: string }} context
 *   recipe is the same app's connection recipe for the declared provider key;
 *   authMethod is the manifest entry's binding (`dataSources[].authMethod`):
 *   the recipe method whose connections this source reads, so every
 *   `fields.*` / `config.*` reference must exist in that method.
 * @returns {string[]}
 */
function validateSourceDeclaration(
  declaration,
  { appSlug, recipe, builtinSources, authMethod },
) {
  const errors = [];
  if (!isObject(declaration)) return ["$: declaration must be an object"];
  checkKeys(
    declaration,
    [
      "version",
      "source",
      "connectionProviderKey",
      "hosts",
      "baseUrl",
      "auth",
      "responseStatus",
      "defaults",
      "limits",
      "resources",
    ],
    "$",
    errors,
  );
  if (declaration.version !== SOURCE_DECLARATION_VERSION)
    errors.push(`$.version: must be ${SOURCE_DECLARATION_VERSION}`);

  if (
    typeof declaration.source !== "string" ||
    !SOURCE_PATTERN.test(declaration.source)
  )
    errors.push(`$.source: must match ${SOURCE_PATTERN}`);
  if (
    typeof declaration.connectionProviderKey !== "string" ||
    !PROVIDER_KEY_PATTERN.test(declaration.connectionProviderKey) ||
    declaration.connectionProviderKey.length > 63
  )
    errors.push(`$.connectionProviderKey: must match ${PROVIDER_KEY_PATTERN}`);
  if (declaration.connectionProviderKey !== appSlug)
    errors.push(
      `$.connectionProviderKey: "${declaration.connectionProviderKey}" must equal the app slug "${appSlug}"`,
    );
  if (
    !PROVIDER_KEY_PATTERN.test(String(appSlug)) ||
    !SOURCE_PATTERN.test(warehouseSourceName(appSlug))
  )
    errors.push(
      `appSlug: "${appSlug}" must match ${PROVIDER_KEY_PATTERN} (and be warehouse-safe with hyphens as underscores) to declare a source`,
    );
  for (const name of new Set([
    warehouseSourceName(appSlug),
    declaration.source,
    declaration.connectionProviderKey,
  ])) {
    if (builtinSources.includes(name))
      errors.push(`"${name}" is a built-in source name and cannot be declared`);
  }

  if (
    !isObject(recipe) ||
    recipe.providerKey !== declaration.connectionProviderKey
  ) {
    errors.push(
      `recipe: the app must ship a connection recipe for "${declaration.connectionProviderKey}"`,
    );
  }
  if (authMethod !== undefined) {
    const methods = Array.isArray(recipe?.methods) ? recipe.methods : [];
    if (typeof authMethod !== "string" || !authMethod)
      errors.push("authMethod: must be a recipe method id");
    else if (!methods.some((method) => method?.id === authMethod))
      errors.push(
        `authMethod: the connection recipe for "${declaration.connectionProviderKey}" has no method "${authMethod}"`,
      );
  }
  const fields = recipeFieldMap(recipe, authMethod);

  const hasHosts = declaration.hosts !== undefined;
  if (hasHosts) validateHosts(declaration.hosts, fields, errors);
  validateBaseUrl(declaration.baseUrl, fields, hasHosts, errors);
  validateAuth(declaration.auth, declaration.baseUrl, fields, hasHosts, errors);
  if (declaration.responseStatus !== undefined)
    validateResponseStatus(declaration.responseStatus, errors);
  if (declaration.defaults !== undefined)
    validateDefaults(declaration.defaults, fields, errors);
  if (declaration.limits !== undefined)
    validateLimits(declaration.limits, errors);
  validateResources(
    declaration.resources,
    declaration.defaults,
    fields,
    errors,
  );
  return errors;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

const sha256 = (value) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");

function declarationHash(declaration) {
  return sha256(declaration);
}

/** Breaking changes between the app's CURRENT declaration and a new one. */
function diffDeclarations(current, next) {
  if (!current) return [];
  const errors = [];
  const nextByName = new Map((next?.resources ?? []).map((r) => [r.name, r]));
  for (const resource of current.resources ?? []) {
    const updated = nextByName.get(resource.name);
    if (
      updated &&
      JSON.stringify(updated.primaryKey) !== JSON.stringify(resource.primaryKey)
    )
      errors.push(
        `resource "${resource.name}": primaryKey cannot change from ${JSON.stringify(resource.primaryKey)} to ${JSON.stringify(updated.primaryKey)}`,
      );
  }
  return errors;
}

module.exports = {
  OAUTH_TOKEN_FIELD,
  SOURCE_DECLARATION_FILENAME,
  SOURCE_DECLARATION_VERSION,
  DECLARED_CAPABILITIES,
  warehouseSourceName,
  validateSourceDeclaration,
  declarationHash,
  diffDeclarations,
};
