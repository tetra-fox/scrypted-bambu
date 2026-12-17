# scrypted-bambu

[![npm](https://img.shields.io/npm/v/@tetra-fox/scrypted-bambu)](https://www.npmjs.com/package/@tetra-fox/scrypted-bambu)
[![ci](https://github.com/tetra-fox/scrypted-bambu/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tetra-fox/scrypted-bambu/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/@tetra-fox/scrypted-bambu)](LICENSE)
[![downloads](https://img.shields.io/npm/dm/@tetra-fox/scrypted-bambu)](https://www.npmjs.com/package/@tetra-fox/scrypted-bambu)

A Scrypted plugin for Bambu Lab printer cameras and chamber lights.

## Printer support

| Model                                          | Camera        | Stream                          |
| ---------------------------------------------- | ------------- | ------------------------------- |
| P1P, P1S, A1, A1 mini                          | Chamber image | JPEG frames over TLS, port 6000 |
| X1, X1C, X1E, H2C, H2D, H2D Pro, H2S, P2S, X2D | RTSP          | H.264 over RTSPS, port 322      |

- **Chamber image**: the printer pushes about one frame per second, and the Rebroadcast plugin transcodes the frames to H.264.
- The plugin keeps the chamber image connection open while a stream or a snapshot uses it, and serves the newest frame as the snapshot.
- **RTSP**: `rtsps://bblp:<access code>@<ip>:322/streaming/live/1` goes to Scrypted as a normal RTSP stream. Snapshots come from the Rebroadcast prebuffer.
- RTSP support follows the published stream URL. It streams on an X2D, and the other models are untested.
- If an RTSP stream fails to start, switch the stream's parser to FFmpeg in the camera's Rebroadcast settings and [open an issue](https://github.com/tetra-fox/scrypted-bambu/issues/new) with the console output.

## Installation

```sh
npx scrypted install @tetra-fox/scrypted-bambu
```

Or search for `@tetra-fox/scrypted-bambu` under Plugins in the Scrypted management console. The plugin depends on the Rebroadcast and Snapshot plugins.

## Usage

1. Note the printer's IP and its access code from the printer screen (Settings, Network). LAN Only mode is fine.
2. In Scrypted, add a device of type Bambu Lab Printer and fill in the IP and access code.
3. Enable the extensions for the new camera, such as HomeKit or NVR.
4. For the light switch to show up on the camera's HomeKit accessory, enable HomeKit on the printer's Chamber Light device as well.

| Setting                 | Description                                                                 |
| ----------------------- | --------------------------------------------------------------------------- |
| IP Address              | Address of the printer, which must be reachable from Scrypted               |
| Access Code             | LAN access code from the printer screen                                     |
| Camera                  | `chamber` or `rtsp`                                                         |
| H.264 Encoder Arguments | FFmpeg output arguments Rebroadcast encodes the chamber frames with         |
| Skip Certificate Check  | Connect without the [certificate check](#certificate-check), off by default |
| Refresh Printer Info    | Read the model, firmware and nozzle from the printer again                  |

- When a printer is added, Camera also offers `auto`. It picks by model and probes port 322 for a model it does not know.
- H.264 Encoder Arguments shows for chamber image printers only.
- The `setpts` filter in the encoder arguments gives the frames their timing. Further filters go after it in the same `-vf` chain.

## Chamber light

Each printer gets a Chamber Light device that switches the printer's chamber light, both of them on H2 and X2 printers.

The plugin keeps an MQTT connection to the printer open for the light's state, so a switch from the printer screen or Bambu Studio shows up in Scrypted too.

## Certificate check

A printer's certificate is signed by Bambu Lab and issued to the printer's serial number. The plugin checks both before it sends the access code on the MQTT and chamber image connections.

- A device only connects to the printer it was created for. While a printer is being added its serial is unknown, and any printer Bambu Lab signed is accepted.
- X1, P1 and A1 printers share one signing certificate, and each later series has its own. If a printer newer than the plugin is refused, turn on Skip Certificate Check for it and [open an issue](https://github.com/tetra-fox/scrypted-bambu/issues/new).
- The certificate that signs X1, P1 and A1 printers expires in April 2032.
- Scrypted opens the RTSP stream itself, without this check.

## Limitations

- A P1S streams to two chamber image clients at once. Further connections are accepted and get no frames until a slot frees.
- Bambu Studio, Bambu Handy, the Home Assistant integration's camera and this plugin each take a slot. With the prebuffer on, the plugin keeps its slot permanently. It logs when it is waiting for one.
- The limit of two is measured on a P1S, and [a forum report](https://forum.bambulab.com/t/does-lan-mode-have-a-maximum-number-of-connections/26983) gives the same number for the P1 series. Bambu Lab documents no limit.

## Development

```sh
direnv allow          # or nix develop
pnpm install
pnpm lint             # oxfmt --check and oxlint, same as ci
pnpm check            # tsc
pnpm test             # node --test over src and tools
pnpm build            # bundle to out/plugin.zip
pnpm fmt              # oxfmt
```

The tools talk to a printer directly. `scrypted-check` also goes through a Scrypted server and refuses a printer the server already has:

```sh
node tools/identify.mts [--skip-certificate-check] <host> <access code>                  # serial, model, firmware, nozzle
node tools/chamber-probe.mts [--skip-certificate-check] <host> <access code> [frames]    # grabs 3 frames by default, saves the first to /tmp/chamber-probe.jpg
node tools/stream-check.mts [--skip-certificate-check] <host> <access code> [seconds]    # runs the plugin's ffmpeg pipeline, 12 seconds by default, prints the frame count and output time

# adds the printer, prints its info and the size of a stream frame, plus a snapshot for a chamber image printer, then removes it
SCRYPTED_USERNAME=.. SCRYPTED_PASSWORD=.. node tools/scrypted-check.mts [--skip-certificate-check] <scrypted host> <printer host> <access code>
```

## Credits

- [ha-bambulab](https://github.com/greghesp/ha-bambulab), for the port 6000 protocol and the device CA certificates
- [BambuStudio](https://github.com/bambulab/BambuStudio), for the root CA certificates

## License

GPL-3.0-only
