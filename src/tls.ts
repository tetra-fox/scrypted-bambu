import { connect, type TLSSocket } from "node:tls";

import { BAMBU_CA } from "./ca.ts";

// node's codes for a certificate that fails the chain or the name check
const CERTIFICATE_ERRORS = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
]);
const WRONG_PRINTER = "ERR_TLS_CERT_ALTNAME_INVALID";

// a printer's certificate is signed by bambu and issued to its serial number, with no
// subject alt name, so node checks the serial against the common name. without a serial,
// which is only while a printer is being added, any printer bambu signed passes
export const connectPrinter = (
  host: string,
  port: number,
  serial: string | undefined,
  verify: boolean
): TLSSocket => {
  if (!verify) return connect({ host, port, rejectUnauthorized: false });
  if (serial) return connect({ host, port, ca: BAMBU_CA, servername: serial });
  return connect({ host, port, ca: BAMBU_CA, checkServerIdentity: () => undefined });
};

// what to tell the user when a connection to the printer fails
export const connectErrorMessage = (e: Error): string => {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === WRONG_PRINTER)
    return "a different printer answered at this address, check the ip address";
  if (code && CERTIFICATE_ERRORS.has(code))
    return `the printer's certificate is not signed by a bambu lab authority this plugin knows (${code}). on a new printer model, turn on Skip Certificate Check`;
  return e.message;
};
