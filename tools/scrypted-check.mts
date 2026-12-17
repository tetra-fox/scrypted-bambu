import { connectScryptedClient, type ScryptedClientStatic } from "@scrypted/client";
import type { Camera, DeviceCreator, ScryptedDevice, Settings, VideoCamera } from "@scrypted/sdk";

import { readSerial } from "../src/identify.ts";
import { SKIP_CERTIFICATE_CHECK, toolArguments } from "./args.mts";

const { positionals, verify } = toolArguments();
const [scryptedHost, printerHost, accessCode] = positionals;
const { SCRYPTED_USERNAME: username, SCRYPTED_PASSWORD: password } = process.env;
if (!scryptedHost || !printerHost || !accessCode || !username || !password) {
  console.error(
    `usage: SCRYPTED_USERNAME=.. SCRYPTED_PASSWORD=.. node tools/scrypted-check.mts [${SKIP_CERTIFICATE_CHECK}] <scrypted host> <printer host> <access code>`
  );
  process.exit(2);
}

const check = async ({ systemManager, mediaManager }: ScryptedClientStatic) => {
  const provider = systemManager.getDeviceByName<DeviceCreator>("Bambu Lab");
  if (!provider) throw new Error("the Bambu Lab plugin is not installed on this server");

  // the plugin keys a printer by its serial, so createDevice would overwrite a printer
  // that is already added and the removal below would delete it
  const serial = await readSerial(printerHost, verify);
  const existing = Object.values(systemManager.getSystemState()).find(
    (state) => state.providerId?.value === provider.id && state.nativeId?.value === serial
  );
  if (existing) throw new Error(`printer is already added as ${existing.name?.value}`);

  const id = await provider.createDevice({
    name: "scrypted-bambu check",
    host: printerHost,
    accessCode,
    camera: "auto",
    skipCertificateCheck: !verify
  });
  try {
    const printer = systemManager.getDeviceById<ScryptedDevice & Camera & VideoCamera & Settings>(
      id
    );
    console.log(
      `created: ${id}, name ${JSON.stringify(printer.name)}, native id ${printer.nativeId}`
    );
    console.log("info:", JSON.stringify(printer.info));
    console.log("interfaces:", printer.interfaces.join(", "));
    const settings = await printer.getSettings();
    const camera = settings.find((s) => s.key === "camera")?.value;
    console.log("camera setting:", camera);

    if (camera === "rtsp") {
      // takePicture throws for rtsp cameras
      console.log("snapshot: skipped for rtsp, snapshots come from the rebroadcast prebuffer");
    } else {
      const started = Date.now();
      const snapshot = await mediaManager.convertMediaObjectToBuffer(
        await printer.takePicture(),
        "image/jpeg"
      );
      console.log(
        `snapshot: ${snapshot.length} bytes in ${Date.now() - started}ms, jpeg=${snapshot.readUInt16BE(0) === 0xffd8}`
      );
    }

    const [vso] = await printer.getVideoStreamOptions();
    const stream = await printer.getVideoStream(vso);
    const input = await mediaManager.convertMediaObjectToJSON<{
      url?: string;
      inputArguments?: string[];
      mediaStreamOptions?: { video?: { codec?: string } };
    }>(stream, "x-scrypted/x-ffmpeg-input");
    // the rtsp url carries the access code
    console.log("stream url:", input.url?.replace(/\/\/[^@/]*@/, "//***@"));
    console.log("stream codec as advertised:", input.mediaStreamOptions?.video?.codec);

    // a decoded frame proves the stream plays
    const frameStarted = Date.now();
    const frame = await mediaManager.convertMediaObjectToBuffer(
      await printer.getVideoStream(vso),
      "image/jpeg"
    );
    console.log(`frame from stream: ${frame.length} bytes in ${Date.now() - frameStarted}ms`);
    await systemManager.removeDevice(id);
    console.log("removed:", id);
  } catch (e) {
    console.error(
      `scrypted-check: failed, leaving device ${id} in place for inspection:`,
      e instanceof Error ? e.message : e
    );
    process.exitCode = 1;
  }
};

try {
  const sdk = await connectScryptedClient({
    baseUrl: `https://${scryptedHost}:10443`,
    pluginId: "@scrypted/core",
    username,
    password
  });
  try {
    await check(sdk);
  } finally {
    sdk.disconnect();
  }
} catch (e) {
  console.error("scrypted-check:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
