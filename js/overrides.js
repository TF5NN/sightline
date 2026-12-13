// Settings for development and the checks, given in the page address:
//   ?terrain=http://localhost:8081      reads the ArcticDEM tiles from another place
//   ?horizon=http://localhost:8082/v1/  loads the terrain layers from another place
//
// They are honoured only when the page itself is served from this computer.
// ?horizon= loads code as well as data, so on the public site a link could
// otherwise point it at someone else's server and have the page run that
// server's code as if it were Sightline's own. ?terrain= only reads data, but
// a link could still use it to show made-up terrain under Sightline's name.

/** Page hosts that count as this computer. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * One development setting from the page address: its value, or null when it is not there or
 * the page is not served from this computer.
 * @param {string} name 'terrain' or 'horizon'
 * @param {{ search: string, hostname: string }} [where] the page address (the real one by default)
 * @returns {string | null}
 */
export function localOverride(name, where = globalThis.location) {
  const value = new URLSearchParams(where.search).get(name);
  if (value === null) return null;
  if (LOCAL_HOSTS.has(where.hostname)) return value;
  console.warn(`Sightline: ?${name}= is ignored here. It only works when the page is served from this computer.`);
  return null;
}
