import { EventEmitter } from "node:events";

import { MqttClient } from "./mqtt.ts";

const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;

export const reportTopic = (serial: string) => `device/${serial}/report`;
export const requestTopic = (serial: string) => `device/${serial}/request`;

export const PUSHALL = { pushing: { sequence_id: "0", command: "pushall" } };

// the payload ha-bambulab sends, the timing fields are for the flashing mode
export const ledctrl = (node: string, on: boolean) => ({
  system: {
    sequence_id: "0",
    command: "ledctrl",
    led_node: node,
    led_mode: on ? "on" : "off",
    led_on_time: 500,
    led_off_time: 500,
    loop_times: 0,
    interval_time: 0
  }
});

// what the printer sent, so every field is checked where it is read
export type Report = Record<string, unknown>;

export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? // checked on the lines above to be a non-null object
      (value as Record<string, unknown>)
    : undefined;

export const parseReport = (payload: Buffer): Report | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString());
  } catch {
    // a payload that is not json is not a report either, the caller decides what to log
    return undefined;
  }
  return record(parsed);
};

// h2 and x2 printers report chamber_light2 next to chamber_light
export const chamberLightModes = (report: Report): Record<string, string> | undefined => {
  const lights = record(report.print)?.lights_report;
  if (!Array.isArray(lights)) return undefined;
  const modes: Record<string, string> = {};
  for (const light of lights) {
    const { node, mode } = record(light) ?? {};
    if (typeof node !== "string" || typeof mode !== "string") continue;
    if (node.startsWith("chamber_light") && mode) modes[node] = mode;
  }
  return modes;
};

export class ReportClient extends EventEmitter<{ report: [Report] }> {
  private readonly host: string;
  private readonly accessCode: string;
  private readonly serial: string;
  private readonly verify: boolean;
  private readonly console: Console;
  private client?: MqttClient;
  private stopped = false;
  private failing = false;
  private retryDelay = RETRY_MIN_MS;
  private retryTimer?: NodeJS.Timeout;

  constructor(host: string, accessCode: string, serial: string, verify: boolean, console: Console) {
    super();
    this.host = host;
    this.accessCode = accessCode;
    this.serial = serial;
    this.verify = verify;
    this.console = console;
  }

  start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.client?.end();
    this.client = undefined;
  }

  request(command: object) {
    if (!this.client) throw new Error("not connected to the printer's mqtt broker");
    this.client.publish(requestTopic(this.serial), JSON.stringify(command));
  }

  private connect() {
    MqttClient.connect(this.host, this.accessCode, this.serial, this.verify).then(
      (client) => this.attach(client),
      (e: Error) => {
        // a printer that is switched off would log every retry otherwise
        if (!this.failing) this.console.error("printer mqtt:", e.message, "(retrying quietly)");
        this.failing = true;
        this.retry();
      }
    );
  }

  private attach(client: MqttClient) {
    if (this.stopped) {
      client.end();
      return;
    }
    if (this.failing) this.console.log("printer mqtt: connected again");
    this.failing = false;
    this.client = client;
    this.retryDelay = RETRY_MIN_MS;
    client.on("error", (e) => this.console.error("printer mqtt:", e.message));
    client.on("close", () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.retry();
    });
    client.on("message", ({ payload }) => {
      const report = parseReport(payload);
      if (report) this.emit("report", report);
      else this.console.error("printer mqtt: report is not a json object");
    });
    client.subscribe(reportTopic(this.serial));
    // p1 and a1 printers send partial reports, this asks for the full state once
    this.request(PUSHALL);
  }

  private retry() {
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
  }
}
