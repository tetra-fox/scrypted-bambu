import { connect, type TLSSocket } from "node:tls";

import { BAMBU_CA } from "./ca.ts";

// node's codes for a certificate chain that does not verify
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
// which is while it is being read off the certificate, any printer bambu signed passes
export const connectPrinter = (
  host: string,
  port: number,
  serial: string | undefined,
  verify: boolean
): TLSSocket => {
  if (!verify) return connect({ host, port, rejectUnauthorized: false });
  if (serial === undefined)
    return connect({ host, port, ca: BAMBU_CA, checkServerIdentity: () => undefined });
  return connect({ host, port, ca: BAMBU_CA, servername: serial });
};

export const connectErrorMessage = (e: Error): string => {
  const code = "code" in e && typeof e.code === "string" ? e.code : undefined;
  if (code === WRONG_PRINTER)
    return "a different printer answered at this address, check the ip address";
  if (code && CERTIFICATE_ERRORS.has(code))
    return `the printer's certificate failed the check against the bambu lab authorities this plugin knows (${code}), for a printer newer than the plugin turn on Skip Certificate Check`;
  return e.message;
};
