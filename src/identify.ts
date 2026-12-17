import { MQTT_PORT, MqttClient } from "./mqtt.ts";
import { PUSHALL, parseReport, record, reportTopic, requestTopic } from "./report.ts";
import { connectErrorMessage, connectPrinter } from "./tls.ts";

export interface PrinterIdentity {
  serial: string;
  model?: string;
  firmware?: string;
  hardware?: string;
  nozzleDiameter?: string;
  nozzleType?: string;
}

export interface VersionModule {
  name?: string;
  project_name?: string;
  product_name?: string;
  sw_ver?: string;
  hw_ver?: string;
  sn?: string;
}

const REPORT_GRACE_MS = 3000;
const TIMEOUT_MS = 10000;
const PRODUCT_PREFIX = "Bambu Lab ";

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const versionModules = (list: unknown): VersionModule[] =>
  (Array.isArray(list) ? list : []).flatMap((item: unknown) => {
    const entry = record(item);
    if (!entry) return [];
    return {
      name: text(entry.name),
      project_name: text(entry.project_name),
      product_name: text(entry.product_name),
      sw_ver: text(entry.sw_ver),
      hw_ver: text(entry.hw_ver),
      sn: text(entry.sn)
    };
  });

// the printer's certificate is issued to its serial number
export const readSerial = (host: string, verify: boolean): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connectPrinter(host, MQTT_PORT, undefined, verify);
    const deadline = setTimeout(
      () => socket.destroy(new Error("printer did not answer the tls handshake")),
      TIMEOUT_MS
    );
    socket.once("close", () => clearTimeout(deadline));
    socket.once("error", (e) => reject(new Error(connectErrorMessage(e), { cause: e })));
    socket.once("secureConnect", () => {
      const { CN } = socket.getPeerCertificate().subject ?? {};
      const serial = typeof CN === "string" ? CN : CN?.[0];
      socket.end();
      if (serial) resolve(serial);
      else reject(new Error("printer certificate has no serial number"));
    });
  });

// firmware from 2024 on reports a product name. older firmware is told apart by the
// ap board revision and project code, which bambu reused across models later on
export const modelFromModules = (modules: VersionModule[]): string | undefined => {
  const named = modules.map((m) => m.product_name).find((n) => n?.startsWith(PRODUCT_PREFIX));
  if (named) return named.slice(PRODUCT_PREFIX.length);
  const ap = modules.find((m) => m.hw_ver?.startsWith("AP"));
  if (!ap) return undefined;
  if (ap.hw_ver === "AP02") return "X1E";
  if (ap.project_name === "N1") return "A1 mini";
  if (ap.hw_ver === "AP04" && ap.project_name === "C11") return "P1P";
  if (ap.hw_ver === "AP04" && ap.project_name === "C12") return "P1S";
  if (ap.hw_ver === "AP05" && ap.project_name === "N2S") return "A1";
  if (ap.hw_ver === "AP05" && !ap.project_name) return "X1C";
  return undefined;
};

// a printer that is already set up passes its serial, so a different printer at the address is refused
export const identifyPrinter = async (
  host: string,
  accessCode: string,
  verify: boolean,
  knownSerial?: string
): Promise<PrinterIdentity> => {
  const serial = knownSerial ?? (await readSerial(host, verify));
  const client = await MqttClient.connect(host, accessCode, serial, verify);
  try {
    const identity: PrinterIdentity = { serial };
    let gotVersion: () => void;
    let gotReport: () => void;
    const version = new Promise<void>((resolve) => (gotVersion = resolve));
    const report = new Promise<void>((resolve) => (gotReport = resolve));
    const failed = new Promise<never>((_, reject) => {
      client.once("error", reject);
      client.once("close", () => reject(new Error("printer closed the mqtt connection")));
      setTimeout(
        () => reject(new Error("printer did not answer the version request")),
        TIMEOUT_MS
      ).unref();
    });
    client.on("message", ({ payload }) => {
      const report = parseReport(payload);
      const info = record(report?.info);
      if (info?.command === "get_version") {
        const modules = versionModules(info.module);
        identity.model = modelFromModules(modules);
        identity.firmware = modules.find((m) => m.name === "ota")?.sw_ver;
        identity.hardware = modules.find((m) => m.hw_ver?.startsWith("AP"))?.hw_ver;
        gotVersion();
      }
      const print = record(report?.print);
      if (print?.nozzle_diameter !== undefined) {
        identity.nozzleDiameter = text(print.nozzle_diameter);
        identity.nozzleType = text(print.nozzle_type);
        gotReport();
      }
    });
    client.subscribe(reportTopic(serial));
    client.publish(
      requestTopic(serial),
      JSON.stringify({ info: { sequence_id: "0", command: "get_version" } })
    );
    client.publish(requestTopic(serial), JSON.stringify(PUSHALL));
    await Promise.race([version, failed]);
    // the full report is a bonus, not every firmware answers pushall
    await Promise.race([report, new Promise((r) => setTimeout(r, REPORT_GRACE_MS).unref())]);
    return identity;
  } finally {
    client.end();
  }
};
